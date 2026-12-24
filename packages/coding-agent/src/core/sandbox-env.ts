/**
 * The environment a sandboxed shell command runs with: credential variables removed unless the call
 * was approved by a person, package caches pointed at Pi's writable cache directory, and proxy
 * variables pointed at Pi's allowlist proxy.
 */

import { existsSync, lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { isPathWithin } from "../utils/paths.ts";
import type { ToolExecutionPermit } from "./tool-sandbox.ts";

/** What one call's environment depends on besides the host environment. */
export interface SandboxEnvRequest {
	command: string;
	permit: ToolExecutionPermit | undefined;
	/** Pi's writable cache directory, or undefined when it could not be created. */
	cacheDir: string | undefined;
	/** The loopback port of the proxy inside the sandbox, or undefined when the call does not use it. */
	proxyPort: number | undefined;
	/** Credential variables the user chose to pass to every sandboxed command. */
	passEnv: readonly string[];
	homeDir: string;
}

/** Build the environment of one sandboxed call from the host environment. */
export function sandboxEnv(env: NodeJS.ProcessEnv, request: SandboxEnvRequest): NodeJS.ProcessEnv {
	const result =
		request.permit?.passCredentials === true ? { ...env } : withoutCredentials(env, new Set(request.passEnv));
	if (request.cacheDir !== undefined) redirectCaches(result, env, request);
	if (request.proxyPort !== undefined) pointAtProxy(result, request.proxyPort);
	// git status refreshes the index when it can; in a read-only call, or in a worktree whose index
	// lives in the read-only main repository, that write would only fail.
	if (request.permit?.readOnly === true || request.permit?.offline === true) result.GIT_OPTIONAL_LOCKS = "0";
	return result;
}

/**
 * Names whose value is a credential: Codex's default exclusion (names containing KEY, SECRET, or
 * TOKEN, in any case) plus passwords and credentials. Matching by name misses a secret under another
 * name, such as a password inside `DATABASE_URL`.
 */
const CREDENTIAL_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL/i;

/** Variables that grant access without holding a secret: the SSH agent signs with the user's keys. */
const CREDENTIAL_ACCESS = new Set(["SSH_AUTH_SOCK"]);

/** True when a variable of this name is kept out of sandboxed calls that no person approved. */
export function isSandboxCredentialName(name: string): boolean {
	return CREDENTIAL_ACCESS.has(name) || CREDENTIAL_NAME.test(name);
}

function withoutCredentials(env: NodeJS.ProcessEnv, passEnv: ReadonlySet<string>): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(env)) {
		if (passEnv.has(name) || !isSandboxCredentialName(name)) result[name] = value;
	}
	return result;
}

/** Package managers' cache locations under the writable cache directory; the host's own caches stay read-only. */
const CACHE_ENV: Readonly<Record<string, string>> = {
	XDG_CACHE_HOME: "xdg",
	npm_config_cache: "npm",
	YARN_CACHE_FOLDER: "yarn",
	BUN_INSTALL_CACHE_DIR: "bun",
	PIP_CACHE_DIR: "pip",
	UV_CACHE_DIR: "uv",
	GOCACHE: "go-build",
	GOMODCACHE: "go-mod",
};

/** A command that runs pnpm. pnpm reads its store only from `npm_config_store_dir`, which npm warns about. */
const PNPM_COMMAND = /(^|[^\w-])pnpm($|[^\w-])/;

function redirectCaches(result: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv, request: SandboxEnvRequest): void {
	const cacheDir = request.cacheDir as string;
	for (const [name, directory] of Object.entries(CACHE_ENV)) result[name] = join(cacheDir, directory);
	// Setting the store for every command would make every npm command print a warning.
	if (PNPM_COMMAND.test(request.command)) {
		result.npm_config_store_dir = join(cacheDir, "pnpm-store");
		// pnpm hard-links store files into node_modules; a sandboxed write to one would change the
		// store's copy and so every other project installed from it. Copies keep projects apart.
		result.npm_config_package_import_method = "clone-or-copy";
	}
	const cargoHome = env.CARGO_HOME ?? join(request.homeDir, ".cargo");
	// An approved `cargo install` writes the real cargo home, so its binaries land where the user runs them.
	const cargoHomeApproved = (request.permit?.outsideWorkspace ?? []).some((path) => isPathWithin(path, cargoHome));
	if (!cargoHomeApproved) result.CARGO_HOME = sandboxCargoHome(cacheDir, cargoHome);
}

/** Cargo's configuration files, linked into the sandbox cargo home so mirrors and registries still apply. */
const CARGO_CONFIG_FILES = ["config.toml", "config", "credentials.toml", "credentials"];

/**
 * A cargo home under the cache directory. Cargo keeps its download cache and its configuration in
 * one directory, so the sandbox gets its own and links the user's configuration files into it.
 * The credentials files are readable inside the sandbox either way; linking them adds no access.
 */
function sandboxCargoHome(cacheDir: string, cargoHome: string): string {
	const home = join(cacheDir, "cargo");
	if (existsSync(home)) return home;
	mkdirSync(home, { recursive: true });
	for (const name of CARGO_CONFIG_FILES) {
		const target = join(cargoHome, name);
		if (existsSync(target) && !linkExists(join(home, name))) symlinkSync(target, join(home, name));
	}
	return home;
}

function linkExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/** Proxy variables that HTTP clients read. Node's own fetch reads them only with NODE_USE_ENV_PROXY. */
const PROXY_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];

function pointAtProxy(result: NodeJS.ProcessEnv, port: number): void {
	for (const name of PROXY_ENV) result[name] = `http://127.0.0.1:${port}`;
	result.NODE_USE_ENV_PROXY = "1";
	// A host listed here would bypass the proxy and fail without a network; let every request use it.
	delete result.NO_PROXY;
	delete result.no_proxy;
}
