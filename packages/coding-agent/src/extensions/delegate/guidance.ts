/**
 * The delegation rules in the parent's system prompt: when `task` is worth using, when it is not,
 * and the limits it enforces. Also holds the tool's one-line snippet and guidelines.
 */

import { DELEGATE_LIMITS } from "./limits.ts";

/** The `task` tool's one-line entry in the prompt's tool list. */
export const TASK_SNIPPET =
	"run read-only tasks in separate contexts (read, grep, find, ls, and a no-network shell that keeps no change where the platform has a sandbox) that return a conclusion, evidence paths, open questions, and unchecked parts";

/** The default prompt's guidelines for `task`; every bullet names the tool. */
export const TASK_GUIDELINES: readonly string[] = [
	"Use task only when context isolation, true parallelism, or capability isolation is worth the separate context; read one or two files yourself instead.",
	"Do not use task for a short question, for steps that are strictly ordered or share the same files, or for anything that needs a question to the user or an approval.",
	"Use task with mode worktree for a self-contained change you want back as one patch to review; apply the patch yourself with git apply only after reading it.",
	"Give task tier fast to searches, surveys, and log reading; keep the default tier for judgement and changes.",
	"Give every task of task a concrete goal, an explicit scope (`.` or one directory), and a stop condition, and pass budgets (tokens, toolCalls, timeSeconds) only when the defaults are too large.",
	"Treat the result of task as input, not proof: verify findings that matter by reading the evidence paths the task returned.",
];

/**
 * The body of the `<delegation>` prompt section, added only while `task` is active so a parent
 * without delegation is not told to delegate.
 */
export function delegationSection(): string {
	return [
		"Delegate to `task` only when isolation pays for a separate context, its tokens, and its latency.",
		"",
		"Delegate when at least one of these holds:",
		"- Context isolation: the intermediate output is large, such as a repository-wide search, log analysis, or a survey of many files, and you need only the conclusion.",
		"- True parallelism: at least two investigations that do not depend on each other can run at the same time.",
		"- Capability isolation: a read-only review or test investigation should be unable to change the workspace.",
		"",
		"Do not delegate when:",
		"- One or two files answer the question; read them yourself.",
		"- The steps are strictly ordered, or they share the same files; run them yourself, in order.",
		"- The task needs a question to the user or an approval; a delegate cannot ask, and its call that needs one is refused or stops there.",
		"- Several worktree tasks would change the same files; their patches would conflict.",
		"",
		'A task is read-only by default. With `mode: "worktree"` it works in a private git worktree of the workspace as it is now and returns a patch you review and apply with `git apply`; nothing reaches the workspace before that.',
		"",
		`Every task of \`task\` declares its goal, its scope (\`.\` or one directory it may read), and its stop condition. Each task defaults to ${DELEGATE_LIMITS.maxTokens} tokens (input plus output of every request), ${DELEGATE_LIMITS.maxToolCalls} tool calls, and ${DELEGATE_LIMITS.timeoutMs / 1000} seconds; a task may request less, never more.`,
		`One call runs at most ${DELEGATE_LIMITS.maxTasks} tasks, and at most ${DELEGATE_LIMITS.maxConcurrent} tasks run at once across the session; further tasks wait. A task stopped by a budget returns a partial result; a task cancelled with your run returns \`cancelled\` with what it had.`,
		"The result of `task` is input, not proof: verify important findings by reading the evidence paths it names.",
	].join("\n");
}
