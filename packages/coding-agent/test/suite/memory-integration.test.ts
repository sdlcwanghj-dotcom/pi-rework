import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { readTaskMemory, TASK_MEMORY_ENTRY_TYPE } from "../../src/core/memory/task-memory.ts";
import { createMemoryExtension } from "../../src/extensions/memory/index.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("task memory integration", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function createMemoryHarness(): Promise<Harness> {
		const harness = await createHarness({
			initialActiveToolNames: ["task_memory", "read", "write", "edit", "bash"],
			extensionFactories: [createMemoryExtension()],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return harness;
	}

	it("records an explicit task constraint and keeps it in the fixed prompt section", async () => {
		const harness = await createMemoryHarness();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						task: { goal: "finish memory", constraints: ["Do not change the public interface"] },
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
		]);

		await harness.session.prompt("Remember the constraint");

		const snapshot = readTaskMemory(harness.sessionManager.getBranch());
		expect(snapshot.task.constraints).toEqual(["Do not change the public interface"]);
		expect(
			harness.sessionManager
				.getBranch()
				.some((entry) => entry.type === "custom" && entry.customType === TASK_MEMORY_ENTRY_TYPE),
		).toBe(true);
		const taskState = harness.session.messages
			.filter((message) => message.role === "system")
			.map((message) => message.sections?.task_state ?? "")
			.join("\n");
		const taskFacts = harness.session.messages
			.filter((message) => message.role === "system")
			.map((message) => message.sections?.task_facts ?? "")
			.join("\n");
		expect(taskState).toContain("Do not change the public interface");
		expect(taskFacts).toContain("task_facts");
	});

	it("marks a verified fact stale when bash modifies its source file", async () => {
		const harness = await createMemoryHarness();
		const source = join(harness.tempDir, "a.ts");
		writeFileSync(source, "one\n");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [{ id: "f1", statement: "a.ts contains one", sources: ["a.ts"], verifiedBy: "read a.ts" }],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo two > a.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("changed"),
		]);

		await harness.session.prompt("Record the fact");
		expect(readTaskMemory(harness.sessionManager.getBranch()).facts[0].status).toBe("verified");

		await harness.session.prompt("Change the file");

		const fact = readTaskMemory(harness.sessionManager.getBranch()).facts[0];
		expect(fact.status).toBe("stale");
		expect(fact.staleReason).toContain("modified by bash");
		const taskFacts = harness.session.messages
			.filter((message) => message.role === "system")
			.map((message) => message.sections?.task_facts ?? "")
			.join("\n");
		expect(taskFacts).toContain("STALE");
	});

	it("persists staleness when a source changes outside a tool call before the next request", async () => {
		const harness = await createMemoryHarness();
		const source = join(harness.tempDir, "b.ts");
		writeFileSync(source, "one\n");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [{ id: "f1", statement: "b.ts contains one", sources: ["b.ts"], verifiedBy: "read b.ts" }],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
			fauxAssistantMessage("checked"),
		]);

		await harness.session.prompt("Record the fact");
		writeFileSync(source, "two\n");
		await harness.session.prompt("Check again");

		const fact = readTaskMemory(harness.sessionManager.getBranch()).facts[0];
		expect(fact.status).toBe("stale");
		expect(fact.staleReason).toContain("source changed");
	});

	it("injects editable project notes and re-verifiable suggestions from a trusted project", async () => {
		const harness = await createMemoryHarness();
		harness.settingsManager.setProjectTrusted(true);
		mkdirSync(join(harness.tempDir, ".pi"));
		writeFileSync(join(harness.tempDir, ".pi/memory.md"), "Build with npm run build.\n");
		writeFileSync(
			join(harness.tempDir, ".pi/memory-suggestions.jsonl"),
			'{"text":"The cache is keyed by model","source":"src/cache.ts","date":"2026-03-04"}\n',
		);
		harness.setResponses([fauxAssistantMessage("ok")]);

		await harness.session.prompt("hello");

		const projectMemory = harness.session.messages
			.filter((message) => message.role === "system")
			.map((message) => message.sections?.project_memory ?? "")
			.join("\n");
		expect(projectMemory).toContain("Build with npm run build.");
		expect(projectMemory).toContain("[re-verify]");
		expect(projectMemory).toContain("source: src/cache.ts");
		expect(projectMemory).toContain("date: 2026-03-04");
	});
});
