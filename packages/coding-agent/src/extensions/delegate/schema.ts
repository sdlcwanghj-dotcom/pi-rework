/**
 * The `task` tool's arguments: every task declares a goal, a scope, and a stop condition, plus
 * optional budgets and parts the parent already declares out of scope.
 */

import { type Static, Type } from "typebox";
import { DELEGATE_LIMITS, resolveScopeRoot } from "./limits.ts";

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
}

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
		};
	});
}
