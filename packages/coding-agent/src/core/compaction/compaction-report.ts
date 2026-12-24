/**
 * Read-only view of the compactions on the current branch: what the latest summary says, why it ran,
 * and what each compaction cost, so summary quality and compaction overhead are inspectable.
 */

import type { CompactionEntry, SessionEntry } from "../session-manager.ts";
import { TOOL_RESULTS_CLEARED_ENTRY_TYPE } from "./tool-result-clearing.ts";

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

/** One pass that cleared old tool output instead of summarizing. */
export interface ToolResultClearingReportEntry {
	entryId: string;
	timestamp: string;
	count: number;
	tokensFreed: number;
	tokensBefore: number;
}

export interface CompactionReport {
	/** Compactions in branch order, oldest first. */
	history: CompactionReportEntry[];
	/** The compaction that currently replaces older messages. */
	latest?: CompactionReportEntry;
	/** Tool-output clearing passes in branch order, oldest first. */
	clearings: ToolResultClearingReportEntry[];
}

/** Collect compaction entries from a branch path (root first). */
export function buildCompactionReport(branch: SessionEntry[]): CompactionReport {
	const history: CompactionReportEntry[] = [];
	const clearings: ToolResultClearingReportEntry[] = [];
	for (const entry of branch) {
		if (entry.type === "compaction") history.push(toReportEntry(entry));
		else if (entry.type === "custom" && entry.customType === TOOL_RESULTS_CLEARED_ENTRY_TYPE) {
			const clearing = toClearingEntry(entry.id, entry.timestamp, entry.data);
			if (clearing) clearings.push(clearing);
		}
	}
	return { history, latest: history.at(-1), clearings };
}

/** Session files are a trust boundary: a malformed clearing record is skipped. */
function toClearingEntry(entryId: string, timestamp: string, data: unknown): ToolResultClearingReportEntry | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const record = data as Record<string, unknown>;
	if (typeof record.count !== "number" || typeof record.tokensFreed !== "number") return undefined;
	if (typeof record.tokensBefore !== "number") return undefined;
	return {
		entryId,
		timestamp,
		count: record.count,
		tokensFreed: record.tokensFreed,
		tokensBefore: record.tokensBefore,
	};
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
