import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	appendProjectMemoryNote,
	appendProjectMemorySuggestion,
	type ProjectMemoryFileCache,
	parseProjectMemorySuggestions,
	readProjectMemory,
	renderProjectMemory,
} from "../../src/core/memory/project-memory.ts";

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-project-memory-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("project memory", () => {
	it("requires a source and date on every suggestion", () => {
		const content = [
			'{"text":"grep is faster here","source":"src/search.ts","date":"2026-02-01"}',
			'{"text":"missing source","date":"2026-02-01"}',
			'{"text":"bad date","source":"src/a.ts","date":"yesterday"}',
			"not json",
		].join("\n");
		const parsed = parseProjectMemorySuggestions(content, "/repo/.pi/memory-suggestions.jsonl");
		expect(parsed.suggestions).toEqual([
			{ text: "grep is faster here", source: "src/search.ts", date: "2026-02-01" },
		]);
		expect(parsed.diagnostics).toHaveLength(3);
	});

	it("renders suggestions with source, date, and a mandatory re-verify marker", () => {
		const text = renderProjectMemory({
			notes: "Build with npm run build.",
			suggestions: [{ text: "The cache key is stable", source: "src/cache.ts", date: "2026-03-04" }],
		});
		expect(text).toContain("Build with npm run build.");
		expect(text).toContain("[re-verify]");
		expect(text).toContain("source: src/cache.ts");
		expect(text).toContain("date: 2026-03-04");
	});

	it("loads nothing when the project is not trusted", () => {
		const cwd = tempDir();
		expect(readProjectMemory(cwd, false)).toEqual({ memory: { suggestions: [] }, diagnostics: [] });
	});

	it("loads editable notes and suggestions from a trusted project", () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi/memory.md"), "Use rg.\n");
		writeFileSync(
			join(cwd, ".pi/memory-suggestions.jsonl"),
			'{"text":"Tests need Node 26","source":"package.json","date":"2026-03-04"}\n',
		);
		const loaded = readProjectMemory(cwd, true);
		expect(loaded.memory.notes).toBe("Use rg.");
		expect(loaded.memory.suggestions).toHaveLength(1);
		expect(loaded.diagnostics).toEqual([]);
	});
});

describe("project memory budget", () => {
	it("leaves out the oldest suggestions first and says where the rest are", () => {
		const suggestions = ["old", "middle", "new"].map((name) => ({
			text: `${name} ${"x".repeat(300)}`,
			source: "src/a.ts",
			date: "2026-03-04",
		}));
		const text = renderProjectMemory({ suggestions }, 200);
		expect(text).not.toContain("old x");
		expect(text).toContain("new x");
		expect(text).toContain("older suggestion(s) not shown; see .pi/memory-suggestions.jsonl");
	});

	it("truncates notes that alone exceed the budget and points at the file", () => {
		const text = renderProjectMemory({ notes: "n".repeat(2000), suggestions: [] }, 100);
		expect(text.length).toBeLessThan(600);
		expect(text).toContain("read .pi/memory.md for the rest");
	});
});

describe("project memory file cache", () => {
	it("reuses file contents while the stat is unchanged", () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, ".pi"));
		const notesPath = join(cwd, ".pi/memory.md");
		writeFileSync(notesPath, "Use rg.\n");
		const cache: ProjectMemoryFileCache = new Map();
		readProjectMemory(cwd, true, cache);
		const entry = cache.get(notesPath);
		if (!entry) throw new Error("expected a cache entry");
		// Planted contents are returned only if the file is not read again.
		cache.set(notesPath, { ...entry, content: "planted" });
		expect(readProjectMemory(cwd, true, cache).memory.notes).toBe("planted");
		writeFileSync(notesPath, "Use fd as well.\n");
		expect(readProjectMemory(cwd, true, cache).memory.notes).toBe("Use fd as well.");
	});
});

describe("project memory writes", () => {
	it("appends notes as list items and suggestions as valid JSONL lines", () => {
		const cwd = tempDir();
		appendProjectMemoryNote(cwd, "Build with npm run build.");
		appendProjectMemoryNote(cwd, "  Tests need Node 26.  ");
		expect(readFileSync(join(cwd, ".pi/memory.md"), "utf8")).toBe(
			"- Build with npm run build.\n- Tests need Node 26.\n",
		);
		appendProjectMemorySuggestion(cwd, { text: "Cache key is stable", source: "src/cache.ts", date: "2026-03-04" });
		const loaded = readProjectMemory(cwd, true);
		expect(loaded.memory.suggestions).toEqual([
			{ text: "Cache key is stable", source: "src/cache.ts", date: "2026-03-04" },
		]);
		expect(loaded.diagnostics).toEqual([]);
	});
});
