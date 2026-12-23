import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { globalInstallPaths } from "../src/core/global-install-paths.ts";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A directory with one fake executable that prints `output` and records the folder it ran in. */
function fakeTool(name: string, output: string): { bin: string; root: string } {
	const root = mkdtempSync(join(tmpdir(), "pi-global-install-"));
	roots.push(root);
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, name), `#!/bin/sh\npwd > "${root}/cwd"\nprintf '%s\\n' '${output}'\n`);
	chmodSync(join(bin, name), 0o755);
	return { bin, root };
}

describe("globalInstallPaths", () => {
	it.skipIf(process.platform === "win32")("asks npm for its global prefix from the home directory", () => {
		const { bin, root } = fakeTool("npm", "/opt/node");
		const paths = globalInstallPaths("npm", { PATH: bin }, root);
		expect(paths).toEqual(["/opt/node/lib/node_modules", "/opt/node/bin"]);
		// Run from the home folder, so a project's .npmrc cannot move the prefix.
		expect(readFileSync(join(root, "cwd"), "utf-8").trim()).toBe(realpathSync(root));
	});

	it("derives cargo and bun folders from their environment or the home directory", () => {
		expect(globalInstallPaths("cargo", {}, "/home/dev")).toEqual(["/home/dev/.cargo"]);
		expect(globalInstallPaths("cargo", { CARGO_HOME: "/opt/cargo" }, "/home/dev")).toEqual(["/opt/cargo"]);
		expect(globalInstallPaths("bun", {}, "/home/dev")).toEqual([
			"/home/dev/.bun/install/global",
			"/home/dev/.bun/bin",
		]);
	});

	it("returns nothing for a manager it cannot ask or does not know", () => {
		expect(globalInstallPaths("npm", { PATH: "/nonexistent" }, "/home/dev")).toEqual([]);
		expect(globalInstallPaths("apt", {}, "/home/dev")).toEqual([]);
	});
});
