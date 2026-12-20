/**
 * The `task` tool as an extension: read-only delegates with their own context, budgets, and
 * structured result. Registered inactive; activate it with `--tools`, the `defaultTools` setting,
 * or `setActiveTools()`. While active, the prompt gains the `<delegation>` rules.
 */

import type { StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { createReadOnlyTools } from "../../core/tools/index.ts";
import { delegationSection, TASK_GUIDELINES, TASK_SNIPPET } from "./guidance.ts";
import { DELEGATE_LIMITS, taskReadPaths } from "./limits.ts";
import { renderTaskResults, type TaskResult } from "./report.ts";
import { ConcurrencyLimiter, runDelegateTask } from "./runner.ts";
import { prepareTasks, TASK_PARAMETERS } from "./schema.ts";

const TASK_DESCRIPTION = `Run read-only tasks in separate contexts that return a conclusion, evidence paths, open questions, and unchecked parts. A task reads only inside its declared scope with read, grep, find, and ls; it cannot write, edit, or run commands. Use it for context isolation, truly independent work, or a read-only reviewer, not for one or two files or ordered work. Each task has token, tool-call, and time budgets; a budget or a parent cancellation returns a partial result.`;

export function createDelegateExtension(): ExtensionFactory {
	return (pi) => {
		const limiter = new ConcurrencyLimiter(DELEGATE_LIMITS.maxConcurrent);
		pi.registerTool({
			name: "task",
			label: "task",
			description: TASK_DESCRIPTION,
			promptSnippet: TASK_SNIPPET,
			promptGuidelines: [...TASK_GUIDELINES],
			parameters: TASK_PARAMETERS,
			capabilities: ["read"],
			readPaths: taskReadPaths,
			defaultActive: false,
			execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
				const tasks = prepareTasks(params, ctx.cwd);
				const model = ctx.model;
				if (!model) {
					return {
						content: [{ type: "text", text: "No model is selected, so no task can run." }],
						details: { trace: ctx.sessionManager.getSessionId(), tasks: [] as TaskResult[] },
						isError: true,
					};
				}
				const trace = ctx.sessionManager.getSessionId();
				const streamFn: StreamFn = (requestModel, context, options) =>
					ctx.modelRegistry.streamSimple(requestModel, context, options);
				const tools = createReadOnlyTools(ctx.cwd);
				const thinkingLevel: ThinkingLevel = ctx.thinkingLevel ?? "off";
				const results = await Promise.all(
					tasks.map((task) =>
						runDelegateTask(
							task,
							{
								cwd: ctx.cwd,
								trace,
								model,
								thinkingLevel,
								signal: signal ?? ctx.signal,
								runWithParent: (agent, run, name) => ctx.runWithParent(agent, run, name),
								streamFn,
								tools,
								appendUsage: (record) => pi.appendUsage(record),
							},
							limiter,
						),
					),
				);
				return {
					content: [{ type: "text", text: renderTaskResults(results, trace) }],
					details: { trace, tasks: results },
					isError: results.some((result) => result.status === "failed"),
				};
			},
		});

		pi.on("before_agent_start", (event) => {
			if (pi.getActiveTools().includes("task")) {
				event.systemPromptOptions.sections.delegation = delegationSection();
			} else {
				delete event.systemPromptOptions.sections.delegation;
			}
		});
	};
}

export default createDelegateExtension();
