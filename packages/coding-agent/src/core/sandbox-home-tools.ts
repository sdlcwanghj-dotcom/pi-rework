/**
 * What a read-only sandboxed call still needs from a hidden home folder to run the user's tools:
 * the `PATH` folders under home, the folders their programs are installed in, the symlinks that
 * lead there, and the usual toolchain homes.
 */

import { lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, normalize, sep } from "node:path";

/** Folders to mount read-only and symlinks to recreate inside an otherwise empty home folder. */
export interface HomeTools {
	folders: readonly string[];
	links: readonly { path: string; target: string }[];
}

/**
 * Find the tools under `homeDir` that the `PATH` names. A `PATH` folder such as `~/.local/bin`
 * often holds links into `~/.local/share` or `~/.local/lib`; each link on the way is recreated and
 * the folder the program is installed in is mounted, not the whole of `~/.local`. Credential files
 * inside these folders stay hidden, because the sandbox mounts those last.
 */
export function homeTools(homeDir: string, path: string | undefined): HomeTools {
	const home = normalize(homeDir);
	const folders = new Set<string>();
	const links = new Map<string, string>();
	const underHome = (candidate: string) => candidate.startsWith(`${home}${sep}`);
	for (const name of HOME_TOOLCHAINS) {
		const folder = join(home, name);
		if (isDirectory(folder)) folders.add(folder);
	}
	for (const entry of (path ?? "").split(delimiter)) {
		if (!isAbsolute(entry) || !underHome(normalize(entry))) continue;
		const resolved = resolveLinks(normalize(entry));
		if (resolved === undefined || !underHome(resolved.real) || !isDirectory(resolved.real)) continue;
		for (const link of resolved.links) if (underHome(link.path)) links.set(link.path, link.target);
		folders.add(resolved.real);
		for (const program of listFolder(resolved.real)) {
			const target = resolveLinks(join(resolved.real, program));
			if (target === undefined || target.links.length === 0) continue;
			for (const link of target.links.slice(1)) if (underHome(link.path)) links.set(link.path, link.target);
			const root = installRoot(target.real);
			if (underHome(root) && root !== home) folders.add(root);
		}
	}
	// A folder inside another mounted folder is already visible; a link inside one already exists.
	const kept = [...folders].filter((folder) => ![...folders].some((other) => isInside(folder, other)));
	const inKept = (candidate: string) => kept.some((folder) => candidate === folder || isInside(candidate, folder));
	return {
		folders: kept,
		links: [...links]
			.filter(([linkPath]) => !inKept(linkPath))
			.map(([linkPath, target]) => ({ path: linkPath, target })),
	};
}

/** Toolchain homes under the home folder that hold compilers, runtimes, and offline module caches. */
const HOME_TOOLCHAINS = [".rustup", ".cargo", "go", ".nvm", ".bun", ".deno", ".volta", ".pyenv"];

/** Most programs listed from one `PATH` folder; a larger folder is a cost, not a toolchain. */
const MAX_PROGRAMS = 500;

/** Most symlinks followed for one path, as the kernel's limit. */
const MAX_LINKS = 40;

/**
 * Resolve `path` one component at a time, keeping every symlink met on the way with its own text,
 * so it can be recreated as written. Undefined when a component is missing or links loop.
 */
function resolveLinks(path: string): { real: string; links: { path: string; target: string }[] } | undefined {
	const links: { path: string; target: string }[] = [];
	let pending = path.split(sep).filter(Boolean);
	let current: string = sep;
	while (pending.length > 0) {
		const next = join(current, pending.shift() as string);
		let isLink: boolean;
		try {
			isLink = lstatSync(next).isSymbolicLink();
		} catch {
			return undefined;
		}
		if (!isLink) {
			current = next;
			continue;
		}
		if (links.length >= MAX_LINKS) return undefined;
		const target = readlinkSync(next);
		links.push({ path: next, target });
		const absolute = isAbsolute(target) ? normalize(target) : join(current, target);
		pending = [...absolute.split(sep).filter(Boolean), ...pending];
		current = sep;
	}
	return { real: current, links };
}

/**
 * The folder a program is installed in: the folder above `node_modules` for an npm package (its
 * dependencies sit beside it), the folder above `bin` for a runtime such as Node, else its own folder.
 */
function installRoot(program: string): string {
	const modules = program.indexOf(`${sep}node_modules${sep}`);
	if (modules > 0) return program.slice(0, modules);
	const folder = dirname(program);
	return folder.endsWith(`${sep}bin`) ? dirname(folder) : folder;
}

function listFolder(folder: string): string[] {
	try {
		return readdirSync(folder).slice(0, MAX_PROGRAMS);
	} catch {
		return [];
	}
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function isInside(path: string, folder: string): boolean {
	return path.startsWith(`${folder}${sep}`);
}
