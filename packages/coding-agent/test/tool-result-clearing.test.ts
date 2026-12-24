import { describe, expect, it } from "vitest";
import { planToolResultClearing } from "../src/core/compaction/tool-result-clearing.ts";
import { SessionManager } from "../src/core/session-manager.ts";

function sessionWithToolResults(sizes: number[]): { manager: SessionManager; ids: string[] } {
	const manager = SessionManager.inMemory("/repo");
	const ids: string[] = [];
	for (const [index, size] of sizes.entries()) {
		manager.appendMessage({ role: "user", content: [{ type: "text", text: `step ${index}` }], timestamp: index });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: `call-${index}`, name: "read", arguments: { path: `f${index}` } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: index,
		});
		ids.push(
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `call-${index}`,
				toolName: "read",
				content: [{ type: "text", text: `head-${index} ${"x".repeat(size * 4)}` }],
				isError: false,
				timestamp: index,
			}),
		);
	}
	return { manager, ids };
}

describe("tool result clearing", () => {
	it("clears large results before the kept window and keeps small, recent, and edited ones", () => {
		// Results of ~5000, ~200, ~5000, ~5000, ~5000 tokens; the window of the newest 4000 tokens reaches into the last one.
		const { manager, ids } = sessionWithToolResults([5000, 200, 5000, 5000, 5000]);
		manager.appendContextEdit(ids[2], { content: "already replaced" });
		const plan = planToolResultClearing(manager.buildSessionProjection(), 4000);
		expect(plan.edits.map((edit) => edit.targetId)).toEqual([ids[0], ids[3]]);
		expect(plan.edits[0].replacement).toContain("Output of read cleared to save context");
		expect(plan.edits[0].replacement).toContain("head-0");
		expect(plan.edits[0].replacement.length).toBeLessThan(600);
		expect(plan.tokensFreed).toBeGreaterThan(9000);
	});

	it("plans nothing when everything fits in the kept window", () => {
		const { manager } = sessionWithToolResults([5000]);
		expect(planToolResultClearing(manager.buildSessionProjection(), 20000)).toEqual({ edits: [], tokensFreed: 0 });
	});
});
