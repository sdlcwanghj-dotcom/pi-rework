import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	contentText,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	getCurrentTools,
	getSystemMessageText,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionBindings } from "../../src/core/agent-session.ts";
import type { ToolPolicy } from "../../src/core/extensions/types.ts";
import { readRecordedFileEffects } from "../../src/core/memory/task-memory.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createDelegateExtension } from "../../src/extensions/delegate/index.ts";
import { READ_ONLY_TOOLS, resolveScopeRoot, resolveTaskBudget } from "../../src/extensions/delegate/limits.ts";
import {
	buildTaskResult,
	renderTaskResults,
	type TaskResult,
	type TaskUsage,
	zeroUsage,
} from "../../src/extensions/delegate/report.ts";
import { ConcurrencyLimiter } from "../../src/extensions/delegate/runner.ts";
import { prepareTasks } from "../../src/extensions/delegate/schema.ts";
import {
	createHarness,
	createTestUiContext,
	getAssistantTexts,
	getMessageText,
	getToolResult,
	type Harness,
} from "./harness.ts";

const DELEGATE_TOOLS = [...READ_ONLY_TOOLS, "task"];

function report(conclusion: string, unchecked: string[] = ["Tests were not run."]): string {
	return `<report>
<conclusion>${conclusion}</conclusion>
<evidence>
- \`src/app.ts\`: defines the answer.
</evidence>
<open_questions>
- None.
</open_questions>
<unchecked>
${unchecked.map((entry) => `- ${entry}`).join("\n")}
</unchecked>
</report>`;
}

function taskCall(scope: string, budgets: Record<string, number> = {}): ReturnType<typeof fauxAssistantMessage> {
	return fauxAssistantMessage(
		[
			fauxToolCall("task", {
				tasks: [
					{
						goal: "Find the answer in src/app.ts",
						scope,
						stop: "Return once src/app.ts has been read.",
						...budgets,
					},
				],
			}),
		],
		{ stopReason: "toolUse" },
	);
}

function detailsOf(result: ToolResultMessage): { trace: string; tasks: TaskResult[] } {
	return result.details as unknown as { trace: string; tasks: TaskResult[] };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = (): void => {};
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

function roundTrip<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function flushAsync(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

interface RecordedToolResult {
	toolName: string;
	agentId?: string;
	isError: boolean;
	text: string;
}

function recordToolResults(results: RecordedToolResult[]) {
	return (pi: Parameters<ReturnType<typeof createDelegateExtension>>[0]): void => {
		pi.on("tool_result", (event) => {
			results.push({
				toolName: event.toolName,
				...(event.agentId ? { agentId: event.agentId } : {}),
				isError: event.isError,
				text: contentText(event.content),
			});
		});
	};
}

function systemPrompt(context: TranscriptContext): string {
	return context.messages
		.filter((message) => message.role === "system")
		.map((message) => getSystemMessageText(message))
		.join("\n\n");
}

function lastToolResultText(context: TranscriptContext): string {
	const result = [...context.messages].reverse().find((message) => message.role === "toolResult");
	return result ? contentText(result.content) : "";
}

describe("read-only delegate", () => {
	const harnesses: Harness[] = [];
	const sessionRoots: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (sessionRoots.length > 0) rmSync(sessionRoots.pop()!, { recursive: true, force: true });
	});

	async function delegateHarness(
		options: Parameters<typeof createHarness>[0] = {},
		bindings: ExtensionBindings = {},
	): Promise<Harness> {
		const harness = await createHarness({
			initialActiveToolNames: DELEGATE_TOOLS,
			extensionFactories: [createDelegateExtension()],
			...options,
		});
		harnesses.push(harness);
		await harness.session.bindExtensions(bindings);
		return harness;
	}

	it("runs a delegate in its own context and returns the structured report", async () => {
		const harness = await delegateHarness();
		expect(harness.session.getActiveToolNames()).toContain("task");
		mkdirSync(join(harness.tempDir, "src"), { recursive: true });
		writeFileSync(join(harness.tempDir, "src", "app.ts"), "export const answer = 42;\n");

		let parentPrompt = "";
		let childPrompt = "";
		let childBrief = "";
		let childTools: string[] = [];
		harness.setResponses([
			(context: TranscriptContext) => {
				parentPrompt = systemPrompt(context);
				return taskCall(".");
			},
			(context: TranscriptContext) => {
				childPrompt = systemPrompt(context);
				childBrief = context.messages
					.filter((message) => message.role === "user")
					.map((message) => contentText(message.content))
					.join("\n");
				childTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage(report("The answer is 42.")),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		expect(result.isError).toBe(false);
		const details = detailsOf(result);
		expect(roundTrip(details)).toEqual(details);
		expect(details.trace).toBe(harness.sessionManager.getSessionId());
		const task = details.tasks[0];
		expect(task).toMatchObject({ status: "completed", conclusion: "The answer is 42." });
		expect(task.evidencePaths).toContain("src/app.ts");
		expect(task.openQuestions).toEqual(["None."]);
		expect(task.unchecked).toEqual(["Tests were not run."]);

		// The child's context is new: its prompt is the delegate prompt, and it only has read tools.
		expect(childPrompt).toContain("read-only investigator");
		expect(childPrompt).not.toContain("delegate to `task`");
		expect(childBrief).toContain(harness.sessionManager.getSessionId());
		expect(childTools).toEqual([...READ_ONLY_TOOLS]);
		expect(childTools).not.toContain("bash");
		expect(childTools).not.toContain("write");
		expect(childTools).not.toContain("edit");
		expect(parentPrompt).toContain("<delegation>");
		expect(parentPrompt).toContain("Context isolation");
		expect(parentPrompt).toContain("True parallelism");
		expect(parentPrompt).toContain("Capability isolation");
		expect(parentPrompt).toContain("Do not delegate when");
		expect(parentPrompt).toContain("One or two files");
		expect(parentPrompt).toContain("strictly ordered");
		expect(parentPrompt).toContain("approval");
		expect(parentPrompt).toContain("write the same workspace");

		// The parent transcript has the task result, not the child's read.
		expect(
			harness.session.messages
				.filter((message): message is ToolResultMessage => message.role === "toolResult")
				.map((message) => message.toolName),
		).toEqual(["task"]);
		expect(result.nestedCalls?.calls.map((call) => [call.name, call.status, call.agentId])).toEqual([
			["read", "ok", "task-1"],
		]);

		const usage = harness.sessionManager.getBranch().filter((entry) => entry.type === "usage");
		expect(usage).toHaveLength(1);
		expect(usage[0]).toMatchObject({
			kind: "subagent",
			provider: harness.getModel().provider,
			model: harness.getModel().id,
		});
		expect(usage[0]?.type === "usage" && usage[0].note).toContain("task 1 completed");
	});

	it("allows a task in the workspace under the default policy without a UI", async () => {
		const harness = await delegateHarness({ useDefaultToolPolicy: true });
		mkdirSync(join(harness.tempDir, "src"), { recursive: true });
		writeFileSync(join(harness.tempDir, "src", "app.ts"), "export const answer = 42;\n");
		harness.setResponses([
			taskCall("."),
			fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(report("The answer is 42.")),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		expect(result.isError).toBe(false);
		expect(result.nestedCalls?.calls.map((call) => call.name)).toContain("read");
		expect(
			harness
				.eventsOfType("tool_policy_decision")
				.find((event) => event.toolName === "task" && event.source === "model"),
		).toMatchObject({ decision: "allow", rule: "workspace.read" });
	});

	it("denies an out-of-workspace task scope under the default policy without a UI", async () => {
		const harness = await delegateHarness({ useDefaultToolPolicy: true });
		harness.setResponses([taskCall("../outside"), fauxAssistantMessage("The task was denied.")]);
		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		expect(result.isError).toBe(true);
		expect(contentText(result.content)).toContain("denied by default");
		expect(result.nestedCalls?.calls ?? []).toEqual([]);
		expect(
			harness
				.eventsOfType("tool_policy_decision")
				.find((event) => event.toolName === "task" && event.source === "model"),
		).toMatchObject({ decision: "deny", rule: "non-interactive" });

		harness.setResponses([fauxAssistantMessage("The parent continued.")]);
		await harness.session.prompt("continue");
		expect(getAssistantTexts(harness).at(-1)).toBe("The parent continued.");
	});

	it("denies a task scope that is a symlink out of the workspace", async () => {
		const outsideRoot = mkdtempSync(join(tmpdir(), "pi-delegate-outside-"));
		sessionRoots.push(outsideRoot);
		const harness = await delegateHarness({ useDefaultToolPolicy: true });
		mkdirSync(join(harness.tempDir, "inside"), { recursive: true });
		symlinkSync(outsideRoot, join(harness.tempDir, "inside", "escape"));
		harness.setResponses([taskCall("inside/escape"), fauxAssistantMessage("The task was denied.")]);
		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		expect(result.isError).toBe(true);
		expect(contentText(result.content)).toContain("denied by default");
		expect(result.nestedCalls?.calls ?? []).toEqual([]);
	});

	it("asks for confirmation when an out-of-workspace task scope runs interactively", async () => {
		const harness = await delegateHarness({ useDefaultToolPolicy: true });
		const prompts: string[] = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				select: async (title) => {
					prompts.push(title);
					return "Deny";
				},
			}),
		});
		harness.setResponses([taskCall("../outside"), fauxAssistantMessage("The task was denied.")]);
		await harness.session.prompt("delegate");

		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("outside the workspace");
		expect(getToolResult(harness, "task").nestedCalls?.calls ?? []).toEqual([]);
	});

	it("registers task inactive and starts no child before it is enabled", async () => {
		const harness = await createHarness({ extensionFactories: [createDelegateExtension()] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		expect(harness.session.getAllTools().map((tool) => tool.name)).toContain("task");
		expect(harness.session.getActiveToolNames()).not.toContain("task");

		let prompt = "";
		let requestTools: string[] = [];
		harness.setResponses([
			(context: TranscriptContext) => {
				prompt = systemPrompt(context);
				requestTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("hello");
		expect(requestTools).not.toContain("task");
		expect(prompt).not.toContain("<delegation>");
		expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "usage")).toHaveLength(0);
	});

	it("stores a child in the parent session and writes no child JSONL", async () => {
		const sessionRoot = mkdtempSync(join(tmpdir(), "pi-delegate-session-"));
		sessionRoots.push(sessionRoot);
		const sessionDir = join(sessionRoot, "sessions");
		const sessionManager = SessionManager.create(sessionRoot, sessionDir);
		const harness = await delegateHarness({ sessionManager });
		mkdirSync(join(harness.tempDir, "src"), { recursive: true });
		writeFileSync(join(harness.tempDir, "src", "app.ts"), "export const answer = 42;\n");
		harness.setResponses([
			taskCall("."),
			fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(report("The answer is 42.")),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		expect(detailsOf(result).tasks[0]).toMatchObject({ status: "completed", conclusion: "The answer is 42." });
		expect(result.nestedCalls?.calls.map((call) => [call.name, call.agentId, call.status])).toEqual([
			["read", "task-1", "ok"],
		]);
		const sessionFiles = readdirSync(sessionDir).filter((entry) => entry.endsWith(".jsonl"));
		expect(sessionFiles).toHaveLength(1);
		expect(sessionManager.getSessionFile()).toBe(join(sessionDir, sessionFiles[0]!));
		expect(harness.session.messages.map(getMessageText).join("\n")).not.toContain("read-only investigator");
	});

	it("enables task through --tools, defaultTools, and setActiveTools", async () => {
		const viaFlag = await createHarness({
			initialActiveToolNames: [...DELEGATE_TOOLS],
			extensionFactories: [createDelegateExtension()],
		});
		harnesses.push(viaFlag);
		await viaFlag.session.bindExtensions({});
		expect(viaFlag.session.getActiveToolNames()).toContain("task");

		const viaSettings = await createHarness({
			settings: { defaultTools: [...DELEGATE_TOOLS] },
			extensionFactories: [createDelegateExtension()],
		});
		harnesses.push(viaSettings);
		await viaSettings.session.bindExtensions({});
		expect(viaSettings.session.getActiveToolNames()).toContain("task");

		const viaSetter = await createHarness({ extensionFactories: [createDelegateExtension()] });
		harnesses.push(viaSetter);
		await viaSetter.session.bindExtensions({});
		expect(viaSetter.session.getActiveToolNames()).not.toContain("task");
		viaSetter.session.setActiveToolsByName([...DELEGATE_TOOLS]);
		expect(viaSetter.session.getActiveToolNames()).toContain("task");
	});

	it("compares the same investigation delegated and done in the parent", async () => {
		const delegated = await delegateHarness();
		mkdirSync(join(delegated.tempDir, "src"), { recursive: true });
		writeFileSync(join(delegated.tempDir, "src", "app.ts"), "export const answer = 42;\n");
		delegated.setResponses([
			taskCall("."),
			fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(report("The answer is 42.")),
			fauxAssistantMessage("done"),
		]);
		await delegated.session.prompt("Find the answer in src/app.ts");
		const task = detailsOf(getToolResult(delegated, "task")).tasks[0];

		const direct = await createHarness({
			initialActiveToolNames: ["read"],
			extensionFactories: [createDelegateExtension()],
		});
		harnesses.push(direct);
		await direct.session.bindExtensions({});
		mkdirSync(join(direct.tempDir, "src"), { recursive: true });
		writeFileSync(join(direct.tempDir, "src", "app.ts"), "export const answer = 42;\n");
		direct.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("The answer is 42."),
		]);
		await direct.session.prompt("Find the answer in src/app.ts");

		// Both answer correctly, but only the delegate keeps the investigation out of the parent transcript.
		expect(task.conclusion).toContain("42");
		expect(getAssistantTexts(direct).at(-1)).toContain("42");
		expect(
			delegated.session.messages
				.filter((message): message is ToolResultMessage => message.role === "toolResult")
				.map((message) => message.toolName),
		).toEqual(["task"]);
		expect(
			direct.session.messages
				.filter((message): message is ToolResultMessage => message.role === "toolResult")
				.map((message) => message.toolName),
		).toEqual(["read"]);
		expect(delegated.sessionManager.getBranch().filter((entry) => entry.type === "usage")).toHaveLength(1);
		expect(direct.sessionManager.getBranch().filter((entry) => entry.type === "usage")).toHaveLength(0);
	});

	it("checks explicit paths against the scope and defaults searches to the scope root", async () => {
		const harness = await delegateHarness();
		mkdirSync(join(harness.tempDir, "inside"), { recursive: true });
		writeFileSync(join(harness.tempDir, "inside", "a.txt"), "needle inside\n");
		writeFileSync(join(harness.tempDir, "outside.txt"), "needle outside\n");

		let grepText = "";
		harness.setResponses([
			taskCall("inside"),
			fauxAssistantMessage([fauxToolCall("grep", { pattern: "needle" })], { stopReason: "toolUse" }),
			(context: TranscriptContext) => {
				grepText = lastToolResultText(context);
				return fauxAssistantMessage([fauxToolCall("read", { path: "../outside.txt" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage(report("Only the inside file matched.", ["The outside file was not read."])),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		const calls = result.nestedCalls?.calls ?? [];
		expect(grepText).toContain("needle inside");
		expect(grepText).not.toContain("needle outside");
		const read = calls.find((call) => call.name === "read");
		expect(read).toMatchObject({ status: "error" });
		expect(read?.error).toContain("outside the task's scope");
		expect(detailsOf(result).tasks[0].unchecked).toContain(
			"Refused a call outside the task's scope: read ../outside.txt",
		);
		expect(detailsOf(result).tasks[0].conclusion).not.toContain("needle outside");
	});

	it("refuses a symlink that points outside the scope", async () => {
		const harness = await delegateHarness();
		mkdirSync(join(harness.tempDir, "inside"), { recursive: true });
		writeFileSync(join(harness.tempDir, "outside.txt"), "secret\n");
		symlinkSync(join(harness.tempDir, "outside.txt"), join(harness.tempDir, "inside", "escape.txt"));

		harness.setResponses([
			taskCall("inside"),
			fauxAssistantMessage([fauxToolCall("read", { path: "inside/escape.txt" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(report("The link was refused.")),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		expect(result.nestedCalls?.calls.find((call) => call.name === "read")).toMatchObject({ status: "error" });
		expect(detailsOf(result).tasks[0].conclusion).not.toContain("secret");
	});

	it("does not give the child write or command tools", async () => {
		const harness = await delegateHarness({ useDefaultToolPolicy: true });
		mkdirSync(join(harness.tempDir, "inside"), { recursive: true });
		harness.setResponses([
			taskCall("inside"),
			fauxAssistantMessage([fauxToolCall("write", { path: "inside/new.txt", content: "x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("bash", { command: "touch inside/bash.txt" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(report("No write happened.")),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		expect(result.nestedCalls?.calls ?? []).toEqual([]);
		expect(existsSync(join(harness.tempDir, "inside", "new.txt"))).toBe(false);
		expect(existsSync(join(harness.tempDir, "inside", "bash.txt"))).toBe(false);
		const effects = [...readRecordedFileEffects(harness.sessionManager.getBranch()).values()];
		expect(effects.some((effect) => ["write", "edit", "bash", "powershell"].includes(effect.toolName))).toBe(false);
	});

	it("returns a partial result when the tool-call budget is exhausted", async () => {
		const harness = await delegateHarness();
		mkdirSync(join(harness.tempDir, "src"), { recursive: true });
		writeFileSync(join(harness.tempDir, "src", "app.ts"), "export const answer = 42;\n");
		harness.setResponses([
			taskCall(".", { toolCalls: 1 }),
			fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(report("Partial: one read completed.", ["The second read was refused."])),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		const result = getToolResult(harness, "task");
		const task = detailsOf(result).tasks[0];
		expect(roundTrip(task)).toEqual(task);
		expect(task.status).toBe("partial");
		expect(task.stopReason).toBe("toolCalls");
		expect(task.usage.toolCalls).toBe(1);
		const calls = result.nestedCalls?.calls ?? [];
		expect(calls.map((call) => call.status)).toEqual(["ok", "error"]);
		expect(calls[1]?.error).toContain("tool-call budget");
	});

	it("returns a partial result when the token budget is exhausted", async () => {
		const harness = await delegateHarness();
		mkdirSync(join(harness.tempDir, "src"), { recursive: true });
		writeFileSync(join(harness.tempDir, "src", "app.ts"), "export const answer = 42;\n");
		harness.setResponses([
			taskCall(".", { tokens: 1 }),
			fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(report("Partial: the budget stopped the work.")),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		const task = detailsOf(getToolResult(harness, "task")).tasks[0];
		expect(roundTrip(task)).toEqual(task);
		expect(task.status).toBe("partial");
		expect(task.stopReason).toBe("tokens");
		expect(task.conclusion).toContain("Partial");
	});

	it("returns a partial result when the time budget is exhausted", async () => {
		const harness = await delegateHarness();
		harness.setResponses([
			taskCall(".", { timeSeconds: 0.02 }),
			(_context: TranscriptContext, options) =>
				new Promise((resolve) => {
					const finish = (): void => resolve(fauxAssistantMessage("timed out", { stopReason: "aborted" }));
					if (options?.signal?.aborted) finish();
					else options?.signal?.addEventListener("abort", finish, { once: true });
				}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		const task = detailsOf(getToolResult(harness, "task")).tasks[0];
		expect(task.status).toBe("partial");
		expect(task.stopReason).toBe("time");
		expect(harness.session.isIdle).toBe(true);
		expect(harness.eventsOfType("agent_settled").at(-1)?.aborted).toBe(false);

		harness.setResponses([fauxAssistantMessage("after timeout")]);
		await harness.session.prompt("continue");
		expect(getAssistantTexts(harness).at(-1)).toBe("after timeout");
	});

	it("stops with the parent and keeps the partial answer", async () => {
		const harness = await delegateHarness();
		mkdirSync(join(harness.tempDir, "src"), { recursive: true });
		writeFileSync(join(harness.tempDir, "src", "app.ts"), "export const answer = 42;\n");
		const waiting = deferred();
		harness.setResponses([
			taskCall("."),
			fauxAssistantMessage(
				[fauxText("Partial finding: the answer is in src/app.ts."), fauxToolCall("read", { path: "src/app.ts" })],
				{ stopReason: "toolUse" },
			),
			(_context: TranscriptContext, options) => {
				waiting.resolve();
				return new Promise((resolve) => {
					const finish = (): void => resolve(fauxAssistantMessage("cancelled", { stopReason: "aborted" }));
					if (options?.signal?.aborted) finish();
					else options?.signal?.addEventListener("abort", finish, { once: true });
				});
			},
			fauxAssistantMessage("done"),
		]);

		const prompt = harness.session.prompt("delegate");
		await waiting.promise;
		await harness.session.abort();
		await prompt;

		const result = getToolResult(harness, "task");
		const task = detailsOf(result).tasks[0];
		expect(roundTrip(task)).toEqual(task);
		expect(task.status).toBe("cancelled");
		expect(task.stopReason).toBe("cancelled");
		expect(task.conclusion).toContain("Partial finding");
		expect(result.nestedCalls?.calls.find((call) => call.name === "read")).toMatchObject({ status: "ok" });
		expect(result.nestedCalls?.calls).toHaveLength(1);
		const usage = harness.sessionManager.getBranch().filter((entry) => entry.type === "usage");
		expect(usage).toHaveLength(1);
		expect(usage[0]?.type === "usage" && usage[0].note).toContain("task 1 cancelled");
		expect(harness.session.isIdle).toBe(true);

		harness.setResponses([fauxAssistantMessage("after cancel")]);
		await harness.session.prompt("continue");
		expect(getAssistantTexts(harness).at(-1)).toBe("after cancel");
	});

	it("sends child calls through the session policy and reports them as agent calls", async () => {
		const policy: ToolPolicy = {
			query: (query) =>
				query.toolName === "read" && query.source === "agent"
					? { decision: "deny", reason: "agents may not read" }
					: { decision: "allow", reason: "allowed" },
		};
		const harness = await delegateHarness({ toolPolicy: policy });
		mkdirSync(join(harness.tempDir, "src"), { recursive: true });
		writeFileSync(join(harness.tempDir, "src", "app.ts"), "export const answer = 42;\n");
		harness.setResponses([
			taskCall("."),
			fauxAssistantMessage([fauxToolCall("read", { path: "src/app.ts" })], { stopReason: "toolUse" }),
			(context: TranscriptContext) => {
				expect(lastToolResultText(context)).toContain("agents may not read");
				return fauxAssistantMessage(report("The read was denied."));
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		const denied = harness
			.eventsOfType("tool_policy_decision")
			.find((event) => event.toolName === "read" && event.source === "agent");
		expect(denied).toEqual(
			expect.objectContaining({
				toolName: "read",
				source: "agent",
				agentId: "task-1",
				decision: "deny",
				reason: "agents may not read",
			}),
		);
		expect(detailsOf(getToolResult(harness, "task")).tasks[0].conclusion).not.toContain("export const answer");
	});

	it("asks the parent session before a child reads outside the workspace", async () => {
		const prompts: string[] = [];
		const childResults: RecordedToolResult[] = [];
		const policy: ToolPolicy = {
			query: (query) =>
				query.toolName === "read" && query.source === "agent"
					? { decision: "confirm", reason: "child read outside the workspace", rule: "outside" }
					: { decision: "allow", reason: "allowed" },
		};
		const harness = await delegateHarness(
			{
				toolPolicy: policy,
				extensionFactories: [createDelegateExtension(), recordToolResults(childResults)],
			},
			{
				mode: "tui",
				uiContext: createTestUiContext({
					select: async (title) => {
						prompts.push(title);
						return "Allow once";
					},
				}),
			},
		);
		harness.setResponses([
			taskCall("."),
			fauxAssistantMessage([fauxToolCall("read", { path: "../outside.txt" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(report("The outside read was refused.")),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("child read outside the workspace");
		expect(prompts[0]).toContain("../outside.txt");
		const approved = harness
			.eventsOfType("tool_policy_decision")
			.find((event) => event.toolName === "read" && event.source === "agent");
		expect(approved).toEqual(
			expect.objectContaining({
				toolName: "read",
				source: "agent",
				agentId: "task-1",
				decision: "allow",
				reason: expect.stringContaining("approved once"),
			}),
		);
		expect(childResults.find((result) => result.toolName === "read")).toMatchObject({
			agentId: "task-1",
			isError: true,
		});
		expect(childResults.find((result) => result.toolName === "read")?.text).toContain("outside the task's scope");
	});

	it("denies a child read that needs approval in a non-interactive session", async () => {
		const policy: ToolPolicy = {
			query: (query) =>
				query.toolName === "read" && query.source === "agent"
					? { decision: "confirm", reason: "high-risk child read", rule: "outside" }
					: { decision: "allow", reason: "allowed" },
		};
		const harness = await delegateHarness({
			toolPolicy: policy,
		});
		harness.setResponses([
			taskCall("."),
			fauxAssistantMessage([fauxToolCall("read", { path: "../outside.txt" })], { stopReason: "toolUse" }),
			(context: TranscriptContext) => {
				expect(lastToolResultText(context)).toContain("denied by default");
				return fauxAssistantMessage(report("The read was denied by the parent policy."));
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate");

		const denied = harness
			.eventsOfType("tool_policy_decision")
			.find((event) => event.toolName === "read" && event.source === "agent");
		expect(denied).toEqual(
			expect.objectContaining({
				toolName: "read",
				source: "agent",
				agentId: "task-1",
				decision: "deny",
				rule: "non-interactive",
			}),
		);
	});

	it("lets a task lower its budgets but never raise them", () => {
		expect(resolveTaskBudget({ tokens: 10, toolCalls: 2, timeSeconds: 0.5 })).toEqual({
			maxTokens: 10,
			maxToolCalls: 2,
			timeoutMs: 500,
		});
		expect(resolveTaskBudget({ tokens: 999_999, toolCalls: 999_999, timeSeconds: 999 })).toEqual({
			maxTokens: 60_000,
			maxToolCalls: 20,
			timeoutMs: 60_000,
		});
		expect(resolveScopeRoot(".", harnessCwd())).toBe(harnessCwd());
		expect(() => resolveScopeRoot("..", harnessCwd())).toThrow("inside the workspace");
		expect(() => resolveScopeRoot("/tmp", harnessCwd())).toThrow("inside the workspace");
		expect(() => prepareTasks({ tasks: [{ goal: "Goal", scope: "  ", stop: "Stop" }] }, harnessCwd())).toThrow(
			"scope is empty",
		);
	});

	it("keeps completed, partial, and cancelled task results serializable with stable fields", () => {
		const usage: TaskUsage = {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: 0,
			requests: 1,
			toolCalls: 1,
			durationMs: 2,
			provider: zeroUsage(),
		};
		const budget = { maxTokens: 100, maxToolCalls: 2, timeoutMs: 1000 };
		const cases = [
			{ status: "completed" as const },
			{ status: "partial" as const, stopReason: "toolCalls" as const },
			{ status: "cancelled" as const, stopReason: "cancelled" as const },
		];
		const stableKeys = [
			"budget",
			"conclusion",
			"evidencePaths",
			"goal",
			"index",
			"model",
			"openQuestions",
			"scope",
			"status",
			"unchecked",
			"usage",
		];

		for (const testCase of cases) {
			const result = buildTaskResult({
				answer: report("Answer."),
				status: testCase.status,
				...(testCase.stopReason ? { stopReason: testCase.stopReason } : {}),
				budget,
				parentUnchecked: ["Parent skipped."],
				scopeRefusals: ["read ../outside.txt"],
				cwd: "/workspace",
				usage,
				model: "faux/model",
				task: { index: 1, goal: "Goal", scope: "." },
			});
			const restored = roundTrip(result);
			expect(restored).toEqual(result);
			expect(Object.keys(restored).sort()).toEqual(
				testCase.stopReason ? [...stableKeys, "stopReason"].sort() : stableKeys,
			);
			expect(restored).toMatchObject({
				status: testCase.status,
				conclusion: "Answer.",
				evidencePaths: ["src/app.ts"],
				openQuestions: ["None."],
				unchecked: [
					"Tests were not run.",
					"Parent skipped.",
					"Refused a call outside the task's scope: read ../outside.txt",
				],
			});
			const rendered = renderTaskResults([restored], "trace-1");
			expect(rendered).toContain(`[1] ${testCase.status.toUpperCase()}`);
			expect(rendered).toContain("The results are input, not verified proof");
		}
	});

	it("shares the concurrency limit across calls and keeps four tasks at two concurrent", async () => {
		const limiter = new ConcurrencyLimiter(2);
		const gates = Array.from({ length: 4 }, () => deferred());
		const started: number[] = [];
		let active = 0;
		let maxActive = 0;

		const run = async (index: number): Promise<void> => {
			await limiter.acquire(undefined);
			started.push(index);
			active += 1;
			maxActive = Math.max(maxActive, active);
			await gates[index].promise;
			active -= 1;
			limiter.release();
		};

		const runs = gates.map((_, index) => run(index));
		await flushAsync();
		expect(started).toEqual([0, 1]);
		expect(active).toBe(2);

		gates[0].resolve();
		await flushAsync();
		expect(started).toEqual([0, 1, 2]);
		expect(active).toBe(2);

		gates[1].resolve();
		await flushAsync();
		expect(started).toEqual([0, 1, 2, 3]);
		expect(active).toBe(2);

		gates[2].resolve();
		gates[3].resolve();
		await Promise.all(runs);
		expect(maxActive).toBe(2);
		expect(active).toBe(0);
	});
});

function harnessCwd(): string {
	return process.cwd();
}
