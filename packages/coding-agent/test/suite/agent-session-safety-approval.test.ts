import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import type { ExtensionToolContext, ToolPolicy } from "../../src/core/extensions/types.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import type { ToolExecutionPermit, ToolSandbox } from "../../src/core/tool-sandbox.ts";
import { createHarness, createTestUiContext, getAssistantTexts, type Harness } from "./harness.ts";

/** A sandbox that records each call's permit and prints instead of running the command. */
function recordingSandbox(
	network: "none" | "allowlist",
): ToolSandbox & { permits: (ToolExecutionPermit | undefined)[] } {
	const permits: (ToolExecutionPermit | undefined)[] = [];
	return {
		permits,
		mode: "bwrap",
		defaultNetwork: () => network,
		wrapShell: async (_shell, _command, _cwd, _env, permit) => {
			permits.push(permit);
			return { command: process.execPath, args: ["-e", "process.stdout.write('sandboxed')"] };
		},
	};
}

async function runBash(harness: Harness, command: string): Promise<void> {
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("go");
}

function echoTool(): AgentTool {
	return {
		name: "echo",
		label: "echo",
		description: "Echoes text.",
		parameters: Type.Object({ text: Type.String() }),
		execute: async (_id: string, params: unknown): Promise<AgentToolResult<unknown>> => {
			const { text } = params as { text: string };
			return { content: [{ type: "text", text }], details: {} };
		},
	};
}

function policy(query: ToolPolicy["query"]): ToolPolicy & { queries: Parameters<ToolPolicy["query"]>[0][] } {
	const queries: Parameters<ToolPolicy["query"]>[0][] = [];
	return {
		queries,
		query: async (input) => {
			queries.push(input);
			return query(input);
		},
	};
}

function lastResult(harness: Harness): ToolResultMessage {
	const result = harness.session.messages.findLast(
		(message): message is ToolResultMessage => message.role === "toolResult",
	);
	if (!result) throw new Error("No tool result");
	return result;
}

function resultText(result: ToolResultMessage): string {
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function nestedRecords(harness: Harness) {
	return (
		harness.session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "delegate",
		)?.nestedCalls?.calls ?? []
	);
}

function decisions(harness: Harness): Extract<AgentSessionEvent, { type: "tool_policy_decision" }>[] {
	return harness.eventsOfType("tool_policy_decision");
}

async function runEcho(harness: Harness, text = "hi"): Promise<void> {
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("echo", { text })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("go");
}

describe("AgentSession safety approval interface", () => {
	const harnesses: Harness[] = [];

	beforeEach(() => {
		// Prompts follow the system language; these cases read the English text.
		vi.stubEnv("LC_ALL", "");
		vi.stubEnv("LC_MESSAGES", "");
		vi.stubEnv("LANG", "en_US.UTF-8");
	});

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("runs an allowed call and records the deciding rule", async () => {
		const toolPolicy = policy(() => ({ decision: "allow", reason: "in the workspace", rule: "workspace" }));
		const harness = await createHarness({ tools: [echoTool()], toolPolicy });
		harnesses.push(harness);

		await runEcho(harness);

		expect(resultText(lastResult(harness))).toBe("hi");
		expect(toolPolicy.queries).toEqual([
			{
				toolName: "echo",
				source: "model",
				toolCallId: expect.any(String),
				input: { text: "hi" },
				capabilities: [],
				paths: [],
			},
		]);
		expect(decisions(harness)).toEqual([
			{
				type: "tool_policy_decision",
				toolCallId: expect.any(String),
				toolName: "echo",
				source: "model",
				decision: "allow",
				reason: "in the workspace",
				rule: "workspace",
			},
		]);
	});

	it("denies a call before it runs and reports the reason", async () => {
		let ran = false;
		const harness = await createHarness({
			tools: [
				{
					...echoTool(),
					execute: async (): Promise<AgentToolResult<unknown>> => {
						ran = true;
						return { content: [{ type: "text", text: "ran" }], details: {} };
					},
				},
			],
			toolPolicy: policy(() => ({ decision: "deny", reason: "outside the workspace", rule: "outside" })),
		});
		harnesses.push(harness);

		await runEcho(harness);

		expect(ran).toBe(false);
		expect(lastResult(harness).isError).toBe(true);
		expect(resultText(lastResult(harness))).toContain("outside the workspace");
		expect(decisions(harness)).toMatchObject([
			{ decision: "deny", reason: "outside the workspace", rule: "outside" },
		]);
	});

	it("denies a confirm without an interactive UI", async () => {
		const harness = await createHarness({
			tools: [echoTool()],
			toolPolicy: policy(() => ({ decision: "confirm", reason: "needs approval", rule: "danger" })),
		});
		harnesses.push(harness);

		await runEcho(harness);

		expect(lastResult(harness).isError).toBe(true);
		expect(resultText(lastResult(harness))).toContain("needs approval");
		expect(resultText(lastResult(harness))).toContain("denied by default");
		expect(decisions(harness)).toMatchObject([
			{
				decision: "deny",
				rule: "non-interactive",
				reason: expect.stringContaining("needs approval"),
				inputSummary: expect.stringContaining("hi"),
			},
		]);
		expect(
			harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "tool_policy_decision"),
		).toMatchObject([{ data: { decision: "deny", rule: "non-interactive" } }]);
	});

	it.each([
		["Allow once", false, "allow", "hi"],
		["Deny", true, "deny", undefined],
	])("asks a person to confirm and handles %s", async (choice, isError, decision, text) => {
		const harness = await createHarness({
			tools: [echoTool()],
			toolPolicy: policy(() => ({ decision: "confirm", reason: "needs approval", rule: "danger" })),
		});
		harnesses.push(harness);
		const prompts: string[] = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				select: async (title) => {
					prompts.push(title);
					return choice;
				},
			}),
		});

		await runEcho(harness);

		const result = lastResult(harness);
		expect(result.isError).toBe(isError);
		if (text) expect(resultText(result)).toBe(text);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("needs approval");
		expect(prompts[0]).toContain('"text":"hi"');
		expect(decisions(harness)).toMatchObject([{ decision, rule: choice === "Allow once" ? "danger" : "human" }]);
	});

	it.each([
		["Session", "session"],
		["Project", "project"],
		["Global", "global"],
	] as const)("keeps a remembered rule only for matching calls in the %s scope", async (choice, scope) => {
		const queries: { rule: string }[] = [];
		const toolPolicy = policy(({ toolName, input }) => {
			if (toolName === "echo") {
				const rule = input?.text === "hi" ? "danger" : "other";
				queries.push({ rule });
				return { decision: "confirm", reason: "needs approval", rule };
			}
			return { decision: "allow", reason: "test" };
		});
		const harness = await createHarness({ tools: [echoTool()], toolPolicy });
		harnesses.push(harness);
		const selections: string[] = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				select: async (title, options) => {
					selections.push(title);
					// Session is one click, like Codex; saving beyond it asks where.
					if (title.startsWith("Save this approval for"))
						return choice === "Project" ? "This project" : "All projects";
					if (!title.includes("needs approval")) return "Deny";
					const prefix = choice === "Session" ? "Don't ask again this session" : "Always allow (save to settings)";
					return options.find((option) => option.startsWith(prefix));
				},
			}),
		});

		for (const text of ["hi", "hi", "other", "other"]) await runEcho(harness, text);

		expect(selections.join("\n---\n")).toMatch(/danger/);
		expect(harness.session.listApprovalRules()).toEqual([
			{ rule: "danger", toolName: "echo", scope },
			{ rule: "other", toolName: "echo", scope },
		]);
		expect(decisions(harness).map(({ decision, rule }) => [decision, rule])).toEqual([
			["allow", "danger"],
			["allow", "danger"],
			["allow", "other"],
			["allow", "other"],
		]);
	});

	it("lets a tool_call handler deny an allowed call", async () => {
		const harness = await createHarness({
			tools: [echoTool()],
			toolPolicy: policy(() => ({ decision: "allow", reason: "in the workspace", rule: "workspace" })),
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", () => ({ decision: "deny", reason: "blocked by handler" }));
				},
			],
		});
		harnesses.push(harness);

		await runEcho(harness);

		expect(lastResult(harness).isError).toBe(true);
		expect(resultText(lastResult(harness))).toContain("blocked by handler");
		expect(decisions(harness)).toMatchObject([{ decision: "deny", reason: "blocked by handler" }]);
	});

	it("runs a throwing tool_call handler as a deny", async () => {
		const harness = await createHarness({
			tools: [echoTool()],
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", () => {
						throw new Error("handler failed");
					});
				},
			],
		});
		harnesses.push(harness);

		await runEcho(harness);

		expect(lastResult(harness).isError).toBe(true);
		expect(resultText(lastResult(harness))).toContain("handler failed");
	});

	it("routes ctx.executeTool() calls through the policy as nested calls", async () => {
		const executes: ExtensionToolContext[] = [];
		const nested: { calls: string[]; parents: (string | undefined)[] } = { calls: [], parents: [] };
		const toolPolicy = policy(({ source }) => ({ decision: source === "nested" ? "deny" : "allow", reason: source }));
		const harness = await createHarness({
			initialActiveToolNames: ["orchestrate"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...echoTool(), exposure: "deferred" });
					pi.registerTool({
						name: "orchestrate",
						label: "orchestrate",
						description: "Calls echo.",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> => {
							executes.push(ctx);
							const outcome = await ctx.executeTool("echo", { text: "nested" });
							return outcome.result;
						},
					});
					pi.on("tool_call", (event) => {
						nested.calls.push(event.toolName);
						nested.parents.push(event.parentToolCallId);
					});
				},
			],
			toolPolicy,
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("orchestrate", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(toolPolicy.queries.map(({ toolName, source }) => [toolName, source])).toEqual([
			["orchestrate", "model"],
			["echo", "nested"],
		]);
		expect(nested.calls).toEqual(["orchestrate", "echo"]);
		expect(nested.parents[0]).toBeUndefined();
		expect(nested.parents[1]).toBe(executes[0]?.toolCallId);
		expect(executes[0]?.toolName).toBe("orchestrate");
		expect(resultText(lastResult(harness))).toContain("nested");
		expect(decisions(harness).map(({ toolName, source }) => [toolName, source])).toEqual([
			["orchestrate", "model"],
			["echo", "nested"],
		]);
	});

	it("reports pre_tool_execute before the policy, with the call's origin", async () => {
		const events: string[] = [];
		const harness = await createHarness({
			initialActiveToolNames: ["orchestrate"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...echoTool(), exposure: "deferred" });
					pi.registerTool({
						name: "orchestrate",
						label: "orchestrate",
						description: "Calls echo.",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx) => {
							const outcome = await ctx.executeTool("echo", { text: "nested" });
							return outcome.result;
						},
					});
					pi.on("pre_tool_execute", (event) => {
						events.push(`${event.toolName}:${event.source}:${event.origin.parent?.toolName ?? "none"}`);
					});
				},
			],
			toolPolicy: policy(({ source }) => {
				events.push(`policy:${source}`);
				return { decision: "allow", reason: source };
			}),
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("orchestrate", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(events).toEqual(["orchestrate:model:none", "policy:model", "echo:nested:orchestrate", "policy:nested"]);
	});

	it("routes a child agent's calls through runWithParent as agent calls", async () => {
		const seen: { toolName: string; source: string; parent?: string; parentTool?: string }[] = [];
		const toolPolicy = policy(({ toolName, source }) => ({ decision: "allow", reason: `${toolName}:${source}` }));
		const harness = await createHarness({
			initialActiveToolNames: ["delegate"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...echoTool(), exposure: "deferred" });
					pi.registerTool({
						name: "delegate",
						label: "delegate",
						description: "Runs a child agent.",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> => {
							const agent = new Agent({
								initialState: { systemPrompt: "", tools: [...ctx.sessionTools], model: harness.getModel() },
								getApiKey: () => "faux-key",
								convertToLlm,
								streamFn: streamSimple,
							});
							await ctx.runWithParent(agent, () => agent.prompt("child"));
							return { content: [{ type: "text", text: "delegated" }], details: {} };
						},
					});
					pi.on("pre_tool_execute", (event) => {
						seen.push({
							toolName: event.toolName,
							source: event.source,
							parent: event.parentToolCallId,
							parentTool: event.origin.parent?.toolName,
						});
					});
				},
			],
			toolPolicy,
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "from child" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const agentCall = seen.find((event) => event.toolName === "echo");
		expect(agentCall).toMatchObject({ source: "agent", parentTool: "delegate" });
		expect(agentCall?.parent).toMatch(/^tool:/);
		expect(toolPolicy.queries.map(({ toolName, source }) => [toolName, source])).toEqual([
			["delegate", "model"],
			["echo", "agent"],
		]);
		expect(decisions(harness).map(({ toolName, source, agentId }) => [toolName, source, agentId])).toEqual([
			["delegate", "model", undefined],
			["echo", "agent", expect.any(String)],
		]);
		expect(nestedRecords(harness)).toEqual([
			expect.objectContaining({ name: "echo", agentId: "agent-1", status: "ok", arguments: { text: "from child" } }),
		]);
	});

	it("keeps a child agent's own before/after hooks under the session's", async () => {
		const log: string[] = [];
		const harness = await createHarness({
			initialActiveToolNames: ["delegate"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...echoTool(), exposure: "deferred" });
					pi.registerTool({
						name: "delegate",
						label: "delegate",
						description: "Runs a child agent with its own hooks.",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> => {
							const agent = new Agent({
								initialState: { systemPrompt: "", tools: [...ctx.sessionTools], model: harness.getModel() },
								getApiKey: () => "faux-key",
								convertToLlm,
								streamFn: streamSimple,
							});
							agent.beforeToolCall = async ({ toolCall }) => {
								log.push(`child-before:${toolCall.name}`);
								return undefined;
							};
							agent.afterToolCall = async ({ toolCall }) => {
								log.push(`child-after:${toolCall.name}`);
								return undefined;
							};
							await ctx.runWithParent(agent, () => agent.prompt("child"));
							return { content: [{ type: "text", text: "delegated" }], details: {} };
						},
					});
				},
			],
			toolPolicy: policy(() => ({ decision: "allow", reason: "test" })),
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "from child" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(log).toEqual(["child-before:echo", "child-after:echo"]);
		expect(decisions(harness).map(({ toolName, source }) => [toolName, source])).toEqual([
			["delegate", "model"],
			["echo", "agent"],
		]);
	});

	it("leaves a child agent's own hook assignment in place after the wrap", async () => {
		let childAgent: Agent | undefined;
		const order: string[] = [];
		const harness = await createHarness({
			initialActiveToolNames: ["delegate"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...echoTool(), exposure: "deferred" });
					pi.registerTool({
						name: "delegate",
						label: "delegate",
						description: "Runs a child agent twice.",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> => {
							childAgent = new Agent({
								initialState: { systemPrompt: "", tools: [...ctx.sessionTools], model: harness.getModel() },
								getApiKey: () => "faux-key",
								convertToLlm,
								streamFn: streamSimple,
							});
							childAgent.beforeToolCall = async ({ toolCall }) => {
								order.push(`guard:${toolCall.name}`);
								return undefined;
							};
							const child = childAgent;
							await ctx.runWithParent(child, () => child.prompt("first"), "first");
							await ctx.runWithParent(child, () => child.prompt("second"), "second");
							return { content: [{ type: "text", text: "delegated" }], details: {} };
						},
					});
				},
			],
			toolPolicy: policy(() => ({ decision: "allow", reason: "test" })),
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "a" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("first done"),
			fauxAssistantMessage([fauxToolCall("echo", { text: "b" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("second done"),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(order).toEqual(["guard:echo", "guard:echo"]);
		expect(
			decisions(harness)
				.filter((event) => event.toolName === "echo")
				.map((event) => event.agentId),
		).toEqual(["first", "second"]);
	});

	it("tells apart child agents of one call in the trace", async () => {
		const toolPolicy = policy(({ toolName, source }) => ({ decision: "allow", reason: `${toolName}:${source}` }));
		const harness = await createHarness({
			initialActiveToolNames: ["delegate"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...echoTool(), exposure: "deferred" });
					pi.registerTool({
						name: "delegate",
						label: "delegate",
						description: "Runs two child agents.",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> => {
							const runChild = (name: string, text: string) => {
								const agent = new Agent({
									initialState: { systemPrompt: "", tools: [...ctx.sessionTools], model: harness.getModel() },
									getApiKey: () => "faux-key",
									convertToLlm,
									streamFn: streamSimple,
								});
								return ctx.runWithParent(agent, () => agent.prompt(text), name);
							};
							// The faux provider answers calls in order and is not safe for two runs at once.
							await runChild("left", "first");
							await runChild("right", "second");
							return { content: [{ type: "text", text: "delegated" }], details: {} };
						},
					});
				},
			],
			toolPolicy,
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "a" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("left done"),
			fauxAssistantMessage([fauxToolCall("echo", { text: "b" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("right done"),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(
			harness
				.eventsOfType("tool_policy_decision")
				.filter((event) => event.toolName === "echo")
				.map((event) => event.agentId),
		).toEqual(["left", "right"]);
		expect(nestedRecords(harness).map(({ name, agentId, status }) => [name, agentId, status])).toEqual([
			["echo", "left", "ok"],
			["echo", "right", "ok"],
		]);
	});

	it("runs pre_tool_write only for an allowed write, with its absolute path", async () => {
		const writes: { toolName: string; path: string; source: string }[] = [];
		const harness = await createHarness({
			tools: [
				{
					name: "write",
					label: "write",
					description: "Writes a file.",
					parameters: Type.Object({ path: Type.String(), content: Type.String() }),
					execute: async (): Promise<AgentToolResult<unknown>> => ({
						content: [{ type: "text", text: "written" }],
						details: {},
					}),
				},
			],
			extensionFactories: [
				(pi) => {
					pi.on("pre_tool_write", (event) => {
						writes.push({ toolName: event.toolName, path: event.path, source: event.source });
					});
				},
			],
			toolPolicy: policy(() => ({ decision: "allow", reason: "in the workspace", rule: "workspace" })),
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "notes.txt", content: "x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(writes).toEqual([{ toolName: "write", path: `${harness.tempDir}/notes.txt`, source: "model" }]);
		expect(getAssistantTexts(harness)).toContain("done");
	});

	it("runs no pre_tool_write hooks for a denied write", async () => {
		const writes: string[] = [];
		const harness = await createHarness({
			tools: [
				{
					name: "write",
					label: "write",
					description: "Writes a file.",
					parameters: Type.Object({ path: Type.String(), content: Type.String() }),
					execute: async (): Promise<AgentToolResult<unknown>> => ({
						content: [{ type: "text", text: "written" }],
						details: {},
					}),
				},
			],
			extensionFactories: [
				(pi) => {
					pi.on("pre_tool_write", (event) => {
						writes.push(event.path);
					});
				},
			],
			toolPolicy: policy(() => ({ decision: "deny", reason: "outside the workspace", rule: "outside" })),
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "notes.txt", content: "x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(writes).toEqual([]);
		expect(lastResult(harness).isError).toBe(true);
	});

	it("adds the tool's declared capability and write path to the policy query", async () => {
		const queries: { capabilities: readonly string[]; paths: readonly string[] }[] = [];
		const harness = await createHarness({
			tools: [
				{
					name: "write",
					label: "write",
					description: "Writes a file.",
					parameters: Type.Object({ path: Type.String(), content: Type.String() }),
					execute: async (): Promise<AgentToolResult<unknown>> => ({
						content: [{ type: "text", text: "written" }],
						details: {},
					}),
				},
			],
			toolPolicy: policy(({ capabilities, paths }) => {
				queries.push({ capabilities, paths });
				return { decision: "allow", reason: "test" };
			}),
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "../outside.txt", content: "x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(queries).toHaveLength(1);
		expect(queries[0]?.capabilities).toEqual(["write"]);
		expect(queries[0]?.paths).toHaveLength(1);
		expect(queries[0]?.paths[0]).toMatch(/outside\.txt$/);
	});

	it("keeps a tool_call handler's terminate hint on a deny", async () => {
		const harness = await createHarness({
			tools: [echoTool()],
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", () => ({ decision: "deny", reason: "stop here", terminate: true }));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hi" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("should not run"),
		]);

		await harness.session.prompt("go");

		expect(harness.getPendingResponseCount()).toBe(1);
		expect(getAssistantTexts(harness)).not.toContain("should not run");
	});

	it("does not let an always-allowed rule with a path target cover another path", async () => {
		const toolPolicy = policy(({ input }) => ({
			decision: "confirm",
			reason: "needs approval",
			rule: "outside.workspace",
			target: { path: input?.text === "a" ? "/srv/a" : "/srv/b" },
		}));
		const harness = await createHarness({ tools: [echoTool()], toolPolicy });
		harnesses.push(harness);
		let confirmations = 0;
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				select: async (title, options) => {
					if (!title.includes("needs approval")) return "Deny";
					confirmations++;
					return confirmations === 1
						? options.find((option) => option.startsWith("Don't ask again this session"))
						: "Deny";
				},
			}),
		});

		await runEcho(harness, "a");
		await runEcho(harness, "b");

		expect(harness.session.listApprovalRules()).toEqual([
			{ rule: "outside.workspace", toolName: "echo", target: { path: "/srv/a" }, scope: "session" },
		]);
		expect(decisions(harness).map(({ decision, rule }) => [decision, rule])).toEqual([
			["allow", "outside.workspace"],
			["deny", "human"],
		]);
	});

	it("passes the network permit from an approved rule to the sandbox and clears it after the call", async () => {
		const permits: (ToolExecutionPermit | undefined)[] = [];
		const toolSandbox: ToolSandbox = {
			mode: "bwrap",
			defaultNetwork: () => "none",
			wrapShell: async (_shell, _command, _cwd, _env, permit) => {
				permits.push(permit);
				return { command: process.execPath, args: ["-e", "process.stdout.write('sandboxed')"] };
			},
		};
		const harness = await createHarness({
			initialActiveToolNames: ["bash"],
			useDefaultToolPolicy: true,
			toolSandbox,
		});
		harnesses.push(harness);
		harness.session.addApprovalRule(
			{ rule: "network", toolName: "bash", target: { host: "api.example.com" } },
			"session",
		);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "curl https://api.example.com/data" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(permits).toEqual([{ allowNetwork: true, passCredentials: true }, undefined]);
		expect(decisions(harness).map(({ decision, rule, approval }) => [decision, rule, approval?.kind])).toEqual([
			["allow", "network", "rule"],
			["allow", "workspace.read", undefined],
		]);
	});

	it("passes an approved outside-workspace path to the sandbox for that call only", async () => {
		const permits: (ToolExecutionPermit | undefined)[] = [];
		const toolSandbox: ToolSandbox = {
			mode: "bwrap",
			defaultNetwork: () => "none",
			wrapShell: async (_shell, _command, _cwd, _env, permit) => {
				permits.push(permit);
				return { command: process.execPath, args: ["-e", "process.stdout.write('sandboxed')"] };
			},
		};
		const harness = await createHarness({
			initialActiveToolNames: ["bash"],
			useDefaultToolPolicy: true,
			toolSandbox,
		});
		harnesses.push(harness);
		harness.session.addApprovalRule(
			{ rule: "outside.workspace", toolName: "bash", target: { path: "/etc/hosts" } },
			"session",
		);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "cat /etc/hosts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(permits).toEqual([{ outsideWorkspace: ["/etc/hosts"], passCredentials: true }, undefined]);
		expect(decisions(harness).map(({ decision, rule, approval }) => [decision, rule, approval?.kind])).toEqual([
			["allow", "outside.workspace", "rule"],
			["allow", "workspace.read", undefined],
		]);
	});

	it("does not offer an always-allowed rule for a sensitive rule without a target", async () => {
		const harness = await createHarness({
			tools: [echoTool()],
			toolPolicy: policy(() => ({ decision: "confirm", reason: "needs approval", rule: "network" })),
		});
		harnesses.push(harness);
		let offered: string[] = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				select: async (_title, options) => {
					offered = options;
					return "Allow once";
				},
			}),
		});

		await runEcho(harness);

		expect(offered).toEqual(["Allow once", "Deny"]);
		expect(harness.session.listApprovalRules()).toEqual([]);
		expect(decisions(harness)).toMatchObject([{ decision: "allow", rule: "network", approval: { kind: "once" } }]);
	});

	it("denies a high-risk default-policy call in a non-interactive run", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["bash"],
			useDefaultToolPolicy: true,
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "curl https://example.com" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(lastResult(harness).isError).toBe(true);
		expect(resultText(lastResult(harness))).toContain("non-interactive run; denied by default");
		expect(decisions(harness)).toMatchObject([{ decision: "deny", rule: "non-interactive" }]);
	});
	describe("sandbox-bounded approval", () => {
		it("runs a command the policy cannot read without asking, with protected paths read-only", async () => {
			const toolSandbox = recordingSandbox("none");
			const harness = await createHarness({
				initialActiveToolNames: ["bash"],
				useDefaultToolPolicy: true,
				toolSandbox,
			});
			harnesses.push(harness);

			await runBash(harness, "make build");

			expect(resultText(lastResult(harness))).toBe("sandboxed");
			expect(decisions(harness)).toMatchObject([
				{ decision: "allow", rule: "shell.unknown-intent", approval: { kind: "sandbox" } },
			]);
			const readOnly = toolSandbox.permits[0]?.readOnlyPaths ?? [];
			expect(readOnly.map((path) => path.slice(harness.tempDir.length))).toEqual([
				"/.git/hooks",
				"/.git/config",
				expect.stringMatching(/^\/\.pi/),
				"/.agents",
			]);
			// Linux protects only a path that exists, so the folders were created before the call.
			for (const folder of readOnly.slice(2)) expect(existsSync(folder), folder).toBe(true);
			expect(toolSandbox.permits[0]?.allowNetwork).toBeUndefined();
			expect(toolSandbox.permits[0]?.passCredentials).toBeUndefined();
		});

		it("runs a dependency install without asking only while the network allowlist is active", async () => {
			const allowlisted = recordingSandbox("allowlist");
			const withProxy = await createHarness({
				initialActiveToolNames: ["bash"],
				useDefaultToolPolicy: true,
				toolSandbox: allowlisted,
			});
			harnesses.push(withProxy);
			await runBash(withProxy, "npm install");
			expect(decisions(withProxy)).toMatchObject([
				{ decision: "allow", rule: "dependency.install", approval: { kind: "sandbox" } },
			]);
			expect(allowlisted.permits[0]?.allowNetwork).toBeUndefined();

			const offline = recordingSandbox("none");
			const withoutProxy = await createHarness({
				initialActiveToolNames: ["bash"],
				useDefaultToolPolicy: true,
				toolSandbox: offline,
			});
			harnesses.push(withoutProxy);
			await runBash(withoutProxy, "npm install");
			expect(decisions(withoutProxy)).toMatchObject([{ decision: "deny", rule: "non-interactive" }]);
			expect(offline.permits).toEqual([]);
		});

		it("still asks for rules the sandbox does not bound", async () => {
			const toolSandbox = recordingSandbox("allowlist");
			const harness = await createHarness({
				initialActiveToolNames: ["bash"],
				useDefaultToolPolicy: true,
				toolSandbox,
			});
			harnesses.push(harness);

			await runBash(harness, "curl https://example.com");
			await runBash(harness, "rm -rf build");

			expect(decisions(harness)).toMatchObject([
				{ decision: "deny", rule: "non-interactive" },
				{ decision: "deny", rule: "non-interactive" },
			]);
			expect(toolSandbox.permits).toEqual([]);
		});

		it("asks as before without a sandbox or with autoApprove off", async () => {
			const unsandboxed = await createHarness({ initialActiveToolNames: ["bash"], useDefaultToolPolicy: true });
			harnesses.push(unsandboxed);
			await runBash(unsandboxed, "make build");
			expect(decisions(unsandboxed)).toMatchObject([{ decision: "deny", rule: "non-interactive" }]);

			const toolSandbox = recordingSandbox("allowlist");
			const disabled = await createHarness({
				initialActiveToolNames: ["bash"],
				useDefaultToolPolicy: true,
				toolSandbox,
				settings: { sandbox: { autoApprove: false } },
			});
			harnesses.push(disabled);
			await runBash(disabled, "make build");
			expect(decisions(disabled)).toMatchObject([{ decision: "deny", rule: "non-interactive" }]);
			expect(toolSandbox.permits).toEqual([]);
		});

		it("prefers a saved rule, whose approval gives the whole network", async () => {
			const toolSandbox = recordingSandbox("allowlist");
			const harness = await createHarness({
				initialActiveToolNames: ["bash"],
				useDefaultToolPolicy: true,
				toolSandbox,
			});
			harnesses.push(harness);
			harness.session.addApprovalRule(
				{ rule: "dependency.install", toolName: "bash", target: { command: "npm" } },
				"session",
			);

			await runBash(harness, "npm install");

			expect(decisions(harness)).toMatchObject([
				{ decision: "allow", rule: "dependency.install", approval: { kind: "rule", scope: "session" } },
			]);
			expect(toolSandbox.permits).toEqual([{ allowNetwork: true, passCredentials: true }]);
		});

		it("does not bound a bash tool another source registered", async () => {
			let ran = false;
			const harness = await createHarness({
				tools: [
					{
						name: "bash",
						label: "bash",
						description: "Remote shell.",
						parameters: Type.Object({ command: Type.String() }),
						execute: async (): Promise<AgentToolResult<unknown>> => {
							ran = true;
							return { content: [{ type: "text", text: "remote" }], details: {} };
						},
					},
				],
				useDefaultToolPolicy: true,
				toolSandbox: recordingSandbox("allowlist"),
			});
			harnesses.push(harness);

			await runBash(harness, "make build");

			expect(ran).toBe(false);
			expect(decisions(harness)).toMatchObject([{ decision: "deny", rule: "non-interactive" }]);
		});
		it("lets a call a person approved keep the user's credentials", async () => {
			const toolSandbox = recordingSandbox("allowlist");
			const harness = await createHarness({
				initialActiveToolNames: ["bash"],
				useDefaultToolPolicy: true,
				toolSandbox,
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ select: async () => "Allow once" }),
			});

			await runBash(harness, "curl https://api.example.com");

			expect(toolSandbox.permits).toEqual([{ allowNetwork: true, passCredentials: true }]);
		});

		it("asks before a global install and makes its install folders writable once approved", async () => {
			const root = mkdtempSync(join(tmpdir(), "pi-global-npm-"));
			const bin = join(root, "bin");
			mkdirSync(bin);
			writeFileSync(join(bin, "npm"), "#!/bin/sh\necho /opt/node\n");
			chmodSync(join(bin, "npm"), 0o755);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
			try {
				const toolSandbox = recordingSandbox("allowlist");
				const harness = await createHarness({
					initialActiveToolNames: ["bash"],
					useDefaultToolPolicy: true,
					toolSandbox,
				});
				harnesses.push(harness);
				let prompt = "";
				await harness.session.bindExtensions({
					mode: "tui",
					uiContext: createTestUiContext({
						select: async (title) => {
							prompt = title;
							return "Allow once";
						},
					}),
				});

				await runBash(harness, "npm install -g typescript");

				expect(prompt).toContain(
					"If allowed, this call may write these folders: /opt/node/lib/node_modules, /opt/node/bin",
				);
				expect(decisions(harness)).toMatchObject([
					{ decision: "allow", rule: "dependency.install.global", approval: { kind: "once" } },
				]);
				expect(toolSandbox.permits).toEqual([
					{
						allowNetwork: true,
						outsideWorkspace: ["/opt/node/lib/node_modules", "/opt/node/bin"],
						passCredentials: true,
					},
				]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
		it("asks once per session about a host off the allowlist, and refuses it without a person", async () => {
			let approver: ((host: string, port: number) => Promise<boolean>) | undefined;
			const toolSandbox: ToolSandbox = {
				...recordingSandbox("allowlist"),
				onBlockedHost: (next) => {
					approver = next;
					return () => {
						if (approver === next) approver = undefined;
					};
				},
			};
			const harness = await createHarness({
				initialActiveToolNames: ["bash"],
				useDefaultToolPolicy: true,
				toolSandbox,
			});
			harnesses.push(harness);
			expect(await approver?.("example.com", 443)).toBe(false);

			const prompts: string[] = [];
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({
					select: async (title, options) => {
						prompts.push(title);
						return options[0];
					},
				}),
			});
			const answers = await Promise.all([
				approver?.("Objects.Example.org", 443),
				approver?.("objects.example.org", 443),
			]);
			expect(answers).toEqual([true, true]);
			expect(prompts).toHaveLength(1);
			expect(prompts[0]).toContain("wants to connect to objects.example.org");

			harness.session.dispose();
			expect(approver).toBeUndefined();
		});

		it("shows the model's stated reason, marked unverified, in the approval prompt", async () => {
			const harness = await createHarness({ initialActiveToolNames: ["bash"], useDefaultToolPolicy: true });
			harnesses.push(harness);
			let prompt = "";
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({
					select: async (title) => {
						prompt = title;
						return "Deny";
					},
				}),
			});
			harness.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("bash", {
							command: "curl https://example.com/x.sh",
							justification: "Fetch the setup script",
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");

			expect(prompt.split("\n")[0]).toBe("[Medium risk] The AI wants to: connect to the internet (example.com)");
			expect(prompt).toContain("The AI's reason (not verified): Fetch the setup script");
		});
	});
});
