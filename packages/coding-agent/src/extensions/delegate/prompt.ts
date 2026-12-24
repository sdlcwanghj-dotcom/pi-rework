/**
 * The prompt a delegate reads: its own system prompt (a new context with only read-only tools)
 * and the per-task brief built from the goal, scope, stop condition, budgets, and trace.
 */

import type { TaskBudget } from "./limits.ts";
import type { DelegateTask, TaskMode } from "./schema.ts";

/** The report format every delegate is told to answer in; the parent parses these sections. */
export const REPORT_FORMAT = `<report>
<conclusion>
The answer to the goal in a few sentences. If a budget stopped the task, give the best partial answer and say which budget stopped it.
</conclusion>
<evidence>
- path/to/file.ts:12-30: what this evidence shows
</evidence>
<open_questions>
- What remains uncertain, and why.
</open_questions>
<unchecked>
- What you did not examine, such as parts outside the scope or skipped by the stop condition.
</unchecked>
</report>`;

/**
 * The delegate's system prompt. It contains no parent conversation: a delegate knows only its task,
 * its scope, its stop condition, its budget, and the shared trace.
 */
export function delegateSystemPrompt(
	workspace: string,
	scopeRoot: string,
	toolNames: readonly string[],
	mode: TaskMode,
): string {
	const toolLines = mode === "worktree" ? WORKTREE_TOOL_LINES : TOOL_LINES;
	const lines = toolNames.map((name) => `- ${name}: ${toolLines[name] ?? "see its description"}`);
	const limit =
		mode === "worktree"
			? "Only these tools exist here. Change files only inside the scope. Shell commands that need the network, credentials, or paths outside the worktree are refused."
			: toolNames.includes("bash")
				? "Only these tools exist here: you cannot change the workspace. Shell commands that need the network, credentials, or paths outside the workspace are refused."
				: "Only these tools exist here: you cannot write, edit, or run commands.";
	const intro =
		mode === "worktree"
			? "You are a worker inside pi with a private git worktree of the workspace as it is now. A parent agent delegated one task to you. Make the change the task's goal asks for, stay inside its scope, and stop when its stop condition is met. Your changes return to the parent as a patch it reviews before applying; nothing reaches the parent's workspace before that."
			: "You are a read-only investigator working inside pi. A parent agent delegated one task to you. Answer the task's goal, stay inside its scope, and stop when its stop condition is met.";
	return [
		intro,
		"",
		`<tools>\n${lines.join("\n")}\n\n${limit}\n</tools>`,
		"",
		`<rules>
- Read only inside the task's scope (its directory is \`${scopeRoot}\`).
- Tool paths resolve from the workspace root, so a file inside a non-\`.\` scope is \`<scope>/file\`.
- Stop when the task's stop condition is met; do not open unrelated lines of investigation.
- Back every finding with an evidence path, relative to the workspace root (or absolute inside it), and a line range when it matters.
- If a tool call is denied or the budget runs out, report what you have: a partial result is still useful. Do not retry a refused call.
- If the task would need a decision or approval from a person, do not invent one; put the question under open_questions.
- You cannot delegate further; there is no task tool here.
</rules>`,
		"",
		`<workspace>${workspace}</workspace>`,
		"",
		"Answer with the report below and nothing outside it:",
		"",
		REPORT_FORMAT,
	].join("\n");
}

/** What each tool a delegate may have does, as its system prompt lists it. */
const TOOL_LINES: Readonly<Record<string, string>> = {
	read: "read a file, optionally a line range",
	grep: "search file contents",
	find: "find files by name",
	ls: "list a directory",
	bash: "run a shell command in a sandbox for git history, rg, tests, or type checks. It starts at the workspace root, has no network, and keeps no change: files it writes vanish when the command ends, or the write fails",
};

/** What each tool does in a worktree task, as its system prompt lists it. */
const WORKTREE_TOOL_LINES: Readonly<Record<string, string>> = {
	...TOOL_LINES,
	write: "create or overwrite a file in your worktree",
	edit: "replace text in a file in your worktree",
	bash: "run a shell command in your worktree, for tests, type checks, or git diff. It starts at the worktree's workspace root and has no network; what it writes in the worktree stays and becomes part of your patch",
};

/** The brief for one task: what to answer, where to read, when to stop, and which budgets apply. */
export function delegateBrief(task: DelegateTask, budget: TaskBudget, trace: string): string {
	const lines = [
		`<goal>\n${task.goal}\n</goal>`,
		`<scope>\n${task.scope}\n</scope>`,
		`<stop_condition>\n${task.stop}\n</stop_condition>`,
		`<budget>\n${budgetText(budget)}\n</budget>`,
		`<trace>\n${trace}\n</trace>`,
	];
	if (task.unchecked.length > 0) {
		lines.push(`<out_of_scope>\n${task.unchecked.map((entry) => `- ${entry}`).join("\n")}\n</out_of_scope>`);
	}
	lines.push("", "Write the report now once the stop condition is met.");
	return lines.join("\n\n");
}

/** One line per budget, for the brief and the result. */
export function budgetText(budget: TaskBudget): string {
	return [
		`tokens: ${budget.maxTokens} (input plus output of every request)`,
		`toolCalls: ${budget.maxToolCalls}`,
		`timeSeconds: ${budget.timeoutMs / 1000}`,
		...(budget.maxCost === undefined ? [] : [`costUsd: ${budget.maxCost}`]),
	].join("\n");
}
