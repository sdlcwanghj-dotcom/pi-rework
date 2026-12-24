import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { TOOL_RESULTS_CLEARED_ENTRY_TYPE } from "../../src/core/compaction/index.ts";
import { MEMORY_PROPOSAL_ENTRY_TYPE, readPendingMemoryProposals } from "../../src/core/memory/memory-proposals.ts";
import { readTaskMemory } from "../../src/core/memory/task-memory.ts";
import { createMemoryExtension } from "../../src/extensions/memory/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

function systemSections(harness: Harness): Array<Record<string, string | null>> {
	return harness.session.messages.flatMap((message) =>
		message.role === "system" && message.sections ? [message.sections] : [],
	);
}

describe("memory tools under the default policy", () => {
	it("runs task_memory and propose_memory without asking, also where no one could answer", async () => {
		const harness = await createHarness({
			useDefaultToolPolicy: true,
			initialActiveToolNames: ["task_memory", "propose_memory"],
			extensionFactories: [createMemoryExtension()],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", { task: { constraints: ["Keep the wire format"] } }),
					fauxToolCall("propose_memory", { text: "Tests need Node 26", source: "package.json" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("Record it");

		const branch = harness.sessionManager.getBranch();
		expect(readTaskMemory(branch).task.constraints).toEqual(["Keep the wire format"]);
		expect(readPendingMemoryProposals(branch).map((proposal) => proposal.text)).toEqual(["Tests need Node 26"]);
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results.map((result) => result.isError)).toEqual([false, false]);
	});
});

describe("/remember", () => {
	it("saves accepted proposals to the project's memory files and records each review once", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["propose_memory"],
			extensionFactories: [createMemoryExtension()],
		});
		harnesses.push(harness);
		const choices = ["Save as project note", "Save as suggestion (re-verify before use)", "Discard"];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ select: async () => choices.shift() }),
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("propose_memory", { text: "Build with npm run build", source: "package.json" }),
					fauxToolCall("propose_memory", { text: "The cache key is stable", source: "src/cache.ts" }),
					fauxToolCall("propose_memory", { text: "Unimportant", source: "chat" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("proposed"),
		]);
		await harness.session.prompt("Propose notes");
		// Proposals alone write nothing to the project.
		expect(existsSync(join(harness.tempDir, ".pi/memory.md"))).toBe(false);

		await harness.session.prompt("/remember");
		await harness.session.prompt("/remember Use rg, not grep");

		expect(readFileSync(join(harness.tempDir, ".pi/memory.md"), "utf8")).toBe(
			"- Build with npm run build\n- Use rg, not grep\n",
		);
		const suggestion = JSON.parse(readFileSync(join(harness.tempDir, ".pi/memory-suggestions.jsonl"), "utf8"));
		expect(suggestion).toMatchObject({ text: "The cache key is stable", source: "src/cache.ts" });
		expect(readPendingMemoryProposals(harness.sessionManager.getBranch())).toEqual([]);
		expect(
			harness.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === MEMORY_PROPOSAL_ENTRY_TYPE),
		).toHaveLength(3);
	});
});

describe("memory checkpoint reminder", () => {
	it("appears near the compaction threshold and is removed once task_memory is written", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 40000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 20000 } },
			initialActiveToolNames: ["task_memory"],
			extensionFactories: [createMemoryExtension()],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("task_memory", { task: { goal: "finish the port" } })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("recorded"),
		]);

		// About 34000 tokens: past 85% of the 39000-token threshold, below the threshold itself.
		await harness.session.prompt(`Port this:\n${"x".repeat(136000)}`);

		const sections = systemSections(harness);
		const added = sections.findIndex((patch) => typeof patch.memory_checkpoint === "string");
		expect(added).toBeGreaterThanOrEqual(0);
		expect(sections[added].memory_checkpoint).toContain("task_memory has not been updated since the last compaction");
		expect(sections.slice(added + 1).some((patch) => patch.memory_checkpoint === null)).toBe(true);
		expect(harness.sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
	});

	it("stays away while the context is far from the threshold", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["task_memory"],
			extensionFactories: [createMemoryExtension()],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("Hello");
		expect(systemSections(harness).some((patch) => "memory_checkpoint" in patch)).toBe(false);
	});
});

describe("clearing old tool output", () => {
	const largeTool: AgentTool = {
		name: "large_result",
		label: "Large result",
		description: "Returns a large output",
		parameters: Type.Object({ step: Type.Number() }),
		execute: async (_id, params) => ({
			content: [{ type: "text", text: `result-${(params as { step: number }).step}:${"y".repeat(40000)}` }],
			details: {},
		}),
	};

	it("replaces old large results with stubs instead of compacting when that frees enough room", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 30000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 4000 } },
			tools: [largeTool],
		});
		harnesses.push(harness);
		let lastRequest = "";
		const call = (step: number) =>
			fauxAssistantMessage([fauxToolCall("large_result", { step })], { stopReason: "toolUse" });
		harness.setResponses([
			call(1),
			call(2),
			call(3),
			(context) => {
				lastRequest = JSON.stringify(context.messages);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("Gather the results");

		const branch = harness.sessionManager.getBranch();
		expect(branch.some((entry) => entry.type === "compaction")).toBe(false);
		const cleared = branch.find(
			(entry) => entry.type === "custom" && entry.customType === TOOL_RESULTS_CLEARED_ENTRY_TYPE,
		);
		expect(cleared?.type === "custom" ? cleared.data : undefined).toMatchObject({ count: 2 });
		expect(lastRequest).toContain("Output of large_result cleared to save context");
		expect(lastRequest).not.toContain(`result-1:${"y".repeat(1000)}`);
		expect(lastRequest).toContain(`result-3:${"y".repeat(1000)}`);
	});
});
