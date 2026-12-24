/**
 * Proposals for cross-session project memory. The model proposes a note through the
 * `propose_memory` tool, which only records it in the session; nothing reaches the project's
 * memory files until the user accepts it with `/remember`. Accepted and discarded proposals are
 * recorded as resolutions, so each one is reviewed once.
 */

import type { SessionEntry } from "../session-manager.ts";

/** Custom entry type of one proposal made by the model. */
export const MEMORY_PROPOSAL_ENTRY_TYPE = "pi.memory.proposal";

/** Custom entry type recording what the user did with a proposal. */
export const MEMORY_PROPOSAL_RESOLUTION_ENTRY_TYPE = "pi.memory.proposal-resolution";

/** One note the model wants kept across sessions, with where it came from. */
export interface MemoryProposal {
	id: string;
	text: string;
	/** File, command, or conversation the note relies on. */
	source: string;
	/** ISO calendar date (YYYY-MM-DD) the proposal was made. */
	date: string;
}

/** Where an accepted proposal went, or that it was discarded. */
export type MemoryProposalOutcome = "note" | "suggestion" | "discarded";

export interface MemoryProposalResolution {
	id: string;
	outcome: MemoryProposalOutcome;
}

/** Proposals on the branch that the user has not resolved yet, oldest first. */
export function readPendingMemoryProposals(branch: SessionEntry[]): MemoryProposal[] {
	const proposals = new Map<string, MemoryProposal>();
	for (const entry of branch) {
		if (entry.type !== "custom") continue;
		if (entry.customType === MEMORY_PROPOSAL_ENTRY_TYPE) {
			const proposal = parseProposal(entry.data);
			if (proposal) proposals.set(proposal.id, proposal);
		} else if (entry.customType === MEMORY_PROPOSAL_RESOLUTION_ENTRY_TYPE) {
			const id = resolutionId(entry.data);
			if (id) proposals.delete(id);
		}
	}
	return [...proposals.values()];
}

/** Session files are a trust boundary: a malformed proposal is skipped. */
function parseProposal(data: unknown): MemoryProposal | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const record = data as Record<string, unknown>;
	if (typeof record.id !== "string" || typeof record.text !== "string" || record.text.trim() === "") return undefined;
	if (typeof record.source !== "string" || typeof record.date !== "string") return undefined;
	return { id: record.id, text: record.text, source: record.source, date: record.date };
}

function resolutionId(data: unknown): string | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const id = (data as Record<string, unknown>).id;
	return typeof id === "string" ? id : undefined;
}
