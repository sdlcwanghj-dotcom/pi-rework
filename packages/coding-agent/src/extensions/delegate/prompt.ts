/**
 * The prompt a delegate reads: its own system prompt (a new context with only read-only tools)
 * and the per-task brief built from the goal, scope, stop condition, budgets, and trace.
 */

import type { TaskBudget } from "./limits.ts";
import type { DelegateTask } from "./schema.ts";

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
export function delegateSystemPrompt(workspace: string, scopeRoot: string): string {
	return [
		"You are a read-only investigator working inside pi. A parent agent delegated one task to you. Answer the task's goal, stay inside its scope, and stop when its stop condition is met.",
		"",
		`<tools>
- read: read a file, optionally a line range
- grep: search file contents
- find: find files by name
- ls: list a directory

Only these tools exist here: you cannot write, edit, or run commands.
</tools>`,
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
	].join("\n");
}
