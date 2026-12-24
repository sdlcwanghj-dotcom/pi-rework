/**
 * The cross-session write path: the `propose_memory` tool and the `/remember` command. The model
 * can only propose; the user decides in `/remember` whether a proposal becomes a project note, a
 * re-verifiable suggestion, or nothing. `/remember <text>` adds a note the user wrote directly.
 */

import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionCommandContext, ToolDefinition } from "../../core/extensions/types.ts";
import {
	MEMORY_PROPOSAL_ENTRY_TYPE,
	MEMORY_PROPOSAL_RESOLUTION_ENTRY_TYPE,
	type MemoryProposal,
	type MemoryProposalOutcome,
	type MemoryProposalResolution,
	readPendingMemoryProposals,
} from "../../core/memory/memory-proposals.ts";
import {
	appendProjectMemoryNote,
	appendProjectMemorySuggestion,
	PROJECT_MEMORY_NOTES_PATH,
	PROJECT_MEMORY_SUGGESTIONS_PATH,
} from "../../core/memory/project-memory.ts";

export const PROPOSE_MEMORY_TOOL_NAME = "propose_memory";

const proposeMemorySchema = Type.Object({
	text: Type.String({ description: "One self-contained note worth keeping for later sessions in this project." }),
	source: Type.String({ description: "File, command, or exchange the note relies on." }),
});

/** The `propose_memory` tool: records a proposal in the session for the user to review. */
export function createProposeMemoryToolDefinition(pi: ExtensionAPI): ToolDefinition<typeof proposeMemorySchema> {
	return {
		name: PROPOSE_MEMORY_TOOL_NAME,
		label: PROPOSE_MEMORY_TOOL_NAME,
		description:
			"Propose a note for this project's memory, which later sessions load. The note is only recorded in this session; the user reviews it with /remember and may save or discard it. Propose durable project knowledge (build and test commands, conventions, pitfalls and their fixes), not task progress.",
		promptSnippet: "Propose durable project knowledge for the user to keep in project memory",
		promptGuidelines: [
			"Use propose_memory for durable project knowledge a later session would need; use task_memory for the current task",
		],
		parameters: proposeMemorySchema,
		// Session state only: the proposal reaches no project file until the user accepts it.
		capabilities: ["read"],
		fileEffects: { read: [], modified: [] },
		async execute(_toolCallId, input) {
			const proposal: MemoryProposal = {
				id: randomUUID(),
				text: input.text.trim(),
				source: input.source.trim(),
				date: new Date().toISOString().slice(0, 10),
			};
			pi.appendEntry(MEMORY_PROPOSAL_ENTRY_TYPE, proposal);
			return {
				content: [{ type: "text", text: "Proposal recorded. The user reviews it with /remember." }],
				details: {},
			};
		},
	};
}

const SAVE_NOTE = "Save as project note";
const SAVE_SUGGESTION = "Save as suggestion (re-verify before use)";
const DISCARD = "Discard";
const STOP = "Stop reviewing";

/** Register `/remember`: add a note, or review the model's pending proposals one by one. */
export function registerRememberCommand(pi: ExtensionAPI): void {
	pi.registerCommand("remember", {
		description: "Add a project memory note, or review proposed notes",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (text) {
				const path = appendProjectMemoryNote(ctx.cwd, text);
				ctx.ui.notify(`Added to ${path}${trustWarning(ctx)}`);
				return;
			}
			await reviewProposals(pi, ctx);
		},
	});
}

async function reviewProposals(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const pending = readPendingMemoryProposals(ctx.sessionManager.getBranch());
	if (pending.length === 0) {
		ctx.ui.notify("No proposed notes. Use /remember <text> to add one.");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify(`${pending.length} proposed note(s) wait for review in interactive mode.`, "warning");
		return;
	}
	let saved = 0;
	for (const [index, proposal] of pending.entries()) {
		const choice = await ctx.ui.select(
			`Proposed note ${index + 1}/${pending.length}\n${proposal.text}\nsource: ${proposal.source}`,
			[SAVE_NOTE, SAVE_SUGGESTION, DISCARD, STOP],
		);
		if (choice === undefined || choice === STOP) break;
		const outcome: MemoryProposalOutcome =
			choice === SAVE_NOTE ? "note" : choice === SAVE_SUGGESTION ? "suggestion" : "discarded";
		if (outcome === "note") appendProjectMemoryNote(ctx.cwd, proposal.text);
		if (outcome === "suggestion") {
			appendProjectMemorySuggestion(ctx.cwd, { text: proposal.text, source: proposal.source, date: proposal.date });
		}
		if (outcome !== "discarded") saved++;
		const resolution: MemoryProposalResolution = { id: proposal.id, outcome };
		pi.appendEntry(MEMORY_PROPOSAL_RESOLUTION_ENTRY_TYPE, resolution);
	}
	if (saved > 0) {
		ctx.ui.notify(
			`Saved ${saved} note(s) to ${PROJECT_MEMORY_NOTES_PATH} or ${PROJECT_MEMORY_SUGGESTIONS_PATH}${trustWarning(ctx)}`,
		);
	}
}

/** Project memory loads only in trusted projects; say so instead of saving silently into nothing. */
function trustWarning(ctx: ExtensionCommandContext): string {
	return ctx.isProjectTrusted() ? "" : ". This project is not trusted, so sessions do not load its memory yet";
}
