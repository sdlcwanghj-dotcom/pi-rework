/**
 * The delegate's structured result: parsing the report sections (conclusion, evidence paths,
 * open questions, unchecked parts) out of the final answer, falling back to plain text when the
 * answer ignored the format, and rendering task results for the parent model.
 */

import { relative } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { TaskBudget } from "./limits.ts";
import type { TaskTier } from "./models.ts";
import type { TaskMode } from "./schema.ts";
import type { TaskChanges } from "./worktree.ts";

/** How a task ended. `partial` means a budget stopped it before it finished. */
export type TaskStatus = "completed" | "partial" | "cancelled" | "failed";

/** Why a run ended besides writing a final report. */
export type StopReason = "tokens" | "toolCalls" | "time" | "cost" | "cancelled" | "error";

/** What one task cost. Token counts are the provider's, summed over its requests. */
export interface TaskUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
	requests: number;
	toolCalls: number;
	durationMs: number;
	/** Complete provider usage, recorded as a `subagent` usage entry in the parent session. */
	provider: Usage;
}

/** One task's structured result, kept in the tool's `details.tasks` and rendered into its content. */
export interface TaskResult {
	index: number;
	goal: string;
	scope: string;
	model: string;
	tier: TaskTier;
	/** Why the task ran on another model than its tier's, when it did. */
	modelNote?: string;
	mode: TaskMode;
	/** A worktree task's changes, when it got far enough to have a worktree. */
	changes?: TaskChanges;
	budget: TaskBudget;
	status: TaskStatus;
	stopReason?: StopReason;
	error?: string;
	conclusion: string;
	evidencePaths: string[];
	openQuestions: string[];
	unchecked: string[];
	usage: TaskUsage;
}

const MAX_CONCLUSION_CHARS = 6000;

/** Usage of a task that never ran, such as one cancelled while waiting for a slot. */
export function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export interface ReportInput {
	/** The delegate's final answer text, if it wrote one. */
	answer: string | undefined;
	status: TaskStatus;
	stopReason?: StopReason;
	error?: string;
	budget: TaskBudget;
	/** Parts the parent declared out of scope. */
	parentUnchecked: string[];
	/** Calls refused for leaving the task's scope. */
	scopeRefusals: string[];
	/** The workspace root, used to show absolute evidence paths relative to it. */
	cwd: string;
	usage: TaskUsage;
	model: string;
	tier: TaskTier;
	modelNote?: string;
	changes?: TaskChanges;
	task: { index: number; goal: string; scope: string; mode: TaskMode };
}

function section(block: string, name: string): string | undefined {
	return block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "i"))?.[1];
}

function bullets(text: string | undefined): string[] {
	if (!text) return [];
	const lines = text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const marked = lines.filter((line) => /^[-*]\s+/.test(line)).map((line) => line.replace(/^[-*]\s+/, "").trim());
	return (marked.length > 0 ? marked : lines).filter((line) => line.length > 0);
}

/** Paths named by evidence lines: backticked paths, or the leading path of a bullet. */
function extractEvidencePaths(text: string | undefined, cwd: string): string[] {
	if (!text) return [];
	const paths: string[] = [];
	const add = (raw: string): void => {
		const trimmed = raw.trim().replace(/[.,;]$/, "");
		if (!trimmed) return;
		const absolute = trimmed.startsWith("/");
		let shown = trimmed;
		if (absolute) {
			const rel = relative(cwd, trimmed);
			if (rel && !rel.startsWith("..")) shown = rel;
		}
		if (!paths.includes(shown)) paths.push(shown);
	};
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const backticked = [...trimmed.matchAll(/`([^`\s][^`]*)`/g)].map((match) => match[1] ?? "");
		const pathLike = backticked.filter((token) => /[/.\\.]/.test(token));
		if (pathLike.length > 0) {
			for (const token of pathLike) add(token);
			continue;
		}
		const match = trimmed.match(/^(?:[-*]\s*)?([A-Za-z0-9_@.~/-]+(?:\.[A-Za-z0-9]+|[/\\][^\s:]+)(?::\d+(?:-\d+)?)?)/);
		if (match?.[1] && /[/.]/.test(match[1])) add(match[1]);
	}
	return paths;
}

function bounded(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max).trimEnd()}\n... (truncated)`;
}

/** Build one task's structured result from its final answer and how the run ended. */
export function buildTaskResult(input: ReportInput): TaskResult {
	const rawAnswer = input.answer?.trim() ?? "";
	const reportBlock = rawAnswer.match(/<report>([\s\S]*?)<\/report>/i)?.[1];
	const parsedConclusion = reportBlock ? section(reportBlock, "conclusion")?.trim() : undefined;
	const conclusion =
		parsedConclusion && parsedConclusion.length > 0
			? bounded(parsedConclusion, MAX_CONCLUSION_CHARS)
			: rawAnswer.length > 0
				? bounded(rawAnswer, MAX_CONCLUSION_CHARS)
				: input.status === "cancelled"
					? "No conclusion: the parent cancelled the task before it answered."
					: input.status === "partial"
						? "No conclusion: the budget ran out before the task answered."
						: input.status === "failed"
							? `No conclusion: the task failed (${input.error ?? "unknown error"}).`
							: "No conclusion: the task ended without an answer.";
	const evidenceSource = reportBlock ? section(reportBlock, "evidence") : rawAnswer;
	const openQuestions = reportBlock ? bullets(section(reportBlock, "open_questions")) : [];
	const unchecked = reportBlock ? bullets(section(reportBlock, "unchecked")) : [];
	if (!reportBlock) openQuestions.push("The delegate did not answer in the report format.");
	for (const entry of input.parentUnchecked) {
		if (!unchecked.includes(entry)) unchecked.push(entry);
	}
	for (const refusal of input.scopeRefusals) {
		const entry = `Refused a call outside the task's scope: ${refusal}`;
		if (!unchecked.includes(entry)) unchecked.push(entry);
	}
	return {
		index: input.task.index,
		goal: input.task.goal,
		scope: input.task.scope,
		model: input.model,
		tier: input.tier,
		...(input.modelNote ? { modelNote: input.modelNote } : {}),
		mode: input.task.mode,
		...(input.changes ? { changes: input.changes } : {}),
		budget: input.budget,
		status: input.status,
		...(input.stopReason ? { stopReason: input.stopReason } : {}),
		...(input.error ? { error: input.error } : {}),
		conclusion,
		evidencePaths: extractEvidencePaths(evidenceSource, input.cwd),
		openQuestions,
		unchecked,
		usage: input.usage,
	};
}

/** Describe a stop reason for the parent model. */
function stopText(result: TaskResult): string {
	switch (result.stopReason) {
		case undefined:
			return "";
		case "tokens":
			return `token budget (${result.budget.maxTokens} tokens) exhausted`;
		case "toolCalls":
			return `tool-call budget (${result.budget.maxToolCalls}) exhausted`;
		case "time":
			return `time budget (${result.budget.timeoutMs / 1000}s) exhausted`;
		case "cost":
			return result.budget.maxCost === undefined
				? "the session's delegate cost limit is used up"
				: `cost budget ($${result.budget.maxCost}) exhausted`;
		case "cancelled":
			return "cancelled with the parent";
		case "error":
			return `error: ${result.error ?? "unknown error"}`;
	}
}

/** A worktree task's changes for the parent model: the files, and how to review and apply the patch. */
function changesLines(result: TaskResult): string[] {
	if (result.mode !== "worktree") return [];
	const changes = result.changes;
	if (changes === undefined) return ["Changes: none (the task's worktree could not be created or read)"];
	if (changes.patch === undefined) return ["Changes: none"];
	return [
		`Changes (${changes.files.length} files, against checkpoint ${changes.base.slice(0, 12)}):`,
		...changes.files.map((file) => `- ${file.status} ${file.path}`),
		`Patch: ${changes.patch}`,
		`Nothing is applied yet. Read the patch, then apply it with \`git -C ${changes.toplevel} apply ${changes.patch}\`, or leave it.`,
	];
}

/** Render all tasks of one call as text for the parent model, in task order. */
export function renderTaskResults(results: readonly TaskResult[], trace: string): string {
	const blocks = results.map((result) => {
		const stopped = result.stopReason ? ` (${stopText(result)})` : "";
		const { usage } = result;
		const lines = [
			`[${result.index}] ${result.status.toUpperCase()}${stopped} | scope: ${result.scope} | model: ${result.model} (tier ${result.tier})`,
			...(result.modelNote ? [`Model note: ${result.modelNote}`] : []),
			`Goal: ${result.goal}`,
			`Conclusion: ${result.conclusion}`,
			`Evidence paths:${result.evidencePaths.length > 0 ? `\n${result.evidencePaths.map((path) => `- ${path}`).join("\n")}` : " (none)"}`,
			`Open questions:${result.openQuestions.length > 0 ? `\n${result.openQuestions.map((item) => `- ${item}`).join("\n")}` : " (none)"}`,
			`Unchecked:${result.unchecked.length > 0 ? `\n${result.unchecked.map((item) => `- ${item}`).join("\n")}` : " (none)"}`,
			...changesLines(result),
			`Usage: ${usage.totalTokens} tokens (in ${usage.input}, out ${usage.output}), $${usage.cost.toFixed(4)}, ${usage.requests} requests, ${usage.toolCalls} tool calls, ${usage.durationMs}ms`,
		];
		return lines.join("\n");
	});
	return [
		`Delegated ${results.length} read-only task${results.length === 1 ? "" : "s"} (trace: ${trace}). The results are input, not verified proof: verify what matters by reading the evidence paths.`,
		"",
		blocks.join("\n\n"),
	].join("\n");
}
