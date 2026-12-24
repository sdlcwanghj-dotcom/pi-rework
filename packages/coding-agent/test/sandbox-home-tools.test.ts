import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { homeTools } from "../src/core/sandbox-home-tools.ts";

describe("home tools of a read-only call", () => {
	const roots: string[] = [];

	afterEach(() => {
		while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
	});

	function fakeHome(): string {
		const home = mkdtempSync(join(tmpdir(), "pi-home-tools-"));
		roots.push(home);
		return home;
	}

	it("mounts a PATH folder and the install folder its links lead to, with each link on the way", () => {
		const home = fakeHome();
		mkdirSync(join(home, ".local", "share", "nodejs", "v22", "bin"), { recursive: true });
		writeFileSync(join(home, ".local", "share", "nodejs", "v22", "bin", "node"), "");
		symlinkSync("v22", join(home, ".local", "share", "nodejs", "current"));
		mkdirSync(join(home, ".local", "share", "keyrings"), { recursive: true });
		mkdirSync(join(home, ".local", "bin"), { recursive: true });
		symlinkSync("../share/nodejs/current/bin/node", join(home, ".local", "bin", "node"));
		writeFileSync(join(home, ".local", "bin", "fd"), "");

		const tools = homeTools(home, `${join(home, ".local", "bin")}:/usr/bin`);

		expect([...tools.folders].sort()).toEqual([
			join(home, ".local", "bin"),
			join(home, ".local", "share", "nodejs", "v22"),
		]);
		expect(tools.links).toEqual([{ path: join(home, ".local", "share", "nodejs", "current"), target: "v22" }]);
	});

	it("mounts the folder above node_modules for an npm package's program", () => {
		const home = fakeHome();
		const pkg = join(home, ".local", "lib", "node_modules", "tool", "bin");
		mkdirSync(pkg, { recursive: true });
		writeFileSync(join(pkg, "tool.js"), "");
		mkdirSync(join(home, ".local", "bin"), { recursive: true });
		symlinkSync("../lib/node_modules/tool/bin/tool.js", join(home, ".local", "bin", "tool"));

		const tools = homeTools(home, join(home, ".local", "bin"));

		expect([...tools.folders].sort()).toEqual([join(home, ".local", "bin"), join(home, ".local", "lib")]);
	});

	it("adds existing toolchain homes and ignores PATH folders outside the home folder", () => {
		const home = fakeHome();
		mkdirSync(join(home, ".cargo", "bin"), { recursive: true });
		mkdirSync(join(home, ".rustup"), { recursive: true });

		const tools = homeTools(home, `${join(home, ".cargo", "bin")}:/usr/local/bin`);

		expect([...tools.folders].sort()).toEqual([join(home, ".cargo"), join(home, ".rustup")]);
		expect(tools.links).toEqual([]);
	});
});
