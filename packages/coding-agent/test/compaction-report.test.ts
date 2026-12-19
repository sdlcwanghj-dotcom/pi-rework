import { describe, expect, it } from "vitest";
import { buildCompactionReport } from "../src/core/compaction/compaction-report.ts";
import type { CompactionEntry, SessionEntry } from "../src/core/session-manager.ts";

function compaction(
	id: string,
	summary: string,
	fields: Partial<Pick<CompactionEntry, "reason" | "elapsedMs" | "tokensBefore" | "fromHook" | "usage">> = {},
): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		summary,
		firstKeptEntryId: "keep",
		tokensBefore: 1000,
		...fields,
	};
}

describe("compaction report", () => {
	it("keeps branch-order history so two manual compactions can be compared", () => {
		const first = compaction("c1", "first summary", {
			reason: "manual",
			elapsedMs: 1200,
			tokensBefore: 4000,
			usage: {
				input: 100,
				output: 50,
				cacheRead: 10,
				cacheWrite: 5,
				totalTokens: 165,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
			},
		});
		const second = compaction("c2", "second summary", {
			reason: "manual",
			elapsedMs: 800,
			tokensBefore: 2500,
			fromHook: true,
		});
		const report = buildCompactionReport([first, second] as SessionEntry[]);
		expect(report.history.map((entry) => entry.entryId)).toEqual(["c1", "c2"]);
		expect(report.latest?.summary).toBe("second summary");
		expect(report.history[0]).toMatchObject({ tokensBefore: 4000, elapsedMs: 1200, usageTokens: 165, cost: 0.02 });
		expect(report.history[1]).toMatchObject({ tokensBefore: 2500, elapsedMs: 800, fromExtension: true });
	});

	it("has no latest entry before the first compaction", () => {
		expect(buildCompactionReport([]).latest).toBeUndefined();
	});
});
