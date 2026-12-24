import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyToolFileEffects,
	emptyTaskMemory,
	type FingerprintCache,
	fingerprintSource,
	isPartialFingerprint,
	parseTaskMemorySnapshot,
	readTaskMemory,
	refreshTaskMemoryStaleness,
	renderTaskFacts,
	renderTaskState,
	TASK_MEMORY_TOOL_NAME,
	taskMemoryWrittenSinceCompaction,
	updateTaskMemory,
} from "../../src/core/memory/task-memory.ts";
import { loadEntriesFromFile, type SessionEntry } from "../../src/core/session-manager.ts";

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-memory-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("task memory", () => {
	it("adds facts unverified until a verification basis is given", () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "a.ts"), "export const a = 1;\n");
		const added = updateTaskMemory(
			emptyTaskMemory(),
			{ addFacts: [{ id: "f1", statement: "a.ts exports a", sources: ["a.ts"] }] },
			cwd,
			"2026-01-01T00:00:00.000Z",
		);
		expect(added.facts[0]).toMatchObject({ id: "f1", status: "unverified", sources: [{ path: "a.ts" }] });

		const verified = updateTaskMemory(
			added,
			{ updateFacts: [{ id: "f1", verifiedBy: "npm run check" }] },
			cwd,
			"2026-01-01T00:01:00.000Z",
		);
		expect(verified.facts[0]).toMatchObject({ status: "verified", verifiedBy: "npm run check" });
	});

	it("does not let an edit restore trust without verifying again", () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "a.ts"), "one\n");
		const verified = updateTaskMemory(
			emptyTaskMemory(),
			{ addFacts: [{ id: "f1", statement: "a is one", sources: ["a.ts"], verifiedBy: "read a.ts" }] },
			cwd,
		);
		const edited = updateTaskMemory(verified, { updateFacts: [{ id: "f1", statement: "a is two" }] }, cwd);
		expect(edited.facts[0].status).toBe("unverified");
		expect(edited.facts[0].verifiedBy).toBeUndefined();
		expect(() => updateTaskMemory(verified, { updateFacts: [{ id: "f1", status: "verified" }] }, cwd)).toThrow(
			"needs verifiedBy",
		);
	});

	it("keeps verification when an update does not change the subject", () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "a.ts"), "one\n");
		const verified = updateTaskMemory(
			emptyTaskMemory(),
			{ addFacts: [{ id: "f1", statement: "a is one", sources: ["a.ts"], verifiedBy: "read a.ts" }] },
			cwd,
		);
		const unchanged = updateTaskMemory(verified, { updateFacts: [{ id: "f1" }] }, cwd);
		expect(unchanged.facts[0]).toEqual(verified.facts[0]);
	});

	it("marks only verified facts stale when a tracked file is modified", () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "a.ts"), "one\n");
		const base = updateTaskMemory(
			emptyTaskMemory(),
			{
				addFacts: [
					{ id: "f1", statement: "verified", sources: ["a.ts"], verifiedBy: "read" },
					{ id: "f2", statement: "unverified", sources: ["a.ts"] },
				],
			},
			cwd,
		);
		const result = applyToolFileEffects(base, { read: [], modified: [join(cwd, "a.ts")] }, "bash", cwd);
		expect(result.changed).toBe(true);
		expect(result.snapshot.facts.find((fact) => fact.id === "f1")?.status).toBe("stale");
		expect(result.snapshot.facts.find((fact) => fact.id === "f2")?.status).toBe("unverified");
	});

	it("rechecks sources after unknown tool effects and marks stale only the facts whose sources changed", () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "a.ts"), "one\n");
		writeFileSync(join(cwd, "b.ts"), "one\n");
		const verified = updateTaskMemory(
			emptyTaskMemory(),
			{
				addFacts: [
					{ id: "f1", statement: "a is one", sources: ["a.ts"], verifiedBy: "read" },
					{ id: "f2", statement: "b is one", sources: ["b.ts"], verifiedBy: "read" },
				],
			},
			cwd,
		);
		const untouched = applyToolFileEffects(verified, { read: [], modified: [], unknown: "tool x" }, "x", cwd);
		expect(untouched.changed).toBe(false);

		writeFileSync(join(cwd, "a.ts"), "two\n");
		const unknown = applyToolFileEffects(verified, { read: [], modified: [], unknown: "tool x" }, "x", cwd);
		expect(unknown.snapshot.facts.map((fact) => fact.status)).toEqual(["stale", "verified"]);
		expect(unknown.snapshot.facts[0].staleReason).toContain("source changed");
	});

	it("keeps marking facts on a too-large directory stale for unknown effects, since a recheck cannot clear them", () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "big"));
		for (let index = 0; index <= 1000; index++) writeFileSync(join(cwd, "big", `f${index}.txt`), "");
		const verified = updateTaskMemory(
			emptyTaskMemory(),
			{ addFacts: [{ id: "f1", statement: "big is complete", sources: ["big"], verifiedBy: "ls" }] },
			cwd,
		);
		expect(isPartialFingerprint(verified.facts[0].sources[0])).toBe(true);
		const unknown = applyToolFileEffects(verified, { read: [], modified: [], unknown: "tool x" }, "x", cwd);
		expect(unknown.snapshot.facts[0].status).toBe("stale");
		expect(unknown.snapshot.facts[0].staleReason).toContain("too large to recheck");
	});

	it("marks verified facts stale when the source changes on disk", () => {
		const cwd = tempDir();
		const file = join(cwd, "a.ts");
		writeFileSync(file, "one\n");
		const verified = updateTaskMemory(
			emptyTaskMemory(),
			{ addFacts: [{ id: "f1", statement: "a is one", sources: ["a.ts"], verifiedBy: "read" }] },
			cwd,
		);

		writeFileSync(file, "two\n");
		const refreshed = refreshTaskMemoryStaleness(verified, cwd);
		expect(refreshed.changed).toBe(true);
		expect(refreshed.snapshot.facts[0].status).toBe("stale");
		expect(refreshed.snapshot.facts[0].staleReason).toContain("source changed");
	});

	it("reads the newest valid snapshot from the branch and renders stale facts for re-verification", () => {
		const snapshot = updateTaskMemory(
			emptyTaskMemory(),
			{
				task: { goal: "ship memory", constraints: ["do not change the interface"], blockers: ["none"] },
				addFacts: [{ id: "f1", statement: "api is stable", sources: ["src/api.ts"] }],
			},
			"/repo",
		);
		const branch = [
			{ type: "custom", id: "c1", parentId: null, timestamp: "", customType: "pi.memory.task", data: snapshot },
		] as SessionEntry[];
		expect(readTaskMemory(branch).task.constraints).toEqual(["do not change the interface"]);
		expect(renderTaskState(readTaskMemory(branch))).toContain("do not change the interface");
		expect(renderTaskFacts(readTaskMemory(branch))).toContain("UNVERIFIED");
	});

	it("drops malformed stored facts instead of crashing prompt assembly", () => {
		const parsed = parseTaskMemorySnapshot({
			version: 1,
			updatedAt: "2026-01-01T00:00:00.000Z",
			task: { constraints: ["keep"] },
			facts: [{ id: "f1", statement: "ok", status: "stale", sources: [{ path: "a.ts", kind: "weird" }] }, { id: 2 }],
		});
		expect(parsed?.facts).toHaveLength(1);
		expect(parsed?.facts[0]).toMatchObject({ id: "f1", status: "stale", sources: [{ path: "a.ts" }] });
		expect(
			parseTaskMemorySnapshot({
				version: 1,
				task: {},
				facts: [{ id: "f2", statement: "claims trust", status: "verified", sources: [] }],
			})?.facts[0].status,
		).toBe("unverified");
	});

	it("reads legacy entries without a version and ignores unknown custom kinds", () => {
		const entries = [
			{ type: "session", version: 3, id: "session-1", timestamp: "", cwd: "/repo" },
			{
				type: "custom",
				id: "unknown",
				parentId: null,
				timestamp: "",
				customType: "pi.git-checkpoint",
				data: { checkpoint: "0123456789abcdef0123456789abcdef01234567" },
			},
			{
				type: "custom",
				id: "legacy",
				parentId: "unknown",
				timestamp: "",
				customType: "pi.memory.task",
				data: { task: { constraints: ["legacy constraint"] }, facts: [] },
			},
		];
		const path = join(tempDir(), "session.jsonl");
		writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n"));
		const branch = loadEntriesFromFile(path) as SessionEntry[];
		expect(branch).toHaveLength(3);
		expect(readTaskMemory(branch).task.constraints).toEqual(["legacy constraint"]);
		expect(readTaskMemory([]).task.constraints).toEqual([]);
	});
});

describe("source fingerprint cache", () => {
	it("reuses a file's hash while its stat is unchanged and hashes again after a change", () => {
		const cwd = tempDir();
		const file = join(cwd, "a.ts");
		writeFileSync(file, "one\n");
		const cache: FingerprintCache = new Map();
		const first = fingerprintSource(cwd, "a.ts", cache);
		// A planted hash is returned only if the file is not read again.
		const entry = cache.get(file);
		if (!entry) throw new Error("expected a cache entry");
		cache.set(file, { ...entry, fingerprint: "planted" });
		expect(fingerprintSource(cwd, "a.ts", cache).fingerprint).toBe("planted");

		writeFileSync(file, "two\n");
		utimesSync(file, new Date(), new Date(Date.now() + 5000));
		const changed = fingerprintSource(cwd, "a.ts", cache);
		expect(changed.fingerprint).not.toBe("planted");
		expect(changed.fingerprint).not.toBe(first.fingerprint);
	});
});

describe("task facts budget", () => {
	it("leaves out stale facts first, then unverified ones, oldest first, and names what it left out", () => {
		const cwd = tempDir();
		const long = "x".repeat(200);
		const snapshot = updateTaskMemory(
			emptyTaskMemory(),
			{
				addFacts: [
					{ id: "v1", statement: `verified ${long}`, verifiedBy: "read" },
					{ id: "u1", statement: `unverified ${long}` },
					{ id: "u2", statement: `unverified ${long}` },
				],
			},
			cwd,
		);
		const withStale = {
			...snapshot,
			facts: [...snapshot.facts, { id: "s1", statement: `stale ${long}`, sources: [], status: "stale" as const }],
		};
		const full = renderTaskFacts(withStale);
		expect(full).not.toContain("not shown");

		// About two facts fit in 150 tokens.
		const budgeted = renderTaskFacts(withStale, 150);
		expect(budgeted).toContain("verified x");
		expect(budgeted).toContain("[unverified]");
		expect(budgeted).not.toContain("[stale]");
		expect(budgeted).toContain("2 more fact(s) not shown");
		expect(budgeted).toContain("u1, s1");
	});
});

describe("task memory writes since compaction", () => {
	const base = { id: "", parentId: null, timestamp: "" };
	const toolResult = (id: string, toolName: string, isError = false): SessionEntry =>
		({
			...base,
			id,
			type: "message",
			message: { role: "toolResult", toolCallId: id, toolName, content: [], isError, timestamp: 0 },
		}) as SessionEntry;
	const compaction = { ...base, id: "c", type: "compaction" } as SessionEntry;

	it("counts only successful task_memory results after the latest compaction", () => {
		expect(taskMemoryWrittenSinceCompaction([])).toBe(false);
		expect(taskMemoryWrittenSinceCompaction([toolResult("a", TASK_MEMORY_TOOL_NAME)])).toBe(true);
		expect(taskMemoryWrittenSinceCompaction([toolResult("a", TASK_MEMORY_TOOL_NAME, true)])).toBe(false);
		expect(taskMemoryWrittenSinceCompaction([toolResult("a", TASK_MEMORY_TOOL_NAME), compaction])).toBe(false);
		expect(
			taskMemoryWrittenSinceCompaction([
				compaction,
				toolResult("b", "read"),
				toolResult("a", TASK_MEMORY_TOOL_NAME),
			]),
		).toBe(true);
	});
});
