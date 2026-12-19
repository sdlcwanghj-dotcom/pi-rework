/**
 * The `task_memory` tool. It is the only write path for task state and facts: the main agent calls
 * it explicitly, so nothing is inferred or written automatically. The snapshot is a session custom
 * entry and the fixed prompt sections are rebuilt from the newest snapshot on the branch.
 */

import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import {
	readTaskMemory,
	refreshTaskMemoryStaleness,
	renderTaskFacts,
	renderTaskState,
	TASK_MEMORY_ENTRY_TYPE,
	type TaskMemorySnapshot,
	type TaskMemoryUpdate,
	updateTaskMemory,
} from "../../core/memory/task-memory.ts";

export const TASK_MEMORY_TOOL_NAME = "task_memory";

const taskStateSchema = Type.Object({
	goal: Type.Optional(Type.String({ description: "Current task goal. Empty clears it." })),
	constraints: Type.Optional(Type.Array(Type.String(), { description: "Rules and things that must not change." })),
	acceptance: Type.Optional(Type.Array(Type.String(), { description: "Checks that decide completion." })),
	progress: Type.Optional(Type.String({ description: "Short progress note. Empty clears it." })),
	blockers: Type.Optional(Type.Array(Type.String())),
	openQuestions: Type.Optional(Type.Array(Type.String())),
});

const taskMemorySchema = Type.Object({
	task: Type.Optional(taskStateSchema),
	addFacts: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.Optional(Type.String({ description: "Stable id. Reusing an id updates that fact." })),
				statement: Type.String(),
				sources: Type.Optional(Type.Array(Type.String({ description: "File or directory the fact relies on." }))),
				verifiedBy: Type.Optional(Type.String({ description: "How the fact was verified, e.g. a command." })),
			}),
		),
	),
	updateFacts: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String(),
				statement: Type.Optional(Type.String()),
				sources: Type.Optional(Type.Array(Type.String())),
				verifiedBy: Type.Optional(Type.String({ description: "Required to mark the fact verified again." })),
				status: Type.Optional(Type.Union([Type.Literal("verified"), Type.Literal("unverified")])),
			}),
		),
	),
	removeFactIds: Type.Optional(Type.Array(Type.String())),
});

export type TaskMemoryInput = Static<typeof taskMemorySchema>;

export interface TaskMemoryToolOptions {
	appendEntry: (customType: string, data?: unknown) => void;
}

function snapshotFromInput(input: TaskMemoryInput): TaskMemoryUpdate {
	return {
		...(input.task ? { task: input.task } : {}),
		...(input.addFacts ? { addFacts: input.addFacts } : {}),
		...(input.updateFacts ? { updateFacts: input.updateFacts } : {}),
		...(input.removeFactIds ? { removeFactIds: input.removeFactIds } : {}),
	};
}

function summarize(snapshot: TaskMemorySnapshot): string {
	const verified = snapshot.facts.filter((fact) => fact.status === "verified").length;
	const stale = snapshot.facts.filter((fact) => fact.status === "stale").length;
	const unverified = snapshot.facts.length - verified - stale;
	return [
		`Recorded ${snapshot.task.constraints.length} constraint(s) and ${snapshot.facts.length} fact(s).`,
		`Facts: ${verified} verified, ${unverified} unverified, ${stale} stale.`,
		"Task state:",
		renderTaskState(snapshot),
		"Facts:",
		renderTaskFacts(snapshot),
	].join("\n");
}

export function createTaskMemoryToolDefinition(
	options: TaskMemoryToolOptions,
): ToolDefinition<typeof taskMemorySchema> {
	return {
		name: TASK_MEMORY_TOOL_NAME,
		label: TASK_MEMORY_TOOL_NAME,
		description:
			"Record or update the current task state and verified facts. The record is kept outside the conversation and is not summarized away by compaction. Add facts with their source files; after those files change, the fact becomes stale until verifiedBy is supplied again.",
		promptSnippet: "Record task state, constraints, and facts with sources; re-verify facts after sources change",
		promptGuidelines: [
			"Record durable constraints and verified facts with task_memory instead of relying on the summary",
			"Give every task_memory fact its source file or directory; verify a stale fact before relying on it",
		],
		parameters: taskMemorySchema,
		// Session state only. It reads no project files.
		fileEffects: { read: [], modified: [] },
		async execute(_toolCallId, input, _signal, _onUpdate, ctx) {
			const branch = ctx.sessionManager.getBranch();
			const current = readTaskMemory(branch);
			const updated = updateTaskMemory(current, snapshotFromInput(input), ctx.cwd);
			const refreshed = refreshTaskMemoryStaleness(updated, ctx.cwd);
			options.appendEntry(TASK_MEMORY_ENTRY_TYPE, refreshed.snapshot);
			return { content: [{ type: "text", text: summarize(refreshed.snapshot) }], details: {} };
		},
	};
}
