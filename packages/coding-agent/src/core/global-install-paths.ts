/**
 * Where a package manager's global install writes, so an approved `npm i -g` or `cargo install`
 * can be made writable inside the shell sandbox for that one call.
 */

import { dirname, join } from "node:path";
import { spawnProcessSync } from "../utils/child-process.ts";

/**
 * The directories a global install by `manager` writes. Some managers are asked (`npm prefix -g`),
 * run from the home directory so a project's own configuration cannot redirect them. Returns no
 * paths when the manager is unknown or cannot answer; the install then fails inside the sandbox.
 */
export function globalInstallPaths(manager: string, env: NodeJS.ProcessEnv, homeDir: string): string[] {
	const ask = (command: string, args: string[]) => askTool(command, args, env, homeDir);
	switch (manager) {
		case "npm": {
			const prefix = ask("npm", ["prefix", "-g"]);
			return prefix === undefined ? [] : [join(prefix, "lib", "node_modules"), join(prefix, "bin")];
		}
		case "pnpm": {
			const root = ask("pnpm", ["root", "-g"]);
			return present([root === undefined ? undefined : dirname(root), ask("pnpm", ["bin", "-g"])]);
		}
		case "yarn":
			return present([ask("yarn", ["global", "dir"]), ask("yarn", ["global", "bin"])]);
		case "bun": {
			const base = env.BUN_INSTALL ?? join(homeDir, ".bun");
			return [join(base, "install", "global"), join(base, "bin")];
		}
		case "cargo":
			return [env.CARGO_HOME ?? join(homeDir, ".cargo")];
		case "go": {
			const [gobin, gopath] = (ask("go", ["env", "GOBIN", "GOPATH"]) ?? "").split("\n");
			if (gobin) return [gobin];
			const first = gopath?.split(":")[0];
			return [join(first || join(homeDir, "go"), "bin")];
		}
		case "pipx":
			return present([
				ask("pipx", ["environment", "--value", "PIPX_HOME"]),
				ask("pipx", ["environment", "--value", "PIPX_BIN_DIR"]),
			]);
		case "uv":
			return present([ask("uv", ["tool", "dir"]), ask("uv", ["tool", "dir", "--bin"])]);
		case "pip":
		case "pip3":
			return present([ask("python3", ["-m", "site", "--user-base"])]);
		case "brew": {
			const caches =
				process.platform === "darwin"
					? [join(homeDir, "Library", "Caches", "Homebrew"), join(homeDir, "Library", "Logs", "Homebrew")]
					: [join(homeDir, ".cache", "Homebrew")];
			const prefix = ask("brew", ["--prefix"]);
			return prefix === undefined ? [] : [prefix, ...caches];
		}
		default:
			return [];
	}
}

/** Run a tool for its answer: trimmed stdout on success, undefined on any failure or after five seconds. */
function askTool(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): string | undefined {
	const result = spawnProcessSync(command, args, {
		cwd,
		env,
		encoding: "utf-8",
		timeout: 5000,
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (result.error || result.status !== 0) return undefined;
	const answer = result.stdout.trim();
	return answer === "" ? undefined : answer;
}

function present(paths: readonly (string | undefined)[]): string[] {
	return paths.filter((path): path is string => path !== undefined);
}
