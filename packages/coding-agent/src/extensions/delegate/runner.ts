/**
 * Runs the tasks of one `task` call: a session-wide concurrency limit, one child session per task,
 * and the structured result plus the parent usage entry each task leaves behind.
 */

import type { Agent, AgentTool, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { UsageRecord } from "../../core/extensions/types.ts";
import { resolveScopeRoot, resolveTaskBudget } from "./limits.ts";
import { buildTaskResult, type TaskResult, zeroUsage } from "./report.ts";
import type { DelegateTask } from "./schema.ts";
import { DelegateSession } from "./session.ts";

export interface DelegateRunContext {
	cwd: string;
	trace: string;
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	signal: AbortSignal | undefined;
	runWithParent: <T>(agent: Agent, run: () => Promise<T>, name?: string) => Promise<T>;
	streamFn: StreamFn;
	/** The four read-only tools every task gets. */
	tools: AgentTool[];
	appendUsage: (record: UsageRecord) => void;
}

interface Waiter {
	resolve: () => void;
	signal: AbortSignal | undefined;
	onAbort: (() => void) | undefined;
}

/** A session-wide limit on running tasks; a waiter leaves the queue when its parent aborts. */
export class ConcurrencyLimiter {
	private available: number;
	private readonly queue: Waiter[] = [];

	constructor(limit: number) {
		this.available = limit;
	}

	async acquire(signal: AbortSignal | undefined): Promise<void> {
		if (signal?.aborted) throw new Error("cancelled with the parent");
		if (this.available > 0) {
			this.available -= 1;
			return;
		}
		return new Promise((resolve, reject) => {
			const waiter: Waiter = { resolve, signal, onAbort: undefined };
			if (signal) {
				waiter.onAbort = () => {
					const index = this.queue.indexOf(waiter);
					if (index >= 0) this.queue.splice(index, 1);
					reject(new Error("cancelled with the parent"));
				};
				signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
			this.queue.push(waiter);
		});
	}

	release(): void {
		const waiter = this.queue.shift();
		if (!waiter) {
			this.available += 1;
			return;
		}
		if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
		waiter.resolve();
	}
}

/**
 * Run one task under the shared limiter. A task cancelled while waiting for a slot still returns
 * a structured `cancelled` result, with no usage.
 */
export async function runDelegateTask(
	task: DelegateTask,
	context: DelegateRunContext,
	limiter: ConcurrencyLimiter,
): Promise<TaskResult> {
	const budget = resolveTaskBudget(task);
	const scopeRoot = resolveScopeRoot(task.scope, context.cwd);
	const model = `${context.model.provider}/${context.model.id}`;
	let acquired = false;
	try {
		await limiter.acquire(context.signal);
		acquired = true;
		if (context.signal?.aborted) return cancelledResult(task, budget, context, model);

		const session = new DelegateSession({
			task,
			taskId: `task-${task.index}`,
			budget,
			scopeRoot,
			workspace: context.cwd,
			trace: context.trace,
			model: context.model,
			thinkingLevel: context.thinkingLevel,
			tools: context.tools,
			signal: context.signal,
			runWithParent: context.runWithParent,
			streamFn: context.streamFn,
		});
		const run = await session.run();
		const result = buildTaskResult({
			answer: run.answer,
			status: run.status,
			...(run.stopReason ? { stopReason: run.stopReason } : {}),
			...(run.error ? { error: run.error } : {}),
			budget,
			parentUnchecked: task.unchecked,
			scopeRefusals: run.scopeRefusals,
			cwd: context.cwd,
			usage: run.usage,
			model,
			task,
		});
		if (run.usage.requests > 0) {
			context.appendUsage({
				kind: "subagent",
				provider: context.model.provider,
				model: context.model.id,
				usage: run.usage.provider,
				note: `trace ${context.trace} task ${task.index} ${run.status}`,
			});
		}
		return result;
	} catch (error) {
		if (context.signal?.aborted) return cancelledResult(task, budget, context, model);
		return resultFor(task, budget, context, model, "failed", error instanceof Error ? error.message : String(error));
	} finally {
		if (acquired) limiter.release();
	}
}

function cancelledResult(
	task: DelegateTask,
	budget: ReturnType<typeof resolveTaskBudget>,
	context: DelegateRunContext,
	model: string,
): TaskResult {
	return resultFor(task, budget, context, model, "cancelled", undefined);
}

function resultFor(
	task: DelegateTask,
	budget: ReturnType<typeof resolveTaskBudget>,
	context: DelegateRunContext,
	model: string,
	status: "cancelled" | "failed",
	error: string | undefined,
): TaskResult {
	return buildTaskResult({
		answer: undefined,
		status,
		stopReason: status === "cancelled" ? "cancelled" : "error",
		...(error ? { error } : {}),
		budget,
		parentUnchecked: task.unchecked,
		scopeRefusals: [],
		cwd: context.cwd,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: 0,
			requests: 0,
			toolCalls: 0,
			durationMs: 0,
			provider: zeroUsage(),
		},
		model,
		task,
	});
}
