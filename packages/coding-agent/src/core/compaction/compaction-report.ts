/**
 * Read-only view of the compactions on the current branch: what the latest summary says, why it ran,
 * and what each compaction cost, so summary quality and compaction overhead are inspectable.
 */

import type { CompactionEntry, SessionEntry } from "../session-manager.ts";

export interface CompactionReportEntry {
	entryId: string;
	timestamp: string;
	/** "manual" (/compact), "threshold", or "overflow"; undefined for summaries written elsewhere. */
	reason?: "manual" | "threshold" | "overflow";
	fromExtension: boolean;
	tokensBefore: number;
	/** Undefined when the summary did not record its provider usage. */
	usageTokens?: number;
	cost?: number;
	elapsedMs?: number;
	summary: string;
}

export interface CompactionReport {
	/** Compactions in branch order, oldest first. */
	history: CompactionReportEntry[];
	/** The compaction that currently replaces older messages. */
	latest?: CompactionReportEntry;
}

/** Collect compaction entries from a branch path (root first). */
export function buildCompactionReport(branch: SessionEntry[]): CompactionReport {
	const history: CompactionReportEntry[] = [];
	for (const entry of branch) {
		if (entry.type !== "compaction") continue;
		history.push(toReportEntry(entry));
	}
	return { history, latest: history.at(-1) };
}

function toReportEntry(entry: CompactionEntry): CompactionReportEntry {
	return {
		entryId: entry.id,
		timestamp: entry.timestamp,
		reason: entry.reason,
		fromExtension: entry.fromHook === true,
		tokensBefore: entry.tokensBefore,
		usageTokens: entry.usage
			? entry.usage.input + entry.usage.output + entry.usage.cacheRead + entry.usage.cacheWrite
			: undefined,
		cost: entry.usage?.cost.total,
		elapsedMs: entry.elapsedMs,
		summary: entry.summary,
	};
}
