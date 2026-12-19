import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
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
