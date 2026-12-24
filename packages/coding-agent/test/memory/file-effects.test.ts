import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { affectsSource, mergeToolFileEffects, resolveToolFileEffects } from "../../src/core/memory/file-effects.ts";

const cwd = "/repo";

describe("tool file effects", () => {
	it("records write and edit paths", () => {
		expect(resolveToolFileEffects({ toolName: "write", args: { path: "src/a.ts" }, cwd })).toEqual({
			read: [],
			modified: [join(cwd, "src/a.ts")],
		});
		expect(resolveToolFileEffects({ toolName: "edit", args: { path: "src/b.ts" }, cwd }).modified).toEqual([
			join(cwd, "src/b.ts"),
		]);
	});

	it("parses bash redirections, removals, and cd", () => {
		const effects = resolveToolFileEffects({
			toolName: "bash",
			args: { command: "echo hi > out.txt && rm old.txt && cd src && touch new.ts" },
			cwd,
		});
		expect(effects.unknown).toBeUndefined();
		expect(effects.modified).toEqual([join(cwd, "out.txt"), join(cwd, "old.txt"), join(cwd, "src/new.ts")].sort());
	});

	it("recognises common git writes and marks branch-wide operations unknown", () => {
		expect(resolveToolFileEffects({ toolName: "bash", args: { command: "git add src/a.ts" }, cwd }).modified).toEqual(
			[join(cwd, "src/a.ts")],
		);
		expect(
			resolveToolFileEffects({ toolName: "bash", args: { command: "git checkout main" }, cwd }).unknown,
		).toContain("may switch branches");
	});

	it("treats find as a read and find with -delete or -exec as unknown", () => {
		expect(resolveToolFileEffects({ toolName: "bash", args: { command: "find src -name x.ts" }, cwd })).toEqual({
			read: [join(cwd, "src"), join(cwd, "x.ts")],
			modified: [],
		});
		expect(
			resolveToolFileEffects({ toolName: "bash", args: { command: "find src -name x.ts -delete" }, cwd }).unknown,
		).toContain("find may delete or write files");
	});

	it("marks unrecognised shell commands unknown instead of claiming no writes", () => {
		expect(resolveToolFileEffects({ toolName: "bash", args: { command: "python build.py" }, cwd }).unknown).toContain(
			'shell command "python" may modify files',
		);
	});

	it("uses an MCP tool's declaration, and treats undeclared non-read-only MCP tools as unknown", () => {
		expect(
			resolveToolFileEffects({
				toolName: "mcp__db__write",
				args: {},
				cwd,
				declared: { modified: ["data/db.sqlite"] },
			}).modified,
		).toEqual([join(cwd, "data/db.sqlite")]);
		expect(resolveToolFileEffects({ toolName: "mcp__db__write", args: {}, cwd }).unknown).toContain(
			"did not declare its file effects",
		);
		expect(
			resolveToolFileEffects({ toolName: "mcp__db__read", args: {}, cwd, readOnlyHint: true }).unknown,
		).toBeUndefined();
		expect(resolveToolFileEffects({ toolName: "stateful_tool", args: {}, cwd, declared: {} })).toEqual({
			read: [],
			modified: [],
		});
	});

	it("merges nested effects and keeps unknown results", () => {
		const merged = mergeToolFileEffects([
			{ read: ["/repo/a"], modified: [] },
			{ read: [], modified: ["/repo/b"], unknown: "tool x did not declare" },
		]);
		expect(merged.read).toEqual(["/repo/a"]);
		expect(merged.modified).toEqual(["/repo/b"]);
		expect(merged.unknown).toContain("tool x");
	});

	it("treats a directory source as the tree it contains", () => {
		expect(affectsSource("/repo/src", "directory", "/repo/src/a/b.ts")).toBe(true);
		expect(affectsSource("/repo/src", "file", "/repo/src/a/b.ts")).toBe(false);
	});
});
