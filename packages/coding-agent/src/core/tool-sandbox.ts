/**
 * The operating-system sandbox for local shell tools. It bounds what a command can write and what it
 * can reach over the network: nothing, the allowlisted hosts through Pi's proxy, or everything when
 * the policy approved network use. Platforms without a usable sandbox get a policy-only fallback that
 * is reported at startup, never silently assumed.
 */

import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnProcessSync } from "../utils/child-process.ts";
import { resolvePath } from "../utils/paths.ts";
import type { ShellConfig } from "../utils/shell.ts";
import { sandboxEnv } from "./sandbox-env.ts";
import { type HomeTools, homeTools } from "./sandbox-home-tools.ts";
import {
	type SandboxHostApprover,
	type SandboxProxy,
	type SandboxProxyEndpoint,
	startSandboxProxy,
} from "./sandbox-proxy.ts";

/** How shell commands are confined. `policy-only` means only the deterministic policy applies. */
export type ToolSandboxMode = "bwrap" | "sandbox-exec" | "policy-only";

/** What a call without a network permit can reach: nothing, or the allowlisted hosts through Pi's proxy. */
export type ToolSandboxNetwork = "none" | "allowlist";

/** What a policy and its approvals let one tool call do, beyond or within the sandbox's default. */
export interface ToolExecutionPermit {
	/** Let the command reach the whole network; absent means the sandbox's default network. */
	allowNetwork?: boolean;
	/** Paths outside the workspace the call was approved to use; the sandbox makes each one writable. */
	outsideWorkspace?: readonly string[];
	/**
	 * Workspace paths the call must not change, such as git hooks and Pi's project settings. Set for
	 * calls that run only because the sandbox bounds them: a write there would run code outside the
	 * sandbox later.
	 */
	readOnlyPaths?: readonly string[];
	/**
	 * Keep credential environment variables such as `GITHUB_TOKEN`. Set for calls a person approved,
	 * once or through a saved rule, and for commands the user typed; other calls run without them.
	 */
	passCredentials?: boolean;
	/**
	 * Change nothing on the host and reach no network: for a delegate's shell, which has no person to
	 * ask. On Linux the workspace gets a throwaway overlay, so tools that write caches still run and
	 * every write vanishes when the command ends (read-only where overlays are unavailable); macOS
	 * refuses all writes. The home folder is hidden except toolchain folders, the package cache is not
	 * mounted, and the other fields do not apply.
	 */
	readOnly?: boolean;
	/** No network at all, not even the allowlisted hosts, and no package cache: for a worktree agent's shell. */
	offline?: boolean;
}

/** What startup should report about the sandbox. */
export interface ToolSandboxDiagnostic {
	type: "info" | "warning";
	message: string;
}

/** A sandbox that wraps one local shell invocation. */
export interface ToolSandbox {
	mode: Exclude<ToolSandboxMode, "policy-only">;
	/** What a call without a network permit can reach now; the allowlist is read from settings each time. */
	defaultNetwork(): ToolSandboxNetwork;
	/**
	 * Let `approver` decide hosts the proxy finds off the allowlist, instead of refusing them. The
	 * returned function removes it, unless another approver replaced it since.
	 */
	onBlockedHost?(approver: SandboxHostApprover): () => void;
	/** The command, arguments, and environment that run `command` inside the boundary. */
	wrapShell(
		shell: ShellConfig,
		command: string,
		cwd: string,
		env: NodeJS.ProcessEnv,
		permit: ToolExecutionPermit | undefined,
	): Promise<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }>;
}

/** The result of choosing a sandbox for this machine. */
export interface ToolSandboxSelection {
	sandbox?: ToolSandbox;
	mode: ToolSandboxMode;
	diagnostic: ToolSandboxDiagnostic;
}

export interface ToolSandboxOptions {
	/** Override the platform for a test; production reads `process.platform`. */
	platform?: NodeJS.Platform;
	/** Override `PATH` lookup for a test. */
	env?: NodeJS.ProcessEnv;
	/** Override the home directory whose credential directories are masked. */
	homeDir?: string;
	/** Override the macOS sandbox launcher for a test. */
	sandboxExecPath?: string;
	/** Hosts a call without a network permit may reach through the proxy; read at each call. Default: none. */
	allowedHosts?: () => readonly string[];
	/** The writable directory package managers cache into. Default: `~/.cache/pi-sandbox`. */
	cacheDir?: string;
	/** Credential variables passed to every sandboxed call; read at each call. Default: none. */
	passEnv?: () => readonly string[];
	/** Files no shell command may read, approved or not, such as Pi's own `auth.json`. */
	secretFiles?: readonly string[];
}

/** Credential directories under the home directory that a shell command must not read. */
const MASKED_HOME_DIRS = [".ssh", ".aws", ".kube", ".gnupg", ".docker"];

/**
 * Files and folders under the home directory that hold tokens and passwords of other tools. They
 * are hidden from calls no person approved, like credential variables: an approved `gh pr create`
 * or `git push` over HTTPS still finds its login. Hiding `.npmrc` also hides a registry mirror set
 * there; such a mirror then applies only to approved calls.
 */
const CREDENTIAL_HOME_PATHS = [
	".npmrc",
	".yarnrc.yml",
	".pypirc",
	".netrc",
	".pgpass",
	".git-credentials",
	".config/git/credentials",
	".config/gh",
	".config/hub",
	".cargo/credentials.toml",
	".cargo/credentials",
	".gem/credentials",
	".composer/auth.json",
	".config/composer/auth.json",
	".config/gcloud",
	".azure",
	".terraform.d/credentials.tfrc.json",
	".vault-token",
	".s3cfg",
	".boto",
	".config/rclone/rclone.conf",
	".config/op",
	".password-store",
];

/** Create the strongest sandbox this platform can use, and say plainly when it has none. */
export function createToolSandbox(options: ToolSandboxOptions = {}): ToolSandboxSelection {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	const context: SandboxContext = {
		homeDir,
		cache: lazyDirectory(options.cacheDir ?? join(homeDir, ".cache", "pi-sandbox")),
		allowedHosts: options.allowedHosts ?? (() => []),
		passEnv: options.passEnv ?? (() => []),
	};
	const secrets: SecretPaths = {
		always: options.secretFiles ?? [],
		unlessApproved: CREDENTIAL_HOME_PATHS.map((path) => join(homeDir, path)),
	};
	if (platform === "linux") {
		const bwrap = findOnPath("bwrap", env);
		if (bwrap === undefined) return policyOnly("bubblewrap (bwrap) is not installed");
		// Inside bwrap the command has its own network namespace; socat bridges its loopback port to the proxy socket.
		const socat = findOnPath("socat", env);
		const platform = bwrapPlatform(bwrap, socat, context.homeDir, secrets);
		const problem = probe(platform);
		if (problem !== undefined)
			return policyOnly(`bubblewrap is installed but cannot create a sandbox here (${problem})`);
		return {
			sandbox: toolSandbox(platform, context),
			mode: "bwrap",
			diagnostic: {
				type: "info",
				message: `Shell sandbox: bubblewrap (workspace writable, other host paths read-only, ${
					socat === undefined
						? "network off by default; install socat to allow listed hosts through Pi's proxy"
						: "network limited to listed hosts by default"
				}).`,
			},
		};
	}
	if (platform === "darwin") {
		const sandboxExec = options.sandboxExecPath ?? "/usr/bin/sandbox-exec";
		if (!executableExists(sandboxExec)) return policyOnly("sandbox-exec is not available");
		const platform = sandboxExecPlatform(sandboxExec, context.homeDir, secrets);
		const problem = probe(platform);
		if (problem !== undefined) return policyOnly(`sandbox-exec cannot create a sandbox here (${problem})`);
		return {
			sandbox: toolSandbox(platform, context),
			mode: "sandbox-exec",
			diagnostic: {
				type: "info",
				message:
					"Shell sandbox: sandbox-exec (workspace writable, other host paths read-only, network limited to listed hosts by default).",
			},
		};
	}
	return policyOnly(`no OS sandbox is implemented for ${platform}`);
}

/** Explain a selection without a sandbox: policy still decides every call, but nothing bounds an allowed one. */
export function policyOnlyDiagnostic(reason: string): ToolSandboxDiagnostic {
	return {
		type: "warning",
		message: `Shell sandbox unavailable: ${reason}. Commands run with Pi's own permissions; only the tool policy bounds them.`,
	};
}

function policyOnly(reason: string): ToolSandboxSelection {
	return { mode: "policy-only", diagnostic: policyOnlyDiagnostic(reason) };
}

/** What every sandbox of one selection shares: the home directory, the package cache, and the user's lists. */
interface SandboxContext {
	homeDir: string;
	cache: () => string | undefined;
	allowedHosts: () => readonly string[];
	passEnv: () => readonly string[];
}

/** Credential files a call must not read: some for every call, the rest unless a person approved it. */
interface SecretPaths {
	always: readonly string[];
	unlessApproved: readonly string[];
}

/** The secret paths hidden from one call. */
function hiddenSecrets(secrets: SecretPaths, permit: ToolExecutionPermit | undefined): string[] {
	return permit?.passCredentials === true ? [...secrets.always] : [...secrets.always, ...secrets.unlessApproved];
}

/** How one call reaches the network: not at all, through the proxy, or directly. */
type NetworkRoute = { kind: "none" } | { kind: "proxy"; endpoint: SandboxProxyEndpoint } | { kind: "full" };

/** What one wrapped call needs from its sandbox, decided before the platform builds its arguments. */
interface WrapRequest {
	shell: ShellConfig;
	command: string;
	cwd: string;
	route: NetworkRoute;
	permit: ToolExecutionPermit | undefined;
	cacheDir: string | undefined;
}

/** What a read-only call needs: the shell, the workspace, and the folders under home it may still read. */
interface ReadOnlyRequest {
	shell: ShellConfig;
	command: string;
	cwd: string;
	/** What the call may still use from the home folder, which stays hidden otherwise. */
	tools: HomeTools;
}

/** A platform's argument builders and the proxy endpoint kind it can bind into its boundary. */
interface PlatformSandbox {
	mode: ToolSandbox["mode"];
	proxyKind: SandboxProxyEndpoint["kind"] | undefined;
	build(request: WrapRequest): { command: string; args: string[] };
	buildReadOnly(request: ReadOnlyRequest): { command: string; args: string[] };
}

/** The port the Linux bridge listens on inside the sandbox's own network namespace. */
const BRIDGE_PORT = 3128;

/** Where the proxy socket appears inside a Linux sandbox; /tmp there is a private tmpfs. */
const BRIDGE_SOCKET = "/tmp/.pi-sandbox/proxy.sock";

/**
 * Wrap a platform builder with what both platforms share: the lazily started proxy, the decision of
 * each call's network route, and the call's environment.
 */
function toolSandbox(platform: PlatformSandbox, context: SandboxContext): ToolSandbox {
	let proxy: Promise<SandboxProxy> | undefined;
	let approver: SandboxHostApprover | undefined;
	const askHost: SandboxHostApprover = async (host, port) => (approver === undefined ? false : approver(host, port));
	const defaultNetwork = (): ToolSandboxNetwork =>
		platform.proxyKind !== undefined && context.allowedHosts().length > 0 ? "allowlist" : "none";
	return {
		mode: platform.mode,
		defaultNetwork,
		onBlockedHost(next) {
			approver = next;
			return () => {
				if (approver === next) approver = undefined;
			};
		},
		async wrapShell(shell, command, cwd, env, permit) {
			if (permit?.readOnly === true) {
				const tools = homeTools(context.homeDir, env.PATH);
				const wrapped = platform.buildReadOnly({ shell, command, cwd, tools });
				return {
					...wrapped,
					env: sandboxEnv(env, {
						command,
						permit,
						cacheDir: undefined,
						proxyPort: undefined,
						passEnv: context.passEnv(),
						homeDir: context.homeDir,
					}),
				};
			}
			let route: NetworkRoute = { kind: "none" };
			if (permit?.allowNetwork === true) route = { kind: "full" };
			else if (permit?.offline === true) route = { kind: "none" };
			else if (platform.proxyKind !== undefined && defaultNetwork() === "allowlist") {
				proxy ??= startSandboxProxy(platform.proxyKind, context.allowedHosts, askHost);
				try {
					route = { kind: "proxy", endpoint: (await proxy).endpoint };
				} catch {
					// The command runs without a network, the safe side; the next call tries to start the proxy again.
					proxy = undefined;
				}
			}
			// An offline call could only poison the shared cache for later installs, never fill it.
			const cacheDir = permit?.offline === true ? undefined : context.cache();
			const wrapped = platform.build({ shell, command, cwd, route, permit, cacheDir });
			const proxyPort =
				route.kind !== "proxy" ? undefined : route.endpoint.kind === "tcp" ? route.endpoint.port : BRIDGE_PORT;
			return {
				...wrapped,
				env: sandboxEnv(env, {
					command,
					permit,
					cacheDir,
					proxyPort,
					passEnv: context.passEnv(),
					homeDir: context.homeDir,
				}),
			};
		},
	};
}

/** Linux bubblewrap: host read-only, workspace read-write, private /tmp, credential directories empty. */
function bwrapPlatform(
	bwrap: string,
	socat: string | undefined,
	homeDir: string,
	secrets: SecretPaths,
): PlatformSandbox {
	let overlays: boolean | undefined;
	return {
		mode: "bwrap",
		proxyKind: socat === undefined ? undefined : "unix",
		build({ shell, command, cwd, route, permit, cacheDir }) {
			const writable = canonicalDirectory(cwd);
			const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
			const masked = MASKED_HOME_DIRS.map((directory) => join(homeDir, directory)).filter(directoryExists);
			const hiddenRoots = ["/tmp", ...masked].filter((path) => writable === path || writable.startsWith(`${path}/`));
			if (hiddenRoots.length > 0) {
				// A tmpfs hides what is below its mount point; recreate the workspace's ancestors inside
				// it so the writable bind below has a target. --dir takes exactly one path each time.
				for (const path of ancestorsBetween(writable, longestPrefix(hiddenRoots))) args.push("--dir", path);
			}
			for (const path of masked) args.push("--tmpfs", path);
			args.push("--bind", writable, writable);
			if (cacheDir !== undefined) args.push("--bind", cacheDir, cacheDir);
			// The policy decision named each outside path. Bind its existing ancestor read-write so a new
			// file can be created; the approval itself remains limited to that named path.
			for (const path of permit?.outsideWorkspace ?? []) {
				const bindPath = existingAncestor(canonicalDirectory(path));
				if (bindPath !== undefined) args.push("--bind", bindPath, bindPath);
			}
			// Mounted after the writable binds so they cover them; a missing path has nothing to protect yet.
			for (const path of permit?.readOnlyPaths ?? []) args.push("--ro-bind-try", path, path);
			// Last, so they also cover a secret inside a writable bind (a workspace in the home folder).
			// An existing folder becomes an empty tmpfs, an existing file reads as empty.
			for (const path of hiddenSecrets(secrets, permit)) {
				const kind = pathKind(path);
				if (kind === "directory") args.push("--tmpfs", path);
				else if (kind === "file") args.push("--ro-bind", "/dev/null", path);
			}
			args.push("--chdir", writable, "--die-with-parent");
			if (route.kind !== "full") args.push("--unshare-net");
			const shellArgs = shellInvocation(shell, command);
			if (route.kind !== "proxy" || route.endpoint.kind !== "unix" || socat === undefined) {
				args.push("--", ...shellArgs);
				return { command: bwrap, args };
			}
			// The bridge runs beside the shell; a private PID namespace ends it when the shell exits.
			args.push("--unshare-pid", "--bind", route.endpoint.path, BRIDGE_SOCKET);
			args.push("--", "/bin/sh", "-c", bridgeScript(socat), "pi-sandbox", ...shellArgs);
			return { command: bwrap, args };
		},
		buildReadOnly({ shell, command, cwd, tools }) {
			const workspace = canonicalDirectory(cwd);
			const home = directoryExists(homeDir) ? canonicalDirectory(homeDir) : undefined;
			const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
			// The home folder becomes an empty, writable tmpfs: caches written there vanish with the command.
			if (home !== undefined && home !== "/tmp") args.push("--tmpfs", home);
			const hiddenRoots = ["/tmp", ...(home === undefined ? [] : [home])].filter(
				(path) => workspace === path || workspace.startsWith(`${path}/`),
			);
			if (hiddenRoots.length > 0) {
				for (const path of ancestorsBetween(workspace, longestPrefix(hiddenRoots))) args.push("--dir", path);
			}
			for (const path of tools.folders) args.push("--ro-bind", path, path);
			for (const link of tools.links) args.push("--symlink", link.target, link.path);
			// Bind sources are host paths, so the tmpfs mounts above do not hide the workspace from them.
			overlays ??= probeOverlay(bwrap);
			if (overlays) args.push("--overlay-src", workspace, "--tmp-overlay", workspace);
			else args.push("--ro-bind", workspace, workspace);
			// Last, so they also cover what a workspace in or above the home folder would show again.
			const masked = MASKED_HOME_DIRS.map((directory) => join(homeDir, directory)).filter(directoryExists);
			for (const path of masked) args.push("--tmpfs", path);
			for (const path of hiddenSecrets(secrets, undefined)) {
				const kind = pathKind(path);
				if (kind === "directory") args.push("--tmpfs", path);
				else if (kind === "file") args.push("--ro-bind", "/dev/null", path);
			}
			// A private PID namespace ends every process the command started when its shell exits.
			args.push("--chdir", workspace, "--die-with-parent", "--unshare-net", "--unshare-pid");
			args.push("--", ...shellInvocation(shell, command));
			return { command: bwrap, args };
		},
	};
}

/**
 * Whether this bwrap and kernel can mount a throwaway overlay (bwrap 0.10 or later, overlayfs in
 * user namespaces). Asked once, at the first read-only call, so sessions without delegates never pay.
 */
function probeOverlay(bwrap: string): boolean {
	const temporary = probeDirectory();
	if (temporary === undefined) return false;
	const result = spawnProcessSync(
		bwrap,
		["--ro-bind", "/", "/", "--dev", "/dev", "--overlay-src", temporary, "--tmp-overlay", temporary, "--", "true"],
		{ encoding: "utf-8", timeout: 5000, stdio: ["ignore", "ignore", "ignore"] },
	);
	return result.error === undefined && result.status === 0;
}

/** `/proc/net/tcp` names a listening 127.0.0.1 socket by its address and port in hex, with state 0A. */
const BRIDGE_LISTENING = `0100007F:${BRIDGE_PORT.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A`;

/**
 * Start socat on the sandbox's loopback, wait until it listens (at most two seconds), then replace
 * this shell with the command's shell, whose arguments arrive as `"$@"` without being parsed again.
 */
function bridgeScript(socat: string): string {
	return [
		`${quoteShell(socat)} TCP-LISTEN:${BRIDGE_PORT},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${BRIDGE_SOCKET} </dev/null >/dev/null 2>&1 &`,
		`n=0; until grep -q '${BRIDGE_LISTENING}' /proc/net/tcp 2>/dev/null; do n=$((n+1)); [ $n -gt 200 ] && break; sleep 0.01; done`,
		'exec "$@"',
	].join("\n");
}

/** macOS sandbox-exec: reads everywhere, writes only under approved paths, workspace, cache, and temp directories. */
function sandboxExecPlatform(sandboxExec: string, homeDir: string, secrets: SecretPaths): PlatformSandbox {
	return {
		mode: "sandbox-exec",
		proxyKind: "tcp",
		build({ shell, command, cwd, route, permit, cacheDir }) {
			const writable = canonicalDirectory(cwd);
			const approvedWrites = (permit?.outsideWorkspace ?? [])
				.map((path) => existingAncestor(canonicalDirectory(path)))
				.filter((path): path is string => path !== undefined);
			const writeRoots = [writable, ...(cacheDir === undefined ? [] : [cacheDir]), ...approvedWrites];
			const profile = [
				"(version 1)",
				"(allow default)",
				"(deny file-write*)",
				`(allow file-write* (literal "/dev/null") (subpath "/private/tmp") (subpath "/private/var/folders") ${writeRoots.map((path) => `(subpath ${quoteSandboxString(path)})`).join(" ")})`,
				// Later rules win in a sandbox profile, so these deny writes the allow above granted.
				...(permit?.readOnlyPaths ?? []).map((path) => `(deny file-write* (subpath ${quoteSandboxString(path)}))`),
				...MASKED_HOME_DIRS.map(
					(directory) => `(deny file-read* (subpath ${quoteSandboxString(join(homeDir, directory))}))`,
				),
				// A subpath rule covers the path itself, so it hides a file as well as a folder.
				...hiddenSecrets(secrets, permit).map((path) => `(deny file-read* (subpath ${quoteSandboxString(path)}))`),
				...(route.kind === "full" ? [] : ["(deny network*)"]),
				...(route.kind === "proxy" && route.endpoint.kind === "tcp"
					? [`(allow network-outbound (remote ip "localhost:${route.endpoint.port}"))`]
					: []),
			].join(" ");
			return { command: sandboxExec, args: ["-p", profile, ...shellInvocation(shell, command)] };
		},
		buildReadOnly({ shell, command, cwd, tools }) {
			const readable = [canonicalDirectory(cwd), ...tools.folders];
			const profile = [
				"(version 1)",
				"(allow default)",
				// macOS has no throwaway overlay: writes are refused, temporary folders included.
				"(deny file-write*)",
				'(allow file-write* (literal "/dev/null"))',
				// Metadata stays readable so tools can resolve the paths that lead to the workspace.
				`(deny file-read-data (subpath ${quoteSandboxString(homeDir)}))`,
				`(allow file-read-data ${readable.map((path) => `(subpath ${quoteSandboxString(path)})`).join(" ")})`,
				...MASKED_HOME_DIRS.map(
					(directory) => `(deny file-read* (subpath ${quoteSandboxString(join(homeDir, directory))}))`,
				),
				...hiddenSecrets(secrets, undefined).map(
					(path) => `(deny file-read* (subpath ${quoteSandboxString(path)}))`,
				),
				"(deny network*)",
			].join(" ");
			return { command: sandboxExec, args: ["-p", profile, ...shellInvocation(shell, command)] };
		},
	};
}

/** The shell and its arguments; the command is the last argument only when the shell reads it from argv. */
function shellInvocation(shell: ShellConfig, command: string): string[] {
	// The shell receives its command through the same transport as without a sandbox. Appending it
	// for stdin/env would make the shell ignore the input it expects.
	if (shell.commandTransport === "argv" || shell.commandTransport === undefined) {
		return [shell.shell, ...shell.args, command];
	}
	return [shell.shell, ...shell.args];
}

/** A directory created on first use; undefined when it cannot be created, so calls run without a cache. */
function lazyDirectory(path: string): () => string | undefined {
	let created = false;
	return () => {
		if (!created) {
			try {
				mkdirSync(path, { recursive: true });
			} catch {
				return undefined;
			}
			created = true;
		}
		return path;
	};
}

/** The temporary directory the probe runs in, when it exists. */
function probeDirectory(): string | undefined {
	const temporary = process.env.TMPDIR ?? "/tmp";
	return directoryExists(temporary) ? temporary : undefined;
}

/** Run one harmless command without network, proxy, or cache; returns why the sandbox cannot start, or undefined. */
function probe(platform: PlatformSandbox): string | undefined {
	const temporary = probeDirectory();
	if (temporary === undefined) return "no temporary directory for the probe";
	const wrapped = platform.build({
		shell: { shell: "/bin/sh", args: ["-c"] },
		command: "true",
		cwd: temporary,
		route: { kind: "none" },
		permit: undefined,
		cacheDir: undefined,
	});
	const result = spawnProcessSync(wrapped.command, wrapped.args, {
		encoding: "utf-8",
		timeout: 5000,
		stdio: ["ignore", "ignore", "pipe"],
	});
	if (result.error) return result.error.message;
	if (result.status !== 0) return (result.stderr || `exit code ${result.status}`).trim().split("\n")[0] ?? "failed";
	return undefined;
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
	for (const directory of (env.PATH ?? "").split(delimiter)) {
		if (!directory) continue;
		const candidate = join(directory, name);
		if (executableExists(candidate)) return candidate;
	}
	return undefined;
}

function executableExists(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Whether a path is a folder, another existing entry (a file), or missing; a link counts as its target. */
function pathKind(path: string): "directory" | "file" | "missing" {
	try {
		return statSync(path).isDirectory() ? "directory" : "file";
	} catch {
		return "missing";
	}
}

function directoryExists(path: string): boolean {
	try {
		accessSync(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function canonicalDirectory(path: string): string {
	return resolvePath(path);
}

/** The path itself when it exists, else its nearest existing parent; root is never created for a missing child. */
function existingAncestor(path: string): string | undefined {
	let current = path;
	while (!directoryExists(current)) {
		const parent = dirnamePath(current);
		if (parent === current) return undefined;
		current = parent;
	}
	return current;
}

function dirnamePath(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash > 0 ? path.slice(0, slash) : "/";
}

function ancestorsBetween(child: string, root: string): string[] {
	const parts: string[] = [];
	let current = child;
	while (current !== root && current.length > root.length) {
		parts.unshift(current);
		current = dirnamePath(current);
	}
	return parts;
}

/** The longest of the paths that hold `path`, so nested mounts are recreated only inside the outermost. */
function longestPrefix(candidates: readonly string[]): string {
	let result = candidates[0] as string;
	for (const candidate of candidates) if (candidate.length > result.length) result = candidate;
	return result;
}

function quoteSandboxString(value: string): string {
	return JSON.stringify(value);
}

/** One word for `/bin/sh`, in single quotes. */
function quoteShell(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}
