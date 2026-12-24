/**
 * The deterministic default permission policy for tool calls, and the rule names it reports.
 *
 * The policy reads a call's declared capabilities, the paths it names, and the text of shell
 * commands. It never trusts tool annotations and never asks a model: the same call gets the same
 * decision. Rules are matched by name when the user saves an approval, and the names are part of
 * the public contract.
 */

import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalizePath, isPathWithin, resolvePath } from "../utils/paths.ts";
import { type ParsedShell, parseShell, shellCommands } from "../utils/shell-words.ts";
import type {
	ToolApprovalTarget,
	ToolCapability,
	ToolCapabilityQuery,
	ToolPolicy,
	ToolPolicyDecision,
	ToolUndoScope,
} from "./extensions/types.ts";

/** The settings of the default policy. The host passes the session's working directory. */
export interface ToolPolicyOptions {
	/** The session's working directory; the workspace root of reads and writes. */
	cwd: string;
	/** Informational only: project trust controls startup resources, not this runtime boundary. */
	projectTrusted?: boolean;
}

/** A rule the default policy reports in a decision. The names are stable and readable. */
export type ToolPolicyRule =
	| "workspace.read"
	| "workspace.write"
	| "outside.workspace"
	| "network"
	| "dependency.install"
	| "dependency.install.global"
	| "credentials.env"
	| "credentials.read"
	| "privilege.elevation"
	| "privilege.mode"
	| "delete"
	| "git.destructive"
	| "shell.unknown-intent"
	| "unknown.agent-tool"
	| "unknown.custom-tool";

/** A default-policy decision, with the target a saved rule must cover. */
type RuleDecision = ToolPolicyDecision & { rule: ToolPolicyRule; target?: ToolApprovalTarget };

/** Files that hold credentials, matched by name, extension, or the directory that holds them. */
const CREDENTIAL_FILES: readonly RegExp[] = [
	/(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/,
	/(^|\/)\.netrc$/,
	/(^|\/)\.pgpass$/,
	/(^|\/)credentials(\.json|\.db)?$/i,
	/(^|\/)\.env(\.[^/]+)?$/,
	/\/(\.aws|\.gcp|\.azure|\.kube|\.docker|\.ssh|\.gnupg)\//,
	/(^|\/)(\.npmrc|\.pypirc|\.git-credentials|\.gitconfig)$/,
	/\.(pem|key|p12|pfx|jks)$/i,
];

/** Environment variable names whose value is a credential. */
const CREDENTIAL_ENV =
	/^(?:[A-Z0-9_]+_)?(?:API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY|CLIENT_SECRET)/;

/** Environment variables that hold a shell's name or a session token; reading them is not a credential read. */
const SAFE_SHELL_ENV =
	/^(?:SHELL|OLDPWD|PWD|RANDOM|SECONDS|LINENO|PPID|UID|EUID|GID|EGID|HOSTNAME|HOSTTYPE|OSTYPE|MACHTYPE|SHLVL)$/;

/** An argument that only asks an interpreter for its version or help. */
const VERSION_OR_HELP = /^(?:-{1,2}(?:version|v|help|h))$/i;

/** Commands that run code given as an argument, which the policy cannot read as a command. */
const INTERPRETERS = new Set([
	".",
	"source",
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"fish",
	"pwsh",
	"powershell",
	"cmd",
	"cscript",
	"wscript",
	"python",
	"python2",
	"python3",
	"node",
	"nodejs",
	"deno",
	"ruby",
	"perl",
	"php",
	"lua",
	"rscript",
	"osascript",
	"eval",
]);

/** Commands that fetch or install dependencies, which need the network and commonly write outside the workspace. */
const PACKAGE_MANAGERS = new Set([
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"bun",
	"bunx",
	"pip",
	"pipx",
	"pip3",
	"uv",
	"poetry",
	"cargo",
	"go",
	"gem",
	"composer",
	"conda",
	"brew",
	"apt",
	"apt-get",
	"dnf",
	"yum",
	"pacman",
	"apk",
	"nix",
	"nix-env",
	"winget",
	"choco",
	"scoop",
	"dotnet",
]);

/** Commands that reach the network. */
const NETWORK_COMMANDS = new Set([
	"curl",
	"wget",
	"nc",
	"netcat",
	"ncat",
	"socat",
	"telnet",
	"ssh",
	"scp",
	"sftp",
	"rsync",
	"ftp",
	"aws",
	"gcloud",
	"az",
	"gh",
	"kubectl",
	"helm",
	"terraform",
]);

/** Wrappers that run the command in the words after their own arguments. */
const WRAPPERS = new Set([
	"env",
	"nice",
	"ionice",
	"time",
	"nohup",
	"command",
	"builtin",
	"exec",
	"stdbuf",
	"timeout",
	"xargs",
]);

/** Commands that read their arguments without changing files: their arguments are not code or other programs. */
const SAFE_READ_COMMANDS = new Set([
	"[",
	"basename",
	"cat",
	"cut",
	"diff",
	"dirname",
	"false",
	"file",
	"grep",
	"head",
	"ls",
	"pwd",
	"realpath",
	"rg",
	"sort",
	"stat",
	"tail",
	"test",
	"tr",
	"true",
	"uniq",
	"wc",
]);

/** Commands that only print their arguments: `echo "// note"` names no path, so no argument is checked as one. */
const PRINT_COMMANDS = new Set(["echo", "printf"]);

/** Commands whose non-option arguments are paths they may change. */
const SAFE_WRITE_COMMANDS = new Set(["cp", "ln", "mkdir", "mv", "patch", "tee", "touch", "truncate"]);

/** Git subcommands that change the working tree or history, and need confirmation. */
const GIT_CHANGES = new Set([
	"checkout",
	"switch",
	"restore",
	"merge",
	"rebase",
	"cherry-pick",
	"revert",
	"am",
	"apply",
	"filter-branch",
]);

/** `nix` subcommands that install packages. */
const NIX_INSTALL = new Set(["install", "profile", "update", "upgrade", "add"]);

/** Rules in the order a more specific risk wins over a generic one at the same decision strength. */
const RULE_PRIORITY: Record<ToolPolicyRule, number> = {
	"privilege.elevation": 100,
	delete: 100,
	"git.destructive": 100,
	"privilege.mode": 95,
	"credentials.env": 90,
	"credentials.read": 90,
	"dependency.install.global": 85,
	"dependency.install": 80,
	network: 75,
	"outside.workspace": 70,
	"unknown.agent-tool": 60,
	"unknown.custom-tool": 60,
	"shell.unknown-intent": 65,
	"workspace.write": 10,
	"workspace.read": 0,
};

const STRENGTH = { allow: 0, confirm: 1, deny: 2 } as const;

/**
 * Create the default policy. `core/agent-session` uses it when the host configures no policy, so
 * every session is safe by default.
 */
export function createDefaultToolPolicy(options: ToolPolicyOptions): ToolPolicy {
	const cwd = canonicalForPolicy(options.cwd, options.cwd);
	return {
		query(query) {
			return decideDefaultToolCall(query, cwd);
		},
	};
}

/** The default decision for one call. Exported so a host can compose rules with its own. */
export function decideDefaultToolCall(query: ToolCapabilityQuery, cwd: string): ToolPolicyDecision {
	cwd = canonicalForPolicy(cwd, cwd);
	const input = query.input ?? {};
	switch (query.toolName) {
		case "read":
		case "grep":
		case "find":
		case "ls":
			return decideFileRead(query, cwd, input);
		case "write":
		case "edit":
			return decideFileWrite(cwd, input);
		case "bash":
			return decideShell(input.command, cwd, "");
		case "powershell":
			return decideShell(input.command, cwd, " (PowerShell syntax is not parsed; inspect the command)");
		default:
			return decideUnknownTool(query, cwd);
	}
}

function allow(rule: ToolPolicyRule, reason: string, target?: ToolApprovalTarget): RuleDecision {
	return { decision: "allow", reason, rule, ...(target ? { target } : {}) };
}

function confirm(
	rule: ToolPolicyRule,
	reason: string,
	target?: ToolApprovalTarget,
	undo?: ToolUndoScope,
): RuleDecision {
	return { decision: "confirm", reason, rule, ...(target ? { target } : {}), ...(undo ? { undo } : {}) };
}

function decideFileRead(query: ToolCapabilityQuery, cwd: string, input: Record<string, unknown>): ToolPolicyDecision {
	const named = namedPath(input);
	const paths = query.paths.length > 0 ? query.paths : named === undefined ? [] : [resolvePath(named, cwd)];
	for (const path of paths) {
		const absolute = canonicalForPolicy(path, cwd);
		if (isCredentialPath(absolute))
			return confirm("credentials.read", `${absolute} holds credentials`, { path: absolute });
		if (outsideWorkspace(absolute, cwd))
			return confirm("outside.workspace", `${absolute} is outside the workspace`, { path: absolute });
	}
	if (paths.length === 0) return allow("workspace.read", "the call searches the workspace");
	return allow("workspace.read", `${paths[0]} is in the workspace`, { path: paths[0] });
}

function decideFileWrite(cwd: string, input: Record<string, unknown>): ToolPolicyDecision {
	const path = namedPath(input);
	if (path === undefined) return confirm("unknown.custom-tool", "the write names no path this policy can read");
	const absolute = canonicalForPolicy(path, cwd);
	if (isCredentialPath(absolute))
		return confirm("credentials.read", `${absolute} holds credentials`, { path: absolute });
	if (outsideWorkspace(absolute, cwd))
		return confirm("outside.workspace", `${absolute} is outside the workspace`, { path: absolute });
	return allow("workspace.write", `${absolute} is in the workspace`, { path: absolute });
}

/** Decide a shell command: its redirections, its substitutions, then each command in it. */
function decideShell(command: unknown, cwd: string, reasonSuffix: string): ToolPolicyDecision {
	if (typeof command !== "string" || command.trim() === "") {
		return confirm("shell.unknown-intent", "the command is empty or not text");
	}
	return decideShellText(command, cwd, reasonSuffix);
}

function decideShellText(text: string, cwd: string, reasonSuffix: string): RuleDecision {
	const parsed = parseShell(text);
	const decisions: RuleDecision[] = [];
	for (const substitution of parsed.substitutions) {
		decisions.push(decideShellText(renderParsed(substitution), cwd, reasonSuffix));
	}
	decisions.push(...decideRedirections(parsed, cwd, reasonSuffix));
	for (const words of shellCommands(parsed)) decisions.push(decideWords(words, cwd, reasonSuffix));
	const credential = credentialVariableRead(text);
	if (credential !== undefined)
		decisions.push(confirm("credentials.env", `the command reads ${credential}, a credential${reasonSuffix}`));
	const decided = strongest(decisions);
	// A specific risk is more useful than "unknown intent" even when the line also hides input.
	if (decided !== undefined && decided.decision !== "allow") {
		const undoable = decisions.every((decision) => decision === decided || decision.decision === "allow");
		// Undo covers only the deciding command; another risky part, or input the policy cannot
		// resolve, could do what no checkpoint restores.
		if (undoable && !parsed.unreliable && !parsedHasUnresolvedInput(parsed)) return decided;
		return withoutUndo(decided);
	}
	if (parsedHasUnresolvedInput(parsed)) {
		return confirm(
			"shell.unknown-intent",
			`the command reads files this policy cannot resolve: ${summarize(text)}${reasonSuffix}`,
		);
	}
	if (parsed.unreliable) {
		return confirm(
			"shell.unknown-intent",
			`the command hides code this policy cannot read: ${summarize(text)}${reasonSuffix}`,
		);
	}
	return (
		decided ??
		confirm("shell.unknown-intent", `the command has no readable program: ${summarize(text)}${reasonSuffix}`)
	);
}

/** A decision without its undo scope, for a line that does more than the command the scope describes. */
function withoutUndo(decision: RuleDecision): RuleDecision {
	if (decision.decision !== "confirm" || decision.undo === undefined) return decision;
	const { undo: _undo, ...rest } = decision;
	return rest;
}

/**
 * Workspace paths a command names literally, absolute; undefined when one is outside the workspace
 * or is a pattern or expansion the policy cannot resolve to exact paths.
 */
function literalWorkspacePaths(words: readonly string[], cwd: string): string[] | undefined {
	if (words.length === 0) return undefined;
	const paths: string[] = [];
	for (const word of words) {
		if (/[*?[\]{}$`~]/.test(word) || word.startsWith(":")) return undefined;
		const absolute = canonicalForPolicy(word, cwd);
		if (outsideWorkspace(absolute, cwd)) return undefined;
		paths.push(absolute);
	}
	return paths;
}

/** True when a word holds a parameter or command expansion whose result decides what the command reads. */
function parsedHasUnresolvedInput(parsed: ParsedShell): boolean {
	return parsed.segments.some(
		(segment) => segment.kind === "word" && segment.alternate === undefined && /[$`]/.test(segment.text),
	);
}

/** The name of a credential environment variable the command reads, such as `$GITHUB_TOKEN`. */
function credentialVariableRead(text: string): string | undefined {
	for (const match of text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
		const name = match[1] as string;
		if (SAFE_SHELL_ENV.test(name)) continue;
		if (CREDENTIAL_ENV.test(name)) return name;
	}
	return undefined;
}

/** A parsed line's redirections: a file outside the workspace or one that holds credentials asks. */
function decideRedirections(parsed: ParsedShell, cwd: string, reasonSuffix: string): RuleDecision[] {
	const decisions: RuleDecision[] = [];
	for (const file of [...parsed.inputFiles, ...parsed.outputFiles]) {
		const absolute = canonicalForPolicy(file, cwd);
		if (isCredentialPath(absolute)) {
			decisions.push(
				confirm(
					"credentials.read",
					`the command reads or writes ${absolute}, which holds credentials${reasonSuffix}`,
					{ path: absolute },
				),
			);
		} else if (outsideWorkspace(absolute, cwd)) {
			decisions.push(
				confirm(
					"outside.workspace",
					`the command reads or writes ${absolute}, outside the workspace${reasonSuffix}`,
					{ path: absolute },
				),
			);
		}
	}
	for (const file of parsed.outputFiles) {
		const absolute = canonicalForPolicy(file, cwd);
		if (!isCredentialPath(absolute) && !outsideWorkspace(absolute, cwd)) {
			decisions.push(allow("workspace.write", `the command writes ${absolute}${reasonSuffix}`, { path: absolute }));
		}
	}
	return decisions;
}

/** Decide one command, unwrapping `env`, `nice`, `timeout`, and similar words before it. */
function decideWords(words: readonly string[], cwd: string, reasonSuffix: string): RuleDecision {
	for (const word of words) {
		if (!isAssignment(word)) continue;
		const name = word.slice(0, word.indexOf("="));
		if (CREDENTIAL_ENV.test(name))
			return confirm("credentials.env", `the command sets ${name}, a credential${reasonSuffix}`);
	}

	let index = 0;
	while (index < words.length) {
		const word = words[index] as string;
		if (isAssignment(word)) {
			index++;
			continue;
		}
		if (word === "sudo" || word === "doas" || word === "pkexec") {
			return confirm(
				"privilege.elevation",
				`the command runs with elevated privileges: ${summarize(words.join(" "))}${reasonSuffix}`,
				{
					command: word,
				},
			);
		}
		if (!WRAPPERS.has(commandName(word))) break;
		const wrapper = commandName(word);
		index++;
		if (wrapper === "env") index = skipEnvOptions(words, index);
		else if (wrapper === "timeout") {
			while (index < words.length && (words[index] as string).startsWith("-")) index++;
			index++;
		} else if (wrapper === "nice" || wrapper === "ionice") {
			while (index < words.length && (words[index] as string).startsWith("-"))
				index += (words[index] as string) === "-n" ? 2 : 1;
		} else if (wrapper === "xargs") {
			return confirm(
				"shell.unknown-intent",
				`the command makes xargs run another action: ${summarize(words.join(" "))}${reasonSuffix}`,
				{
					command: wrapper,
				},
			);
		}
	}
	const name = words[index];
	if (name === undefined) return confirm("shell.unknown-intent", `the command has no readable program${reasonSuffix}`);
	return decideProgram(name, words.slice(index + 1), cwd, reasonSuffix);
}

function skipEnvOptions(words: readonly string[], start: number): number {
	let index = start;
	while (index < words.length) {
		const word = words[index] as string;
		if (!word.startsWith("-") && !isAssignment(word)) return index;
		if (word === "-u" || word === "--unset") index += 2;
		else index++;
	}
	return index;
}

/** Decide a command by program name; file arguments it reads or writes are checked against the workspace. */
function decideProgram(name: string, args: readonly string[], cwd: string, reasonSuffix: string): RuleDecision {
	const base = commandName(name);
	if (PRINT_COMMANDS.has(base)) return allow("workspace.read", `the command only prints text${reasonSuffix}`);
	const shown = summarize([name, ...args].join(" "));
	const pathArgs = pathArguments(args);
	const outside = pathArgs.find((arg) => outsideWorkspace(canonicalForPolicy(arg, cwd), cwd));
	const credential = argumentValues(args).find((arg) => isCredentialPath(canonicalForPolicy(arg, cwd)));
	if (credential)
		return confirm("credentials.read", `the command names ${credential}, which holds credentials${reasonSuffix}`, {
			path: canonicalForPolicy(credential, cwd),
		});
	if (
		base === "find" &&
		args.some((arg) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fls", "-fprint"].includes(arg))
	) {
		return confirm("shell.unknown-intent", `the command makes find run another action: ${shown}${reasonSuffix}`, {
			command: base,
		});
	}
	if (base === "sed") {
		const script = sedScript(args);
		if (script === undefined || /(?:^|[;{}\n])\s*\d*(?:,\d*)?\s*[ew]/.test(script)) {
			return confirm("shell.unknown-intent", `sed may execute a command or write a file: ${shown}${reasonSuffix}`, {
				command: base,
			});
		}
	}
	if (base === "awk" || base === "gawk" || base === "mawk" || base === "nawk") {
		return confirm("shell.unknown-intent", `awk may run programs or write files: ${shown}${reasonSuffix}`, {
			command: base,
		});
	}
	if (base === "rm" || base === "rmdir" || base === "shred" || base === "unlink" || base === "rd") {
		const operands = args.filter((arg) => !arg.startsWith("-") && !isAssignment(arg));
		const deleted = operands.at(-1);
		const deleteTarget = deleted === undefined ? undefined : canonicalForPolicy(deleted, cwd);
		if (outside) {
			return confirm(
				"delete",
				`the command deletes ${outside}, outside the workspace${reasonSuffix}`,
				deleteTarget ? { path: deleteTarget } : undefined,
			);
		}
		// shred overwrites before it deletes; its effect is the same loss, and a checkpoint still restores it.
		const paths = literalWorkspacePaths(operands, cwd);
		return confirm(
			"delete",
			`the command deletes files: ${shown}${reasonSuffix}`,
			deleteTarget ? { path: deleteTarget } : undefined,
			paths === undefined ? undefined : { kind: "delete", paths },
		);
	}
	if (base === "git") return decideGit(args, cwd, reasonSuffix);
	if (
		base === "chmod" ||
		base === "chown" ||
		base === "chgrp" ||
		base === "setfacl" ||
		base === "icacls" ||
		base === "takeown"
	) {
		return confirm("privilege.mode", `the command changes permissions: ${shown}${reasonSuffix}`, { command: base });
	}
	if (
		(base === "kill" || base === "pkill" || base === "killall") &&
		args.some((arg) => arg === "-9" || arg === "-KILL")
	) {
		return confirm("privilege.elevation", `the command ends other processes: ${shown}${reasonSuffix}`, {
			command: base,
		});
	}
	if (PACKAGE_MANAGERS.has(base)) {
		if (isGlobalInstall(base, args)) {
			return confirm(
				"dependency.install.global",
				`the command installs outside the workspace, for the whole machine: ${shown}${reasonSuffix}`,
				{ command: base },
			);
		}
		if (isInstall(base, args))
			return confirm("dependency.install", `the command installs dependencies: ${shown}${reasonSuffix}`, {
				command: base,
			});
		if (isSafePackageCommand(base, args))
			return allow("workspace.write", `the command runs a local build or test script: ${shown}${reasonSuffix}`);
		if (isNetworkCommand(base, args))
			return confirm("network", `the command reaches the network: ${shown}${reasonSuffix}`, networkTarget(args));
		if (base === "npx" || base === "bunx") {
			return confirm("dependency.install", `the command downloads and runs a package: ${shown}${reasonSuffix}`, {
				command: base,
			});
		}
	}
	if (INTERPRETERS.has(base)) {
		// Asking for a version or help runs nothing of the script.
		const helpOnly = args.length > 0 && args.every((arg) => VERSION_OR_HELP.test(arg));
		if (helpOnly) return allow("workspace.read", `the command only asks ${base} for its version${reasonSuffix}`);
		return confirm("shell.unknown-intent", `the command runs code through ${base}: ${shown}${reasonSuffix}`, {
			command: base,
		});
	}
	if (NETWORK_COMMANDS.has(base) || isNetworkCommand(base, args)) {
		return confirm("network", `the command reaches the network: ${shown}${reasonSuffix}`, networkTarget(args, base));
	}
	if (outside) {
		return confirm("outside.workspace", `the command touches ${outside}, outside the workspace${reasonSuffix}`, {
			path: canonicalForPolicy(outside, cwd),
		});
	}
	if (SAFE_READ_COMMANDS.has(base))
		return allow("workspace.read", `the command stays in the workspace${reasonSuffix}`);
	if (SAFE_WRITE_COMMANDS.has(base)) {
		const path = pathArgs.at(-1);
		return allow(
			"workspace.write",
			`the command changes files in the workspace${reasonSuffix}`,
			path ? { path: canonicalForPolicy(path, cwd) } : undefined,
		);
	}
	return confirm(
		"shell.unknown-intent",
		`the command is not in the policy's known-safe set: ${shown}${reasonSuffix}`,
		{ command: base },
	);
}

function decideGit(args: readonly string[], cwd: string, reasonSuffix: string): RuleDecision {
	let index = 0;
	while (index < args.length && (args[index] as string).startsWith("-")) {
		const option = args[index] as string;
		if (option === "-c" || option.startsWith("--config-env")) {
			return confirm(
				"shell.unknown-intent",
				`git configuration can run another command: ${summarize(["git", ...args].join(" "))}${reasonSuffix}`,
				{ command: "git" },
			);
		}
		if ((option === "-C" || option === "--git-dir" || option === "--work-tree") && args[index + 1] !== undefined) {
			const target = args[index + 1] as string;
			if (outsideWorkspace(canonicalForPolicy(target, cwd), cwd)) {
				return confirm("outside.workspace", `git runs against ${target}, outside the workspace${reasonSuffix}`);
			}
			index += 2;
			continue;
		}
		index++;
	}
	const subcommand = args[index];
	const rest = args.slice(index + 1);
	const shown = summarize(["git", ...args].join(" "));
	const target: ToolApprovalTarget = { command: "git" };
	if (subcommand === undefined) return allow("workspace.read", "git with no subcommand");
	if (GIT_CHANGES.has(subcommand)) {
		return confirm(
			"git.destructive",
			`the command changes working files or history: ${shown}${reasonSuffix}`,
			{ command: "git" },
			gitUndo(subcommand, rest, cwd),
		);
	}
	if (subcommand === "reset" && rest.some((arg) => arg === "--hard" || arg === "--merge" || arg === "--keep")) {
		return confirm("git.destructive", `the command discards changes: ${shown}${reasonSuffix}`, { command: "git" });
	}
	if (subcommand === "clean" && rest.some((arg) => arg === "--force" || /^-[a-zA-Z]*f/.test(arg))) {
		return confirm("git.destructive", `the command removes untracked files: ${shown}${reasonSuffix}`, {
			command: "git",
		});
	}
	if (
		subcommand === "push" &&
		rest.some(
			(arg) =>
				arg === "--force" ||
				arg === "-f" ||
				arg.startsWith("--force-with-lease") ||
				arg === "--mirror" ||
				arg === "--delete" ||
				arg === "-d",
		)
	) {
		return confirm("git.destructive", `the command overwrites or deletes remote history: ${shown}${reasonSuffix}`, {
			command: "git",
		});
	}
	if (subcommand === "push")
		return confirm("network", `the command pushes to a remote: ${shown}${reasonSuffix}`, target);
	if (
		subcommand === "fetch" ||
		subcommand === "pull" ||
		subcommand === "clone" ||
		subcommand === "ls-remote" ||
		subcommand === "remote"
	) {
		const host = remoteHost(rest);
		return confirm(
			"network",
			`the command reaches a git remote: ${shown}${reasonSuffix}`,
			host === undefined ? target : { host },
		);
	}
	if (subcommand === "branch" && rest.some((arg) => /^(-d|-D|--delete|--force|-f|-m|-M|--move)$/.test(arg))) {
		return confirm("git.destructive", `the command deletes or renames branches: ${shown}${reasonSuffix}`, {
			command: "git",
		});
	}
	if (subcommand === "tag" && rest.some((arg) => /^(-d|--delete|-f|--force)$/.test(arg))) {
		return confirm("git.destructive", `the command deletes or moves tags: ${shown}${reasonSuffix}`, {
			command: "git",
		});
	}
	if (subcommand === "update-ref" && rest.some((arg) => arg === "-d" || arg === "--delete")) {
		return confirm("git.destructive", `the command deletes a git reference: ${shown}${reasonSuffix}`, {
			command: "git",
		});
	}
	if (
		(subcommand === "branch" || subcommand === "tag" || subcommand === "stash") &&
		rest.length > 0 &&
		!rest.includes("list") &&
		!rest.includes("show") &&
		!rest.includes("--list")
	) {
		return confirm("git.destructive", `the command changes git state: ${shown}${reasonSuffix}`, { command: "git" });
	}
	if (
		subcommand === "config" &&
		rest.length > 0 &&
		!rest.some((arg) => arg === "--get" || arg === "--get-all" || arg === "--list" || arg === "-l")
	) {
		return confirm("git.destructive", `the command changes git configuration: ${shown}${reasonSuffix}`, {
			command: "git",
		});
	}
	return allow("workspace.read", `the command reads git state in the workspace${reasonSuffix}`);
}

/**
 * What a checkpoint can undo of a git command that only rewrites working files: `git restore
 * <paths>` and `git checkout -- <paths>`. Taking files from another commit can overwrite an
 * untracked file, so it needs the deletion check; other subcommands move refs, which no
 * checkpoint restores.
 */
function gitUndo(subcommand: string, rest: readonly string[], cwd: string): ToolUndoScope | undefined {
	if (subcommand === "checkout") {
		if (rest[0] !== "--") return undefined;
		const paths = literalWorkspacePaths(rest.slice(1), cwd);
		return paths === undefined ? undefined : { kind: "tracked", paths };
	}
	if (subcommand !== "restore") return undefined;
	const operands: string[] = [];
	let fromCommit = false;
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index] as string;
		if (arg === "-s" || arg === "--source") {
			fromCommit = true;
			index++;
		} else if (arg.startsWith("--source=") || (arg.startsWith("-s") && arg.length > 2)) fromCommit = true;
		else if (arg === "--") operands.push(...rest.slice(index + 1));
		else if (!arg.startsWith("-")) operands.push(arg);
		if (arg === "--") break;
	}
	const paths = literalWorkspacePaths(operands, cwd);
	if (paths === undefined) return undefined;
	return { kind: fromCommit ? "delete" : "tracked", paths };
}

/** A tool that is not one of Pi's file or shell tools: decide by its paths, then its capabilities. */
function decideUnknownTool(query: ToolCapabilityQuery, cwd: string): RuleDecision {
	if (query.toolName === "codemode") return allow("workspace.read", "codemode calls are decided one by one");
	const capabilities: readonly ToolCapability[] = query.capabilities;
	for (const path of query.paths) {
		const absolute = canonicalForPolicy(path, cwd);
		if (isCredentialPath(absolute))
			return confirm("credentials.read", `${absolute} holds credentials`, { path: absolute });
		if (outsideWorkspace(absolute, cwd))
			return confirm("outside.workspace", `${absolute} is outside the workspace`, { path: absolute });
	}
	if (capabilities.includes("network"))
		return confirm("network", `${query.toolName} reaches the network`, { command: query.toolName });
	if (capabilities.includes("execute")) {
		return confirm("shell.unknown-intent", `${query.toolName} runs code this policy cannot read`, {
			command: query.toolName,
		});
	}
	if (capabilities.includes("write")) {
		const path = namedPath(query.input ?? {});
		if (path === undefined) {
			return confirm("outside.workspace", `${query.toolName} writes without naming a path this policy can check`, {
				command: query.toolName,
			});
		}
		const absolute = canonicalForPolicy(path, cwd);
		if (isCredentialPath(absolute))
			return confirm("credentials.read", `${absolute} holds credentials`, { path: absolute });
		if (outsideWorkspace(absolute, cwd))
			return confirm("outside.workspace", `${absolute} is outside the workspace`, { path: absolute });
		return allow("workspace.write", `${query.toolName} writes in the workspace`, { path: absolute });
	}
	// Every declared read path was checked above: in the workspace and not a credential path.
	if (capabilities.includes("read")) return allow("workspace.read", `${query.toolName} only reads in the workspace`);
	if (query.source === "agent") {
		return confirm("unknown.agent-tool", `the agent ran ${query.toolName}, whose effects this policy does not know`);
	}
	if (query.source !== "model") {
		return confirm(
			"unknown.custom-tool",
			`${query.toolName} declares no capabilities, so this policy cannot decide its nested call`,
		);
	}
	return confirm("unknown.custom-tool", `${query.toolName} declares no capabilities, so this policy cannot decide it`);
}

/** The path a file tool names, by the argument it uses. */
function namedPath(input: Record<string, unknown>): string | undefined {
	const candidate = input.path ?? input.file_path ?? input.filePath;
	return typeof candidate === "string" ? candidate : undefined;
}

function isCredentialPath(path: string): boolean {
	const unix = path.replace(/\\/g, "/");
	return CREDENTIAL_FILES.some((pattern) => pattern.test(unix));
}

/** Resolve a path to a comparison key, following a symlink in its nearest existing ancestor. */
function canonicalForPolicy(path: string, cwd: string): string {
	const absolute = resolvePath(path, cwd);
	const missing: string[] = [];
	let current = absolute;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) return absolute;
		missing.push(basename(current));
		current = parent;
	}
	return join(canonicalizePath(current), ...missing.reverse());
}

/** Whether `child` is outside `parent` after canonicalizing both. */
function outsideWorkspace(child: string, parent: string): boolean {
	return !isPathWithin(parent, child);
}

/** A path-like argument: it has separators, a leading `~`, or an extension. Options such as `-rf` are not. */
function isPathLike(arg: string): boolean {
	if (arg.startsWith("-") || arg.startsWith("$")) return false;
	return (
		arg === "." ||
		arg === ".." ||
		arg.startsWith("~") ||
		arg.includes("/") ||
		arg.includes("\\") ||
		/\.[A-Za-z0-9]+$/.test(arg)
	);
}

/** A command's non-option arguments and each value carried by `--option=value` or `-ovalue`. */
function argumentValues(args: readonly string[]): string[] {
	const values: string[] = [];
	for (const arg of args) {
		if (!arg.startsWith("-")) {
			values.push(arg);
			continue;
		}
		const equals = arg.indexOf("=");
		const value = equals === -1 ? (arg.length > 2 ? arg.slice(2) : "") : arg.slice(equals + 1);
		if (value && !value.startsWith("-")) values.push(value);
	}
	return values;
}

/** Non-option path arguments plus a path carried by `--option=value` or `-ovalue`. */
function pathArguments(args: readonly string[]): string[] {
	const paths: string[] = [];
	for (const arg of args) {
		if (!arg.startsWith("-")) {
			if (isPathLike(arg)) paths.push(arg);
			continue;
		}
		const equals = arg.indexOf("=");
		const value = equals === -1 ? (arg.length > 2 ? arg.slice(2) : "") : arg.slice(equals + 1);
		if (!value.startsWith("-") && isPathLike(value)) paths.push(value);
	}
	return paths;
}

/** A command name without its directory, an extension such as `.exe`, or a version suffix. */
function commandName(word: string): string {
	const base = word.replace(/\\/g, "/").split("/").pop() ?? word;
	return base.replace(/\.(exe|bat|cmd|ps1|mjs|cjs|js|sh|py|rb|pl|php)$/i, "").toLowerCase();
}

function isAssignment(word: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function isInstall(name: string, args: readonly string[]): boolean {
	if (name === "npx" || name === "bunx") return true;
	if ((name === "pnpm" || name === "yarn") && args[0] === "dlx") return true;
	const verbs = new Set([
		"install",
		"i",
		"add",
		"ci",
		"update",
		"upgrade",
		"sync",
		"get",
		"fetch",
		"bootstrap",
		"outdated",
	]);
	if (name === "nix") return args.some((arg) => NIX_INSTALL.has(arg));
	if (name === "nix-env") return args.includes("-i") || args.includes("--install");
	return args.some((arg) => verbs.has(arg.toLowerCase())) || (name === "go" && args[0] === "get");
}

/** Flags that make npm, pnpm, and bun install for the whole machine. */
const GLOBAL_FLAGS = new Set(["-g", "--global", "--location=global"]);

/** An install into a location every shell uses (a global prefix, `~/.cargo/bin`, Homebrew), not the workspace. */
function isGlobalInstall(name: string, args: readonly string[]): boolean {
	const verb = args[0]?.toLowerCase() ?? "";
	switch (name) {
		case "npm":
		case "pnpm":
		case "bun":
			return isInstall(name, args) && args.some((arg) => GLOBAL_FLAGS.has(arg));
		case "yarn":
			return verb === "global";
		case "cargo":
		case "go":
			return verb === "install";
		case "pipx":
			return ["install", "upgrade", "upgrade-all", "inject", "reinstall", "reinstall-all"].includes(verb);
		case "uv":
			return verb === "tool" && ["install", "upgrade"].includes(args[1]?.toLowerCase() ?? "");
		case "pip":
		case "pip3":
			return verb === "install" && args.includes("--user");
		case "brew":
			return ["install", "upgrade", "reinstall", "tap"].includes(verb);
		default:
			return false;
	}
}

function isSafePackageCommand(name: string, args: readonly string[]): boolean {
	const verb = args[0]?.toLowerCase();
	if (name === "npm" || name === "pnpm" || name === "yarn" || name === "bun") {
		return verb === "test" || verb === "run" || verb === "start" || verb === "lint" || verb === "typecheck";
	}
	if (name === "cargo") return ["test", "check", "build", "clippy", "fmt", "metadata"].includes(verb ?? "");
	if (name === "go") return ["test", "build", "vet", "list", "env", "version", "mod"].includes(verb ?? "");
	if (name === "dotnet") return ["test", "build"].includes(verb ?? "");
	return false;
}

function isNetworkCommand(name: string, args: readonly string[]): boolean {
	if (args.some((arg) => /^[a-z+]+:\/\//i.test(arg))) return true;
	if (name === "npm" || name === "pnpm" || name === "yarn") {
		return args.some((arg) => ["publish", "view", "search", "login", "whoami"].includes(arg.toLowerCase()));
	}
	return false;
}

/** The host of the first URL or scp-style git remote in a command's arguments. */
function remoteHost(args: readonly string[]): string | undefined {
	for (const arg of args) {
		const url = /^(?:[a-z+]+:\/\/)(?:[^@/]+@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(arg);
		if (url?.[1] !== undefined) return url[1].replace(/^\[|\]$/g, "").toLowerCase();
		const scp = /^(?:[^@/]+@)?(\[[^\]]+\]|[^/:]+):[^/]/.exec(arg);
		if (scp?.[1] !== undefined && !arg.includes("/") && !arg.startsWith("."))
			return scp[1].replace(/^\[|\]$/g, "").toLowerCase();
	}
	return undefined;
}

/** A network decision's host, taken from the command's URL. Without one it is limited to the command. */
function networkTarget(args: readonly string[], command?: string): ToolApprovalTarget {
	const host = remoteHost(args);
	if (host !== undefined) return { host };
	return command === undefined ? {} : { command };
}

/** A sed script argument: its first non-option argument unless it uses `-e` or `-f`. */
function sedScript(args: readonly string[]): string | undefined {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string;
		if (arg === "-e" || arg === "--expression" || arg === "-f" || arg === "--file") return args[index + 1];
		if (arg.startsWith("-")) continue;
		return arg;
	}
	return undefined;
}

/** The strongest decision: deny, then confirm, then allow; at the same strength, the more specific rule. */
function strongest(decisions: readonly ToolPolicyDecision[]): RuleDecision | undefined {
	let result: RuleDecision | undefined;
	for (const decision of decisions) {
		if (result === undefined || decisionScore(decision) > decisionScore(result)) result = decision as RuleDecision;
	}
	return result;
}

function decisionScore(decision: ToolPolicyDecision): number {
	const rule = decision.rule as ToolPolicyRule | undefined;
	return STRENGTH[decision.decision] * 1000 + (rule === undefined ? 0 : (RULE_PRIORITY[rule] ?? 0));
}

/** A shell line rendered back from its parsed segments, with quotes kept, for deciding substitutions. */
function renderParsed(parsed: ParsedShell): string {
	return parsed.segments.map((segment) => (segment.kind === "word" ? segment.text : ` ${segment.text} `)).join(" ");
}

/** One line for a prompt, at most 160 characters. */
function summarize(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}
