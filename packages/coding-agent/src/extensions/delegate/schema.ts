/**
 * The `task` tool's arguments: every task declares a goal, a scope, and a stop condition, plus
 * optional budgets and parts the parent already declares out of scope.
 */

import { type Static, Type } from "typebox";
import { DELEGATE_LIMITS, resolveScopeRoot } from "./limits.ts";
import { TASK_TIERS, type TaskTier } from "./models.ts";

const TaskSchema = Type.Object({
	goal: Type.String({
		minLength: 1,
		description: "What the task must answer or establish, stated so a conclusion answers it.",
	}),
	scope: Type.String({
		minLength: 1,
		description:
			"Relative directory the task may read: `.` for the workspace, or a directory inside it. Reads outside it are refused.",
	}),
	stop: Type.String({
		minLength: 1,
		description:
			"When to stop and answer, such as the evidence that settles the goal or the point searches stop paying off.",
	}),
	unchecked: Type.Optional(
		Type.Array(Type.String(), {
			description: "Parts the parent knows are out of scope; the task reports them under unchecked.",
		}),
	),
	tokens: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: `Token budget (input plus output of every request). At most ${DELEGATE_LIMITS.maxTokens}; omitted uses the default.`,
		}),
	),
	toolCalls: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: `Tool-call budget. At most ${DELEGATE_LIMITS.maxToolCalls}; omitted uses the default.`,
		}),
	),
	timeSeconds: Type.Optional(
		Type.Number({
			minimum: 0.001,
			description: `Wall-clock budget in seconds. At most ${DELEGATE_LIMITS.timeoutMs / 1000}; omitted uses the default.`,
		}),
	),
	costUsd: Type.Optional(
		Type.Number({
			exclusiveMinimum: 0,
			description: "Cost budget in US dollars. Never above the user's delegate cost settings; omitted uses them.",
		}),
	),
	mode: Type.Optional(
		Type.Union([Type.Literal("read-only"), Type.Literal("worktree")], {
			description:
				"`read-only` (default) investigates without changing anything. `worktree` works in a private git worktree of the workspace as it is now, with write, edit, and an offline shell, and returns its changes as a patch for you to review and apply; nothing reaches the workspace until you apply it.",
		}),
	),
	tier: Type.Optional(
		Type.Union(
			TASK_TIERS.map((tier) => Type.Literal(tier)),
			{
				description:
					"Model tier: `fast` for searches, surveys, and log reading that a cheaper model handles; `default` (the parent's model) for judgement. Omitted is `default`.",
			},
		),
	),
});

/** Arguments of one `task` tool call. */
export const TASK_PARAMETERS = Type.Object({
	tasks: Type.Array(TaskSchema, {
		minItems: 1,
		maxItems: DELEGATE_LIMITS.maxTasks,
		description: "Tasks to run in separate read-only contexts. Independent tasks run in parallel.",
	}),
});

export type TaskArgs = Static<typeof TASK_PARAMETERS>;

/** A task of one call after validation and trimming, numbered for ids and labels. */
export interface DelegateTask {
	index: number;
	goal: string;
	scope: string;
	stop: string;
	unchecked: string[];
	tokens?: number;
	toolCalls?: number;
	timeSeconds?: number;
	costUsd?: number;
	tier: TaskTier;
	mode: TaskMode;
}

/** Whether a task only reads, or writes in a worktree of its own. */
export type TaskMode = "read-only" | "worktree";

/**
 * Validate a call's schema-checked tasks beyond what TypeBox enforces: non-blank fields, valid
 * scopes, and the per-call task limit. Throws an Error that the model reads as the tool's error.
 */
export function prepareTasks(args: TaskArgs, cwd: string): DelegateTask[] {
	if (args.tasks.length === 0) throw new Error("Pass at least one task.");
	if (args.tasks.length > DELEGATE_LIMITS.maxTasks) {
		throw new Error(`One call runs at most ${DELEGATE_LIMITS.maxTasks} tasks; split this call.`);
	}
	return args.tasks.map((task, position) => {
		const index = position + 1;
		const goal = task.goal.trim();
		const scope = task.scope.trim();
		const stop = task.stop.trim();
		if (!goal) throw new Error(`Task ${index}: goal is empty.`);
		if (!scope) throw new Error(`Task ${index}: scope is empty.`);
		if (!stop) throw new Error(`Task ${index}: stop is empty.`);
		resolveScopeRoot(scope, cwd);
		return {
			index,
			goal,
			scope,
			stop,
			unchecked: (task.unchecked ?? []).map((entry) => entry.trim()).filter((entry) => entry.length > 0),
			...(task.tokens === undefined ? {} : { tokens: task.tokens }),
			...(task.toolCalls === undefined ? {} : { toolCalls: task.toolCalls }),
			...(task.timeSeconds === undefined ? {} : { timeSeconds: task.timeSeconds }),
			...(task.costUsd === undefined ? {} : { costUsd: task.costUsd }),
			tier: task.tier ?? "default",
			mode: task.mode ?? "read-only",
		};
	});
}
