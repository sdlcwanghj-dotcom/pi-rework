import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	contentText,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { generateBranchSummary } from "../../src/core/compaction/branch-summarization.ts";
import {
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	prepareCompaction,
} from "../../src/core/compaction/index.ts";
import { computeFileLists, createFileOps } from "../../src/core/compaction/utils.ts";
import {
	applyToolFileEffects,
	FILE_EFFECTS_ENTRY_TYPE,
	readTaskMemory,
	renderTaskFacts,
	renderTaskState,
	updateTaskMemory,
} from "../../src/core/memory/task-memory.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
} from "../../src/core/system-prompt.ts";

function createModel(): Model<"anthropic-messages"> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	};
}

function summaryStream(text: string, onContext?: (context: TranscriptContext) => void): StreamFn {
	return (model, context) => {
		onContext?.(context);
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const message: AssistantMessage = {
				...fauxAssistantMessage(text),
				api: model.api,
				provider: model.provider,
				model: model.id,
			};
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
}

function textOf(context: TranscriptContext): string {
	return context.messages.map((message) => contentText(message.content, "")).join("\n");
}

describe("memory evaluation", () => {
	it("keeps a durable constraint after a long conversation and compaction", () => {
		const snapshot = updateTaskMemory(
			{
				version: 1,
				updatedAt: "",
				task: {
					constraints: ["Do not change the shared interface"],
					acceptance: [],
					blockers: [],
					openQuestions: [],
				},
				facts: [],
			},
			{ task: { progress: "implemented" } },
			"/repo",
		);
		const branch: SessionEntry[] = [
			{
				type: "custom",
				id: "memory-1",
				parentId: null,
				timestamp: "",
				customType: "pi.memory.task",
				data: snapshot,
			},
		];
		for (let index = 0; index < 100; index++) {
			branch.push({
				type: "message",
				id: `m${index}`,
				parentId: index === 0 ? "memory-1" : `m${index - 1}`,
				timestamp: "",
				message: { role: "user", content: [{ type: "text", text: `turn ${index}` }], timestamp: index },
			});
		}
		branch.push({
			type: "compaction",
			id: "compaction-1",
			parentId: "m99",
			timestamp: "",
			summary: "old work",
			firstKeptEntryId: "m90",
			tokensBefore: 10000,
		});
		const remembered = readTaskMemory(branch);
		expect(renderTaskState(remembered)).toContain("Do not change the shared interface");
	});

	it("keeps the fixed section order while only changed memory values move", () => {
		const base = {
			cwd: "/repo",
			contextFiles: [{ path: "/repo/AGENTS.md", content: "Run checks" }],
			taskState: "Goal: one",
			taskFacts: "(none)",
			projectMemory: "Use rg",
		};
		const first = buildSystemPromptSections(base);
		const second = buildSystemPromptSections({ ...base, taskFacts: "- [verified] a fact" });
		expect(Object.keys(first)).toEqual([
			"preamble",
			"tools",
			"rules",
			"docs",
			"project_context",
			"task_state",
			"task_facts",
			"project_memory",
			"cwd",
		]);
		expect(Object.keys(second)).toEqual(Object.keys(first));
		expect(diffSystemPromptSections(first, second)).toEqual({
			task_facts: "<task_facts>\n- [verified] a fact\n</task_facts>",
		});
	});

	it("keeps the common rendered prefix when only task_facts changes", () => {
		const options = {
			cwd: "/repo",
			contextFiles: [{ path: "/repo/AGENTS.md", content: "Run checks" }],
			taskState: "Goal: one",
			taskFacts: "(none)",
			projectMemory: "Use rg",
		};
		const first = buildSystemPrompt(options);
		const second = buildSystemPrompt({ ...options, taskFacts: "- [verified] changed" });
		const boundary = first.indexOf("<task_facts>");
		expect(boundary).toBeGreaterThan(0);
		expect(first.slice(0, boundary)).toBe(second.slice(0, boundary));
		expect(first.slice(0, boundary)).toContain("<task_state>");
	});

	it("keeps verified facts after compaction and tells the model to re-verify failures' conclusions", () => {
		const snapshot = updateTaskMemory(
			{
				version: 1,
				updatedAt: "",
				task: { constraints: [], acceptance: [], blockers: [], openQuestions: [] },
				facts: [],
			},
			{
				addFacts: [
					{
						id: "f1",
						statement: "The migration reaches step 3",
						sources: ["migrations/003.ts"],
						verifiedBy: "npm run migrate -- --dry-run",
					},
				],
			},
			"/repo",
		);
		const branch: SessionEntry[] = [
			{
				type: "custom",
				id: "memory-1",
				parentId: null,
				timestamp: "",
				customType: "pi.memory.task",
				data: snapshot,
			},
			{
				type: "compaction",
				id: "compaction-1",
				parentId: "memory-1",
				timestamp: "",
				summary: "## Failed Attempts\n- migration timed out",
				firstKeptEntryId: "memory-1",
				tokensBefore: 100,
			},
		];
		const facts = renderTaskFacts(readTaskMemory(branch));
		expect(facts).toContain("The migration reaches step 3");
		expect(facts).toContain("verified by npm run migrate -- --dry-run");
	});

	it("puts failed attempts and their errors into the compaction request", async () => {
		let prompt = "";
		const failedAttempt: AgentMessage = {
			role: "toolResult",
			toolCallId: "bash-1",
			toolName: "bash",
			content: [{ type: "text", text: "FAILED: tests timed out after 30s" }],
			isError: true,
			timestamp: 0,
		};
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "keep",
			messagesToSummarize: [failedAttempt],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: createFileOps(),
			settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 10 },
		};
		const result = await compact(
			preparation,
			createModel(),
			"key",
			undefined,
			undefined,
			undefined,
			undefined,
			summaryStream("## Failed Attempts\n- tests timed out", (context) => {
				prompt = textOf(context);
			}),
		);
		expect(prompt).toContain("## Failed Attempts");
		expect(prompt).toContain("FAILED: tests timed out after 30s");
		expect(result.summary).toContain("Failed Attempts");
	});

	it("asks branch summaries to keep failed attempts", async () => {
		let prompt = "";
		const streamFn = summaryStream("branch summary", (context) => {
			prompt = textOf(context);
		});
		const message: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "the flaky test failed twice" }],
			timestamp: 0,
		};
		const entry: SessionEntry = { type: "message", id: "m1", parentId: null, timestamp: "", message };
		const withMessage = await generateBranchSummary([entry], {
			model: createModel(),
			signal: new AbortController().signal,
			streamFn,
		});
		expect(withMessage.summary).toContain("branch summary");
		expect(prompt).toContain("Failed Attempts");
	});

	it("passes recorded bash changes into branch summarization", async () => {
		const assistant = {
			...fauxAssistantMessage([fauxToolCall("bash", { command: "echo x > x.ts" })], { stopReason: "toolUse" }),
		};
		assistant.content = [{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "echo x > x.ts" } }];
		const entries: SessionEntry[] = [
			{ type: "message", id: "a1", parentId: null, timestamp: "", message: assistant },
			{
				type: "custom",
				id: "e1",
				parentId: "a1",
				timestamp: "",
				customType: FILE_EFFECTS_ENTRY_TYPE,
				data: { toolCallId: "bash-1", toolName: "bash", source: "model", read: [], modified: ["/repo/x.ts"] },
			},
		];
		const result = await generateBranchSummary(entries, {
			model: createModel(),
			signal: new AbortController().signal,
			streamFn: summaryStream("branch summary"),
			cwd: "/repo",
		});
		expect(result.modifiedFiles).toEqual(["x.ts"]);
		expect(result.summary).toContain("<modified-files>\nx.ts\n</modified-files>");
	});

	it("reads recorded bash changes while preparing compaction", () => {
		const assistant = {
			...fauxAssistantMessage([fauxToolCall("bash", { command: "echo x > x.ts" })], { stopReason: "toolUse" }),
		};
		assistant.content = [{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "echo x > x.ts" } }];
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "",
				message: { role: "user", content: [{ type: "text", text: "work on x ".repeat(50) }], timestamp: 0 },
			},
			{ type: "message", id: "a1", parentId: "u1", timestamp: "", message: assistant },
			{
				type: "custom",
				id: "e1",
				parentId: "a1",
				timestamp: "",
				customType: FILE_EFFECTS_ENTRY_TYPE,
				data: { toolCallId: "bash-1", toolName: "bash", source: "model", read: [], modified: ["/repo/x.ts"] },
			},
			{
				type: "message",
				id: "u2",
				parentId: "e1",
				timestamp: "",
				message: { role: "user", content: [{ type: "text", text: "latest" }], timestamp: 1 },
			},
			{
				type: "message",
				id: "a2",
				parentId: "u2",
				timestamp: "",
				message: fauxAssistantMessage("latest reply"),
			},
		];
		const preparation = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 }, "/repo");
		expect(preparation).toBeDefined();
		expect(preparation && computeFileLists(preparation.fileOps).modifiedFiles).toContain("x.ts");
	});

	it("puts bash changes into the compaction summary and invalidates related facts", async () => {
		const fileOps = createFileOps();
		fileOps.written.add("src/changed.ts");
		fileOps.unknown.add('tool "bash": unknown');
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "keep",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps,
			settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 10 },
		};
		const result = await compact(
			preparation,
			createModel(),
			"key",
			undefined,
			undefined,
			undefined,
			undefined,
			summaryStream("summary"),
		);
		expect(result.summary).toContain("<modified-files>\nsrc/changed.ts\n</modified-files>");
		expect(result.summary).toContain("<unknown-files>");
		expect(result.details).toMatchObject({
			modifiedFiles: ["src/changed.ts"],
			unknownFiles: ['tool "bash": unknown'],
		});

		const cwd = mkdtempSync(join(tmpdir(), "pi-memory-eval-"));
		try {
			mkdirSync(join(cwd, "src"));
			writeFileSync(join(cwd, "src/changed.ts"), "one\n");
			const snapshot = updateTaskMemory(
				{
					version: 1,
					updatedAt: "",
					task: { constraints: [], acceptance: [], blockers: [], openQuestions: [] },
					facts: [],
				},
				{
					addFacts: [
						{ id: "f1", statement: "changed file does x", sources: ["src/changed.ts"], verifiedBy: "read" },
					],
				},
				cwd,
			);
			const stale = applyToolFileEffects(
				snapshot,
				{ read: [], modified: [join(cwd, "src/changed.ts")] },
				"bash",
				cwd,
			);
			expect(stale.snapshot.facts[0].status).toBe("stale");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("gives the summarizer the stored task memory and tells it not to restate it", async () => {
		const snapshot = updateTaskMemory(
			{
				version: 1,
				updatedAt: "",
				task: { constraints: [], acceptance: [], blockers: [], openQuestions: [] },
				facts: [],
			},
			{ task: { goal: "ship memory", constraints: ["Keep the wire format"] } },
			"/repo",
		);
		const message = (index: number, role: "user" | "assistant"): SessionEntry =>
			({
				type: "message",
				id: `m${index}`,
				parentId: index === 0 ? "memory-1" : `m${index - 1}`,
				timestamp: "",
				message:
					role === "user"
						? {
								role,
								content: [{ type: "text", text: `question ${index} ${"q".repeat(400)}` }],
								timestamp: index,
							}
						: { ...fauxAssistantMessage(`answer ${index} ${"a".repeat(400)}`), timestamp: index },
			}) as SessionEntry;
		const branch: SessionEntry[] = [
			{
				type: "custom",
				id: "memory-1",
				parentId: null,
				timestamp: "",
				customType: "pi.memory.task",
				data: snapshot,
			},
		];
		for (let index = 0; index < 8; index++) branch.push(message(index, index % 2 === 0 ? "user" : "assistant"));
		const preparation = prepareCompaction(
			branch,
			{ enabled: true, reserveTokens: 100, keepRecentTokens: 200 },
			"/repo",
		);
		if (!preparation) throw new Error("expected a compaction preparation");
		expect(preparation.taskMemory).toContain("Keep the wire format");

		let prompt = "";
		await compact(
			preparation,
			createModel(),
			"key",
			undefined,
			undefined,
			undefined,
			undefined,
			summaryStream("summary", (context) => {
				prompt = textOf(context);
			}),
		);
		expect(prompt).toContain("<stored-task-memory>");
		expect(prompt).toContain("Keep the wire format");
		expect(prompt).toContain("every one the conversation changed or corrected later");

		const emptyMemory = {
			...branch[0],
			data: { version: 1, updatedAt: "", task: { constraints: [] }, facts: [] },
		} as SessionEntry;
		const withoutMemory = prepareCompaction([emptyMemory, ...branch.slice(1)], preparation.settings, "/repo");
		expect(withoutMemory?.taskMemory).toBeUndefined();
	});
});
