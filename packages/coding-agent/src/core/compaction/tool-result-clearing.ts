/**
 * Clearing old tool output: a cheap first step before a threshold compaction. Large tool results
 * older than the kept recent window are replaced by a short stub through append-only context
 * edits, with no summarization call. The raw results stay in the session file.
 *
 * Clearing changes the context from the first cleared result onward, so it costs the prompt cache
 * the same as a compaction would; it runs only where a compaction would run.
 */

import type { ProjectedSessionEntry, SessionProjection } from "../session-manager.ts";
import { estimateTokens } from "./compaction.ts";

/** Custom entry type recording one clearing pass, for `/context` and session readers. */
export const TOOL_RESULTS_CLEARED_ENTRY_TYPE = "pi.context.tool-results-cleared";

/** A tool result smaller than this many estimated tokens is never cleared. */
export const MIN_CLEARED_TOOL_RESULT_TOKENS = 1000;

/** Characters of the original output kept in the stub, so the model sees what it was. */
const STUB_HEAD_CHARS = 400;

/** One tool result to replace, with the stub text that replaces it. */
export interface ToolResultClearingEdit {
	targetId: string;
	replacement: string;
}

/** The edits of one clearing pass and how many estimated tokens they free. */
export interface ToolResultClearingPlan {
	edits: ToolResultClearingEdit[];
	tokensFreed: number;
}

/** Data of a `pi.context.tool-results-cleared` entry. */
export interface ToolResultsClearedData {
	count: number;
	tokensFreed: number;
	tokensBefore: number;
}

/**
 * Plan which tool results to clear: those outside the newest `keepRecentTokens` of the projection,
 * at least `minTokens` large, and not edited already. Results inside the kept window are what the
 * model is working with and stay whole.
 */
export function planToolResultClearing(
	projection: SessionProjection,
	keepRecentTokens: number,
	minTokens = MIN_CLEARED_TOOL_RESULT_TOKENS,
): ToolResultClearingPlan {
	const edited = new Set<string>();
	for (const entry of projection.entries) {
		if (entry.sourceEntry.type === "context_edit") edited.add(entry.sourceEntry.targetId);
	}
	const boundary = keptWindowStart(projection.entries, keepRecentTokens);
	const edits: ToolResultClearingEdit[] = [];
	let tokensFreed = 0;
	for (let index = 0; index < boundary; index++) {
		const { sourceEntry, messages } = projection.entries[index];
		if (sourceEntry.type !== "message" || edited.has(sourceEntry.id)) continue;
		const message = messages[0];
		if (messages.length !== 1 || message.role !== "toolResult") continue;
		const tokens = estimateTokens(message);
		if (tokens < minTokens) continue;
		const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
		const head = text.length > STUB_HEAD_CHARS ? `${text.slice(0, STUB_HEAD_CHARS)}...` : text;
		const replacement = `[Output of ${message.toolName} cleared to save context (about ${tokens} tokens). Run the tool again if you need it. It began:]\n${head}`;
		edits.push({ targetId: sourceEntry.id, replacement });
		tokensFreed += tokens - Math.ceil(replacement.length / 4);
	}
	return { edits, tokensFreed };
}

/** Index of the first entry inside the newest `keepRecentTokens`; entries before it may be cleared. */
function keptWindowStart(entries: ProjectedSessionEntry[], keepRecentTokens: number): number {
	let accumulated = 0;
	for (let index = entries.length - 1; index >= 0; index--) {
		accumulated += entries[index].messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		if (accumulated >= keepRecentTokens) return index;
	}
	return 0;
}
