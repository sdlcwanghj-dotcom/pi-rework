import { describe, expect, it } from "vitest";
import {
	MEMORY_PROPOSAL_ENTRY_TYPE,
	MEMORY_PROPOSAL_RESOLUTION_ENTRY_TYPE,
	readPendingMemoryProposals,
} from "../../src/core/memory/memory-proposals.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";

function custom(id: string, customType: string, data: unknown): SessionEntry {
	return { type: "custom", id, parentId: null, timestamp: "", customType, data } as SessionEntry;
}

describe("memory proposals", () => {
	it("lists proposals until the user resolves them, and skips malformed ones", () => {
		const proposal = (id: string) => ({ id, text: `note ${id}`, source: "src/a.ts", date: "2026-03-04" });
		const branch = [
			custom("e1", MEMORY_PROPOSAL_ENTRY_TYPE, proposal("p1")),
			custom("e2", MEMORY_PROPOSAL_ENTRY_TYPE, proposal("p2")),
			custom("e3", MEMORY_PROPOSAL_ENTRY_TYPE, { id: "p3", text: "" }),
			custom("e4", MEMORY_PROPOSAL_RESOLUTION_ENTRY_TYPE, { id: "p1", outcome: "note" }),
		];
		expect(readPendingMemoryProposals(branch)).toEqual([proposal("p2")]);
	});
});
