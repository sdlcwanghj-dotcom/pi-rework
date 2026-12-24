/**
 * Which files one tool call read or modified, and whether that is known. Built-in file tools name
 * their path, shell commands are parsed for the common write forms, and MCP or other extension
 * tools must declare their effects or are reported as unknown instead of being assumed harmless.
 */

import { resolve } from "node:path";
import { isPathWithin } from "../../utils/paths.ts";

/** File effects of one tool call. Paths are absolute. */
export interface ToolFileEffects {
	read: string[];
	modified: string[];
	/** Set when the call's effects could not be determined; the message names the tool and why. */
	unknown?: string;
}

/** What a tool declares its calls may read or modify, in its own definition. */
export interface ToolFileEffectsDeclaration {
	read?: readonly string[];
	modified?: readonly string[];
	/** The tool cannot determine its affected paths for this call. */
	unknown?: boolean;
}

export interface ToolFileEffectsContext {
	toolName: string;
	args: Record<string, unknown> | undefined;
	cwd: string;
	/** A declaration from the tool's definition, when it provides one. */
	declared?: ToolFileEffectsDeclaration;
	/** The tool author's read-only hint. Only rules out writes; never proves a specific path. */
	readOnlyHint?: boolean;
	/** Absolute path a `pre_tool_write` hook reported for this call. */
	writePath?: string;
	/** Absolute paths the git-backed shell snapshot observed this call change. */
	observed?: { modified: readonly string[] };
}

/** A declared tool with no file effects (sessions state, search, orchestration). */
const NO_FILE_EFFECT_TOOLS = new Set(["task_memory", "tool_search", "codemode", "questionnaire"]);

/** Shell commands that do not write files. */
const READ_ONLY_COMMANDS = new Set([
	"[",
	"[[",
	"basename",
	"cat",
	"cmp",
	"comm",
	"cut",
	"date",
	"df",
	"diff",
	"dirname",
	"du",
	"echo",
	"env",
	"false",
	"file",
	// `find` with -delete, -exec, or -fprint is rejected in commandEffects().
	"find",
	"grep",
	"egrep",
	"fgrep",
	"head",
	"hostname",
	"id",
	"jq",
	"less",
	"ls",
	"md5sum",
	"more",
	"nl",
	"od",
	"printf",
	"pwd",
	"readlink",
	"realpath",
	"rg",
	"sha1sum",
	"sha256sum",
	"sha512sum",
	"sort",
	"stat",
	"tail",
	"test",
	"tr",
	"tree",
	"true",
	"type",
	"uname",
	"uniq",
	"wc",
	"which",
	"whoami",
]);

interface Redirection {
	kind: "read" | "write";
	target: string;
}

interface ShellSegment {
	words: string[];
	redirections: Redirection[];
}

interface ShellParseResult {
	segments: ShellSegment[];
	/** Set when the command uses shell features whose effects cannot be followed statically. */
	unknownReason?: string;
}

/** Resolve a declared or argument path against the working directory. */
function resolvePath(cwd: string, path: string): string {
	return resolve(cwd, path);
}

function dedupePaths(paths: string[]): string[] {
	return [...new Set(paths)].sort();
}

function hasDynamicPath(path: string): boolean {
	return /[$`*?[\]~]/.test(path);
}

/** Parse a shell command into simple segments and redirections, flagging constructs we cannot track. */
function parseShell(command: string): ShellParseResult {
	const segments: ShellSegment[] = [];
	let words: string[] = [];
	let redirections: Redirection[] = [];
	let current = "";
	let started = false;
	let quote: "'" | '"' | undefined;
	const flushWord = (): void => {
		if (started) words.push(current);
		current = "";
		started = false;
	};
	const flushSegment = (): void => {
		flushWord();
		if (words.length > 0 || redirections.length > 0) segments.push({ words, redirections });
		words = [];
		redirections = [];
	};
	const readTarget = (start: number): { target: string; end: number } => {
		let index = start;
		while (index < command.length && /\s/.test(command[index])) index++;
		let target = "";
		let targetQuote: "'" | '"' | undefined;
		while (index < command.length) {
			const ch = command[index];
			if (targetQuote) {
				if (ch === targetQuote) targetQuote = undefined;
				else target += ch;
				index++;
				continue;
			}
			if (ch === "'" || ch === '"') {
				targetQuote = ch;
				index++;
				continue;
			}
			if (/[\s;|&<>]/.test(ch)) break;
			target += ch;
			index++;
		}
		return { target, end: index - 1 };
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const next = command[i + 1];
		if (quote) {
			if (ch === "\\" && quote === '"') {
				current += next ?? "";
				started = true;
				i++;
				continue;
			}
			if (ch === quote) {
				quote = undefined;
				continue;
			}
			if (quote === '"' && (ch === "`" || (ch === "$" && next === "("))) {
				return { segments, unknownReason: "shell command uses command substitution" };
			}
			current += ch;
			started = true;
			continue;
		}
		if (ch === "\\") {
			current += next ?? "";
			started = true;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			started = true;
			continue;
		}
		if (ch === "`" || (ch === "$" && next === "(")) {
			return { segments, unknownReason: "shell command uses command substitution" };
		}
		if ((ch === "$" || ch === "<") && next === "(") {
			return { segments, unknownReason: "shell command uses process substitution" };
		}
		if (ch === "#" && !started) {
			while (i < command.length && command[i] !== "\n") i++;
			flushSegment();
			continue;
		}
		// A file descriptor prefix for a redirection, for example `2>` in `cmd 2> err.log`.
		if (/\d/.test(ch) && !started) {
			let end = i;
			while (end < command.length && /\d/.test(command[end])) end++;
			if (command[end] === ">") {
				flushWord();
				i = end - 1;
				continue;
			}
		}
		if (ch === "&" && next === ">") {
			flushWord();
			const target = readTarget(i + 2);
			if (!target.target.startsWith("&")) redirections.push({ kind: "write", target: target.target });
			i = target.end;
			continue;
		}
		if (ch === ">") {
			flushWord();
			const skip = next === ">" || next === "|" ? 2 : 1;
			const target = readTarget(i + skip);
			if (target.target && !target.target.startsWith("&"))
				redirections.push({ kind: "write", target: target.target });
			i = target.end;
			continue;
		}
		if (ch === "<") {
			flushWord();
			if (next === "<") {
				// Heredocs and here-strings do not name a file to read.
				i += command[i + 2] === "<" ? 2 : 1;
				while (i + 1 < command.length && command[i + 1] !== "\n") i++;
				continue;
			}
			const target = readTarget(i + 1);
			if (target.target && !target.target.startsWith("&"))
				redirections.push({ kind: "read", target: target.target });
			i = target.end;
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "&" || ch === "|") {
			flushSegment();
			if ((ch === "&" || ch === "|") && next === ch) i++;
			continue;
		}
		if (/\s/.test(ch)) {
			flushWord();
			continue;
		}
		current += ch;
		started = true;
	}
	flushSegment();
	return { segments };
}

interface CommandName {
	name: string;
	args: string[];
}

/** Drop environment assignments and wrappers (`sudo`, `env`, `command`, `time`) from one segment. */
function commandOf(words: string[]): CommandName | undefined {
	let index = 0;
	while (index < words.length) {
		const word = words[index];
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
			index++;
			continue;
		}
		if (word === "sudo" || word === "env" || word === "command" || word === "time" || word === "nohup") {
			index++;
			while (
				index < words.length &&
				(words[index].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]))
			) {
				index++;
			}
			continue;
		}
		break;
	}
	if (index >= words.length) return undefined;
	const name = words[index].split("/").pop() ?? words[index];
	return { name, args: words.slice(index + 1) };
}

function pathArguments(args: string[]): string[] {
	const paths: string[] = [];
	let afterDoubleDash = false;
	for (const arg of args) {
		if (!afterDoubleDash && arg === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && arg.startsWith("-")) continue;
		paths.push(arg);
	}
	return paths;
}

function gitEffects(
	args: string[],
	addRead: (p: string) => void,
	addModified: (p: string) => void,
): string | undefined {
	const subcommand = args.find((arg) => !arg.startsWith("-"));
	if (!subcommand) return undefined;
	const rest = args.slice(args.indexOf(subcommand) + 1);
	const positionals = pathArguments(rest);
	const readOnly = new Set([
		"status",
		"diff",
		"log",
		"show",
		"rev-parse",
		"ls-files",
		"ls-tree",
		"blame",
		"grep",
		"describe",
		"shortlog",
		"reflog",
		"name-rev",
		"merge-base",
		"cat-file",
		"check-ignore",
	]);
	if (readOnly.has(subcommand)) {
		for (const path of positionals) if (path !== ".") addRead(path);
		return undefined;
	}
	if (subcommand === "branch" || subcommand === "tag" || subcommand === "remote" || subcommand === "stash") {
		const writes = rest.some((arg) =>
			["-d", "-D", "-m", "-M", "--delete", "--move", "add", "remove", "set-url", "pop", "drop", "clear"].includes(
				arg,
			),
		);
		if (!writes) return undefined;
		return `git ${subcommand} may change files`;
	}
	if (subcommand === "restore" || subcommand === "add" || subcommand === "rm" || subcommand === "mv") {
		if (positionals.length === 0) return `git ${subcommand} with no path names`;
		for (const path of positionals) {
			if (path === "." || path === ":/" || hasDynamicPath(path))
				return `git ${subcommand} path "${path}" is not a concrete file`;
			addModified(path);
		}
		return undefined;
	}
	if (subcommand === "checkout") {
		// Without `--`, a positional may be a branch that rewrites many files.
		const separator = rest.indexOf("--");
		const paths = separator >= 0 ? pathArguments(rest.slice(separator + 1)) : [];
		if (paths.length === 0) return "git checkout may switch branches and change working tree files";
		for (const path of paths) {
			if (path === "." || path === ":/" || hasDynamicPath(path))
				return `git checkout path "${path}" is not a concrete file`;
			addModified(path);
		}
		return undefined;
	}
	if (subcommand === "reset") {
		const separator = rest.indexOf("--");
		const paths = separator >= 0 ? pathArguments(rest.slice(separator + 1)) : [];
		if (paths.length > 0) {
			for (const path of paths) addModified(path);
			return undefined;
		}
		if (rest.includes("--hard") || rest.includes("--merge") || rest.includes("--keep"))
			return "git reset may change working tree files";
		return undefined;
	}
	if (subcommand === "commit") return "git commit may run hooks that change files";
	if (["apply", "am", "merge", "rebase", "pull", "cherry-pick", "revert", "switch", "clean"].includes(subcommand)) {
		return `git ${subcommand} may change files`;
	}
	return `git ${subcommand} effects are not known`;
}

function sedModifiedFiles(args: string[]): string[] {
	const inPlace = args.some(
		(arg) => arg === "-i" || arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place="),
	);
	if (!inPlace) return [];
	const hasExpressionFlag = args.some(
		(arg) => arg === "-e" || arg === "-f" || arg.startsWith("--expression") || arg.startsWith("--file"),
	);
	const positionals = pathArguments(args);
	// Without -e/-f, the first positional is the sed script, not a file.
	return hasExpressionFlag ? positionals : positionals.slice(1);
}

function commandEffects(
	name: string,
	args: string[],
	addRead: (p: string) => void,
	addModified: (p: string) => void,
): string | undefined {
	if (name === "cd") {
		return undefined;
	}
	if (READ_ONLY_COMMANDS.has(name)) {
		if (
			name === "find" &&
			args.some((arg) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf"].includes(arg))
		) {
			return "find may delete or write files";
		}
		for (const path of pathArguments(args)) {
			if (!hasDynamicPath(path)) addRead(path);
		}
		return undefined;
	}
	switch (name) {
		case "rm":
		case "rmdir":
		case "unlink":
		case "touch":
		case "mkdir":
		case "truncate":
		case "chmod":
		case "chown":
		case "chgrp": {
			const paths = pathArguments(args);
			if (paths.length === 0) return `"${name}" has no concrete path argument`;
			for (const path of paths) {
				if (hasDynamicPath(path)) return `"${name}" argument "${path}" is not a concrete path`;
				addModified(path);
			}
			return undefined;
		}
		case "mv":
		case "cp":
		case "ln": {
			const targetDirectoryIndex = args.findIndex((arg) => arg === "-t" || arg === "--target-directory");
			const positionals = pathArguments(args);
			if (targetDirectoryIndex >= 0) {
				const target = args[targetDirectoryIndex + 1];
				if (!target) return `"${name}" has no target directory`;
				if (hasDynamicPath(target)) return `"${name}" target "${target}" is not a concrete path`;
				addModified(target);
				for (const path of positionals) if (path !== target) addRead(path);
				return undefined;
			}
			if (positionals.length < 2) return `"${name}" needs a source and destination`;
			const destination = positionals[positionals.length - 1];
			if (hasDynamicPath(destination)) return `"${name}" destination "${destination}" is not a concrete path`;
			if (name === "ln") {
				addModified(destination);
				return undefined;
			}
			for (const source of positionals.slice(0, -1)) {
				if (!hasDynamicPath(source)) addRead(source);
			}
			addModified(destination);
			return undefined;
		}
		case "tee": {
			const paths = pathArguments(args);
			if (paths.length === 0) return undefined;
			for (const path of paths) {
				if (hasDynamicPath(path)) return `"tee" argument "${path}" is not a concrete path`;
				addModified(path);
			}
			return undefined;
		}
		case "sed":
		case "perl":
		case "ruby": {
			const files = sedModifiedFiles(args);
			for (const file of files) {
				if (hasDynamicPath(file)) return `"${name}" argument "${file}" is not a concrete path`;
				addModified(file);
			}
			return undefined;
		}
		case "patch": {
			const paths = pathArguments(args).filter((arg) => arg !== "-");
			if (paths.length === 0) return "patch with no target file may patch files named in its input";
			for (const path of paths) addModified(path);
			return undefined;
		}
		case "dd": {
			for (const arg of args) {
				if (arg.startsWith("if=")) addRead(arg.slice(3));
				else if (arg.startsWith("of=")) {
					const target = arg.slice(3);
					if (hasDynamicPath(target)) return `dd output "${target}" is not a concrete path`;
					addModified(target);
				}
			}
			return undefined;
		}
		case "curl":
		case "wget": {
			let wroteOutput = false;
			for (let i = 0; i < args.length; i++) {
				if (args[i] === "-o" || args[i] === "--output" || args[i] === "-O" || args[i] === "--output-document") {
					const next = args[i + 1];
					if (!next || next === "-") continue;
					if (hasDynamicPath(next)) return `"${name}" output "${next}" is not a concrete path`;
					addModified(next);
					wroteOutput = true;
					i++;
				}
			}
			if (name === "curl") return undefined;
			return wroteOutput ? undefined : "wget without -O chooses its output file from the URL";
		}
		case "git":
			return gitEffects(args, addRead, addModified);
		case "source":
		case ".":
		case "eval":
		case "xargs":
			return `"${name}" runs commands that cannot be traced statically`;
		default:
			return `shell command "${name}" may modify files; affected paths are unknown`;
	}
}

/**
 * Compute the file effects of one tool call from its name and arguments. Shell writes are parsed
 * for common commands; an unrecognised command, dynamic path, or undeclared extension tool marks
 * the effects unknown instead of claiming nothing changed.
 */
export function resolveToolFileEffects(context: ToolFileEffectsContext): ToolFileEffects {
	const { toolName, args, cwd } = context;
	const declared = context.declared;
	const read: string[] = [];
	const modified: string[] = [];
	const addRead = (path: string): void => {
		read.push(resolvePath(cwd, path));
	};
	const addModified = (path: string): void => {
		modified.push(resolvePath(cwd, path));
	};

	if (context.writePath) modified.push(resolvePath(cwd, context.writePath));
	if (declared) {
		for (const path of declared.read ?? []) addRead(path);
		for (const path of declared.modified ?? []) addModified(path);
		if (declared.unknown) {
			return {
				read: dedupePaths(read),
				modified: dedupePaths(modified),
				unknown: `tool "${toolName}" declared that its file effects are unknown`,
			};
		}
		// A declaration is authoritative, including an explicit empty one for a tool with no file effects.
		return { read: dedupePaths(read), modified: dedupePaths(modified) };
	}

	if (NO_FILE_EFFECT_TOOLS.has(toolName)) return { read: dedupePaths(read), modified: dedupePaths(modified) };

	switch (toolName) {
		case "read":
		case "grep":
		case "find":
		case "ls": {
			const path = typeof args?.path === "string" ? args.path : undefined;
			if (path) addRead(path);
			return { read: dedupePaths(read), modified: dedupePaths(modified) };
		}
		case "write":
		case "edit": {
			const path = typeof args?.path === "string" ? args.path : undefined;
			if (path) addModified(path);
			return { read: dedupePaths(read), modified: dedupePaths(modified) };
		}
		case "bash":
		case "powershell": {
			const command =
				typeof args?.command === "string" ? args.command : typeof args?.script === "string" ? args.script : "";
			if (!command.trim()) return { read: dedupePaths(read), modified: dedupePaths(modified) };
			const parsed = parseShell(command);
			if (parsed.unknownReason) {
				// The git-backed shell snapshot knows the files the command actually changed.
				if (context.observed?.modified !== undefined) return { read: [], modified: [...context.observed.modified] };
				return {
					read: dedupePaths(read),
					modified: dedupePaths(modified),
					unknown: `${toolName}: ${parsed.unknownReason}`,
				};
			}
			let currentCwd = cwd;
			for (const segment of parsed.segments) {
				const redirectProblem = parseRedirectionsInSegment(segment, currentCwd, addRead, addModified);
				if (redirectProblem) {
					return {
						read: dedupePaths(read),
						modified: dedupePaths(modified),
						unknown: `${toolName}: ${redirectProblem}`,
					};
				}
				const command = commandOf(segment.words);
				if (!command) continue;
				if (command.name === "cd") {
					const target = command.args.find((arg) => !arg.startsWith("-"));
					if (target && !hasDynamicPath(target)) currentCwd = resolvePath(currentCwd, target);
					else if (target) {
						return {
							read: dedupePaths(read),
							modified: dedupePaths(modified),
							unknown: `${toolName}: cd target cannot be resolved statically`,
						};
					}
					continue;
				}
				const problem = commandEffects(
					command.name,
					command.args,
					(path) => addRead(resolvePath(currentCwd, path)),
					(path) => addModified(resolvePath(currentCwd, path)),
				);
				if (problem) {
					if (context.observed?.modified !== undefined)
						return { read: [], modified: [...context.observed.modified] };
					return { read: dedupePaths(read), modified: dedupePaths(modified), unknown: `${toolName}: ${problem}` };
				}
			}
			return { read: dedupePaths(read), modified: dedupePaths(modified) };
		}
		default: {
			if (context.readOnlyHint) return { read: dedupePaths(read), modified: dedupePaths(modified) };
			return {
				read: dedupePaths(read),
				modified: dedupePaths(modified),
				unknown: `tool "${toolName}" did not declare its file effects; it may modify files`,
			};
		}
	}
}

function parseRedirectionsInSegment(
	segment: ShellSegment,
	cwd: string,
	addRead: (path: string) => void,
	addModified: (path: string) => void,
): string | undefined {
	for (const redirection of segment.redirections) {
		if (!redirection.target || redirection.target === "-") continue;
		if (hasDynamicPath(redirection.target))
			return `redirection target "${redirection.target}" is not a concrete path`;
		const absolute = resolvePath(cwd, redirection.target);
		if (redirection.kind === "read") addRead(absolute);
		else addModified(absolute);
	}
	return undefined;
}

/** Merge effects from several nested calls; an unknown effect stays unknown. */
export function mergeToolFileEffects(effects: ToolFileEffects[]): ToolFileEffects {
	const read: string[] = [];
	const modified: string[] = [];
	const unknown: string[] = [];
	for (const effect of effects) {
		read.push(...effect.read);
		modified.push(...effect.modified);
		if (effect.unknown) unknown.push(effect.unknown);
	}
	return {
		read: dedupePaths(read),
		modified: dedupePaths(modified),
		...(unknown.length > 0 ? { unknown: [...new Set(unknown)].join("; ") } : {}),
	};
}

/** Whether a modified path touches a source path, treating directory sources as whole trees. */
export function affectsSource(
	sourcePath: string,
	sourceKind: "file" | "directory" | undefined,
	modifiedPath: string,
): boolean {
	if (sourceKind === "directory") return isPathWithin(sourcePath, modifiedPath);
	return sourcePath === modifiedPath;
}
