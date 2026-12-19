/**
 * The operating-system sandbox for local shell tools. It bounds what a command can write and, unless
 * the policy approved network use, what it can reach over the network. Platforms without a usable
 * sandbox get a policy-only fallback that is reported at startup, never silently assumed.
 */

import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnProcessSync } from "../utils/child-process.ts";
import { resolvePath } from "../utils/paths.ts";
import type { ShellConfig } from "../utils/shell.ts";

/** How shell commands are confined. `policy-only` means only the deterministic policy applies. */
export type ToolSandboxMode = "bwrap" | "sandbox-exec" | "policy-only";

/** What a policy and its approvals let one tool call do beyond the sandbox's default. */
export interface ToolExecutionPermit {
	/** Let the command reach the network; absent means no network. */
	allowNetwork?: boolean;
	/** Paths outside the workspace the call was approved to use; the sandbox makes each one writable. */
	outsideWorkspace?: readonly string[];
}

/** What startup should report about the sandbox. */
export interface ToolSandboxDiagnostic {
	type: "info" | "warning";
	message: string;
}

/** A sandbox that wraps one local shell invocation. */
export interface ToolSandbox {
	mode: Exclude<ToolSandboxMode, "policy-only">;
	/** The command and arguments that run `command` inside the boundary. */
	wrapShell(
		shell: ShellConfig,
		command: string,
		cwd: string,
		env: NodeJS.ProcessEnv,
		permit: ToolExecutionPermit | undefined,
	): { command: string; args: string[] };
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
}

/** Credential directories under the home directory that a shell command must not read. */
const MASKED_HOME_DIRS = [".ssh", ".aws", ".kube", ".gnupg", ".docker"];

/** Create the strongest sandbox this platform can use, and say plainly when it has none. */
export function createToolSandbox(options: ToolSandboxOptions = {}): ToolSandboxSelection {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	if (platform === "linux") {
		const bwrap = findOnPath("bwrap", env);
		if (bwrap !== undefined) {
			const sandbox = bwrapSandbox(bwrap, homeDir);
			const probeDir = probeDirectory();
			const problem =
				probeDir === undefined ? "no temporary directory for the probe" : probeSandbox(sandbox, probeDir);
			if (problem === undefined) {
				return {
					sandbox,
					mode: "bwrap",
					diagnostic: {
						type: "info",
						message:
							"Shell sandbox: bubblewrap (workspace writable, other host paths read-only, network off by default).",
					},
				};
			}
			return policyOnly(`bubblewrap is installed but cannot create a sandbox here (${problem})`);
		}
		return policyOnly("bubblewrap (bwrap) is not installed");
	}
	if (platform === "darwin") {
		const sandboxExec = options.sandboxExecPath ?? "/usr/bin/sandbox-exec";
		if (executableExists(sandboxExec)) {
			const sandbox = sandboxExecSandbox(sandboxExec, homeDir);
			const probeDir = probeDirectory();
			const problem =
				probeDir === undefined ? "no temporary directory for the probe" : probeSandbox(sandbox, probeDir);
			if (problem === undefined) {
				return {
					sandbox,
					mode: "sandbox-exec",
					diagnostic: {
						type: "info",
						message:
							"Shell sandbox: sandbox-exec (workspace writable, other host paths read-only, network off by default).",
					},
				};
			}
			return policyOnly(`sandbox-exec cannot create a sandbox here (${problem})`);
		}
		return policyOnly("sandbox-exec is not available");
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

/** Linux bubblewrap: host read-only, workspace read-write, private /tmp, credential directories empty, network off. */
function bwrapSandbox(bwrap: string, homeDir: string): ToolSandbox {
	return {
		mode: "bwrap",
		wrapShell(shell, command, cwd, _env, permit) {
			const writable = canonicalDirectory(cwd);
			const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
			const masked = MASKED_HOME_DIRS.map((directory) => join(homeDir, directory)).filter(directoryExists);
			const hiddenRoots = ["/tmp", ...masked].filter((path) => writable === path || writable.startsWith(`${path}/`));
			if (hiddenRoots.length > 0) {
				// A tmpfs hides what is below its mount point; recreate the workspace's ancestors inside
				// it so the writable bind below has a target. --dir takes exactly one path each time.
				for (const path of ancestorsBetween(writable, longestPrefix(hiddenRoots))) args.push("--dir", path);
			}
			for (const directory of MASKED_HOME_DIRS) {
				const path = join(homeDir, directory);
				if (masked.includes(path)) args.push("--tmpfs", path);
			}
			args.push("--bind", writable, writable);
			// The policy decision named each outside path. Bind its existing ancestor read-write so a new
			// file can be created; the approval itself remains limited to that named path.
			for (const path of permit?.outsideWorkspace ?? []) {
				const bindPath = existingAncestor(canonicalDirectory(path));
				if (bindPath !== undefined) args.push("--bind", bindPath, bindPath);
			}
			args.push("--chdir", writable, "--die-with-parent");
			if (permit?.allowNetwork !== true) args.push("--unshare-net");
			// The shell receives its command through the same transport as without a sandbox. Appending
			// it for stdin/env would make the shell ignore the input it expects.
			if (shell.commandTransport === "argv" || shell.commandTransport === undefined) {
				args.push("--", shell.shell, ...shell.args, command);
			} else {
				args.push("--", shell.shell, ...shell.args);
			}
			return { command: bwrap, args };
		},
	};
}

/** macOS sandbox-exec: reads everywhere, writes only under approved paths, workspace, and temp directories. */
function sandboxExecSandbox(sandboxExec: string, homeDir: string): ToolSandbox {
	return {
		mode: "sandbox-exec",
		wrapShell(shell, command, cwd, _env, permit) {
			const writable = canonicalDirectory(cwd);
			const approvedWrites = (permit?.outsideWorkspace ?? [])
				.map((path) => existingAncestor(canonicalDirectory(path)))
				.filter((path): path is string => path !== undefined);
			const profile = [
				"(version 1)",
				"(allow default)",
				"(deny file-write*)",
				`(allow file-write* (literal "/dev/null") (subpath ${quoteSandboxString(writable)}) (subpath "/private/tmp") (subpath "/private/var/folders")${approvedWrites.length === 0 ? "" : ` ${approvedWrites.map((path) => `(subpath ${quoteSandboxString(path)})`).join(" ")}`})`,
				...MASKED_HOME_DIRS.map(
					(directory) => `(deny file-read* (subpath ${quoteSandboxString(join(homeDir, directory))}))`,
				),
				...(permit?.allowNetwork === true ? [] : ["(deny network*)"]),
			].join(" ");
			if (shell.commandTransport === "argv" || shell.commandTransport === undefined) {
				return { command: sandboxExec, args: ["-p", profile, shell.shell, ...shell.args, command] };
			}
			return { command: sandboxExec, args: ["-p", profile, shell.shell, ...shell.args] };
		},
	};
}

/** Run one harmless command; returns why a tool cannot start, or undefined when it works. */
function probeDirectory(): string | undefined {
	const temporary = process.env.TMPDIR ?? "/tmp";
	return directoryExists(temporary) ? temporary : undefined;
}

function probeSandbox(sandbox: ToolSandbox, temporary: string): string | undefined {
	const wrapped = sandbox.wrapShell({ shell: "/bin/sh", args: ["-c"] }, "true", temporary, process.env, undefined);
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
