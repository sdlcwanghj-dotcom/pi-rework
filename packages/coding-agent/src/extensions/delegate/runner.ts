/**
 * Runs the tasks of one `task` call: a session-wide concurrency limit, one child session per task (in a
 * worktree of its own for a writable task), and the structured result plus the parent usage entry each
 * task leaves behind.
 */

import type { Agent, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import type { RunWithParentOptions, UsageRecord } from "../../core/extensions/types.ts";
import { lowestCost, resolveScopeRoot, resolveTaskBudget, type TaskBudget } from "./limits.ts";
import type { TaskModel, TaskTier } from "./models.ts";
import { buildTaskResult, type StopReason, type TaskResult, zeroUsage } from "./report.ts";
import type { DelegateTask } from "./schema.ts";
import { type DelegateRetry, DelegateSession } from "./session.ts";
import {
	collectTaskChanges,
	createTaskWorktree,
	removeTaskWorktree,
	type TaskChanges,
	type TaskWorktree,
} from "./worktree.ts";

export interface DelegateRunContext {
	cwd: string;
	trace: string;
	/** The model and thinking level of a tier, chosen from the parent's model and the settings. */
	chooseModel: (tier: TaskTier) => TaskModel;
	/** The `delegate.maxCostPerTask` setting; undefined is no limit. */
	taskCostLimit: number | undefined;
	/** What the session's delegate cost limit has left now; undefined is no limit. */
	sessionCostLeft: () => number | undefined;
	signal: AbortSignal | undefined;
	runWithParent: <T>(agent: Agent, run: () => Promise<T>, name?: string, options?: RunWithParentOptions) => Promise<T>;
	streamFn: StreamFn;
	/** The parent session's retry settings for transient provider errors. */
	retry: DelegateRetry;
	/** The four read-only tools every task gets. */
	tools: AgentTool[];
	/** The session's read-only shell, where the platform has a sandbox. */
	shell: AgentTool | undefined;
	/** The reading tools plus write and edit, rooted in a worktree task's workspace. */
	writableTools: (workspace: string) => AgentTool[];
	/** The session's shell for a worktree task's workspace, where the platform has a sandbox. */
	worktreeShell: (workspace: string) => AgentTool | undefined;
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
	const chosen = context.chooseModel(task.tier);
	const scopeRoot = resolveScopeRoot(task.scope, context.cwd);
	const shown: ShownModel = {
		model: `${chosen.model.provider}/${chosen.model.id}`,
		tier: task.tier,
		...(chosen.note ? { note: chosen.note } : {}),
	};
	let budget = resolveTaskBudget(task, context.taskCostLimit);
	let acquired = false;
	let worktree: TaskWorktree | undefined;
	let changes: TaskChanges | undefined;
	try {
		await limiter.acquire(context.signal);
		acquired = true;
		if (context.signal?.aborted) return cancelledResult(task, budget, context, shown);
		// Read once the slot is free: tasks that finished while this one waited have spent their share.
		const left = context.sessionCostLeft();
		if (left !== undefined && left <= 0) {
			return resultFor(
				task,
				budget,
				context,
				shown,
				"failed",
				"cost",
				"the session's delegate cost limit is used up",
			);
		}
		budget = resolveTaskBudget(task, lowestCost(context.taskCostLimit, left));

		if (task.mode === "worktree") worktree = await openWorktree(context);
		const root = worktree?.workspace ?? context.cwd;
		const session = new DelegateSession({
			task,
			taskId: `task-${task.index}`,
			budget,
			scopeRoot: worktree === undefined ? scopeRoot : resolveScopeRoot(task.scope, root),
			workspace: root,
			trace: context.trace,
			model: chosen.model,
			thinkingLevel: chosen.thinkingLevel,
			tools: worktree === undefined ? context.tools : context.writableTools(root),
			shell: worktree === undefined ? context.shell : context.worktreeShell(root),
			mode: task.mode,
			signal: context.signal,
			runWithParent:
				worktree === undefined
					? context.runWithParent
					: (agent, run, name) => context.runWithParent(agent, run, name, { worktree: root }),
			streamFn: context.streamFn,
			retry: context.retry,
		});
		const run = await session.run();
		if (worktree !== undefined) changes = await collectTaskChanges(worktree);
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
			model: shown.model,
			tier: shown.tier,
			...(shown.note ? { modelNote: shown.note } : {}),
			...(changes ? { changes } : {}),
			task,
		});
		if (run.usage.requests > 0) {
			context.appendUsage({
				kind: "subagent",
				provider: chosen.model.provider,
				model: chosen.model.id,
				usage: run.usage.provider,
				note: `trace ${context.trace} task ${task.index} ${run.status}`,
			});
		}
		return result;
	} catch (error) {
		if (context.signal?.aborted) return cancelledResult(task, budget, context, shown);
		const message = error instanceof Error ? error.message : String(error);
		return resultFor(task, budget, context, shown, "failed", "error", message);
	} finally {
		if (worktree !== undefined) await removeTaskWorktree(worktree);
		if (acquired) limiter.release();
	}
}

/**
 * Create a worktree task's worktree. Checked first: without the shell sandbox the task could not
 * confine its commands, so it does not start.
 */
async function openWorktree(context: DelegateRunContext): Promise<TaskWorktree> {
	if (context.shell === undefined) {
		throw new Error("A worktree task needs the shell sandbox (bubblewrap on Linux, sandbox-exec on macOS).");
	}
	return createTaskWorktree(context.cwd);
}

/** The model a result names: the one the task ran on, its tier, and why they differ when they do. */
interface ShownModel {
	model: string;
	tier: TaskTier;
	note?: string;
}

function cancelledResult(
	task: DelegateTask,
	budget: TaskBudget,
	context: DelegateRunContext,
	shown: ShownModel,
): TaskResult {
	return resultFor(task, budget, context, shown, "cancelled", "cancelled", undefined);
}

/** The result of a task that never ran: cancelled while waiting, refused, or failed to start. */
function resultFor(
	task: DelegateTask,
	budget: TaskBudget,
	context: DelegateRunContext,
	shown: ShownModel,
	status: "cancelled" | "failed",
	stopReason: StopReason,
	error: string | undefined,
): TaskResult {
	return buildTaskResult({
		answer: undefined,
		status,
		stopReason,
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
		model: shown.model,
		tier: shown.tier,
		...(shown.note ? { modelNote: shown.note } : {}),
		task,
	});
}
