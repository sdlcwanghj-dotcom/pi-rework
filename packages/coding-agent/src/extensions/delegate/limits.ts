/**
 * The read-only delegate's limits, scope rules, and path containment. Scope and budget inputs
 * come from schema-checked tool arguments; paths come from wire input and tool calls.
 */

import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { isPathWithin, resolvePath } from "../../utils/paths.ts";

/** The reading tools a delegate gets; besides them only the session's read-only shell, where there is one. */
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;

/** Limits of the `task` tool. A call may lower them per task, never raise them. */
export const DELEGATE_LIMITS = {
	/** Most tasks one call accepts. */
	maxTasks: 4,
	/** Tasks that run at the same time across the parent session; further tasks wait. */
	maxConcurrent: 2,
	/** Default token budget of a task (input plus output of every request). */
	maxTokens: 60_000,
	/** Default tool-call budget of a task, including calls refused for leaving the scope. */
	maxToolCalls: 20,
	/** Default wall-clock budget of a task. */
	timeoutMs: 60_000,
} as const;

/** One task's effective budgets, after applying request values over the defaults. */
export interface TaskBudget {
	maxTokens: number;
	maxToolCalls: number;
	timeoutMs: number;
	/** Most US dollars the task's requests may cost, by the model's prices; absent is no cost limit. */
	maxCost?: number;
}

/** The part of a schema-checked task that asks for budgets; absent or 0 means the default. */
export interface BudgetRequest {
	tokens?: number;
	toolCalls?: number;
	timeSeconds?: number;
	costUsd?: number;
}

/** What a scoped tool call may do with its arguments. */
export type ScopeDecision = { ok: true; args: Record<string, unknown> } | { ok: false; reason: string };

/** Decides one tool call before it executes. */
export interface ScopeGate {
	authorize(toolName: string, args: Record<string, unknown>): ScopeDecision;
}

/**
 * Resolve a schema-checked scope argument against the workspace. `.` is the whole workspace;
 * anything else must be a relative directory inside it. Absolute paths, `~`, and `..` segments are
 * rejected rather than clamped, so a delegate never reads past the scope its parent declared.
 */
export function resolveScopeRoot(scope: string, cwd: string): string {
	const trimmed = scope.trim().replace(/\\/g, "/");
	const workspace = resolvePath(cwd);
	if (trimmed === "" || trimmed === "." || trimmed === "./") return workspace;
	if (isAbsolute(trimmed) || /^[A-Za-z]:\//.test(trimmed) || trimmed.startsWith("~") || trimmed.includes("\0")) {
		throw new Error(`Invalid scope \`${scope}\`: use \`.\` or a directory inside the workspace.`);
	}
	const cleaned = trimmed.replace(/^\.\/+/, "").replace(/\/+$/, "");
	if (cleaned === "" || cleaned.split("/").includes("..")) {
		throw new Error(`Invalid scope \`${scope}\`: use \`.\` or a directory inside the workspace.`);
	}
	const root = resolve(workspace, cleaned);
	if (!isPathWithin(workspace, root) || !isPathWithin(realPathOfNearest(workspace), realPathOfNearest(root))) {
		throw new Error(`Invalid scope \`${scope}\`: it resolves outside the workspace.`);
	}
	return root;
}

/**
 * Absolute paths a task call may read, for the default policy. A scope that escapes the workspace
 * stays absolute and outside it, so the policy confirms instead of treating the call as a
 * workspace read; the task's own scope check runs only after the policy allows the call.
 */
export function taskReadPaths(input: Record<string, unknown>, cwd: string): string[] {
	const tasks = Array.isArray(input.tasks) ? input.tasks : [];
	const paths: string[] = [];
	for (const task of tasks) {
		if (typeof task !== "object" || task === null) continue;
		const scope = (task as Record<string, unknown>).scope;
		if (typeof scope !== "string") continue;
		const trimmed = scope.trim().replace(/\\/g, "/");
		paths.push(resolvePath(trimmed === "" ? "." : trimmed, cwd));
	}
	return paths;
}

/**
 * Effective budgets for `request`: a positive request value replaces the default; 0 or absent keeps
 * the default. Values cannot raise the defaults. `costCap` is the lowest of the `delegate`
 * settings' task cost and what the session's delegate cost limit has left; undefined is none.
 */
export function resolveTaskBudget(request: BudgetRequest, costCap?: number): TaskBudget {
	const tokens = request.tokens && request.tokens > 0 ? Math.floor(request.tokens) : DELEGATE_LIMITS.maxTokens;
	const toolCalls =
		request.toolCalls && request.toolCalls > 0 ? Math.floor(request.toolCalls) : DELEGATE_LIMITS.maxToolCalls;
	const timeoutMs =
		request.timeSeconds && request.timeSeconds > 0
			? Math.round(request.timeSeconds * 1000)
			: DELEGATE_LIMITS.timeoutMs;
	const maxCost = lowestCost(request.costUsd && request.costUsd > 0 ? request.costUsd : undefined, costCap);
	return {
		maxTokens: Math.min(tokens, DELEGATE_LIMITS.maxTokens),
		maxToolCalls: Math.min(toolCalls, DELEGATE_LIMITS.maxToolCalls),
		timeoutMs: Math.min(timeoutMs, DELEGATE_LIMITS.timeoutMs),
		...(maxCost === undefined ? {} : { maxCost }),
	};
}

/** The lower of two optional cost limits; undefined is no limit. */
export function lowestCost(a: number | undefined, b: number | undefined): number | undefined {
	if (a === undefined) return b;
	return b === undefined ? a : Math.min(a, b);
}

/**
 * Resolve a tool's `path` argument as the built-in tools do (`file://` URLs, `~`, relative to the
 * workspace `cwd`), then check it against the task's scope. Returns the canonical path to pass to
 * the tool, or undefined when the path leaves the scope. Symlinks are followed, so a link inside
 * the scope cannot point outside it.
 */
export function resolveInScope(rawPath: string, scopeRoot: string, cwd: string): string | undefined {
	const resolved = resolvePath(rawPath, cwd);
	if (!isPathWithin(scopeRoot, resolved)) return undefined;
	if (!isPathWithin(realPathOfNearest(scopeRoot), realPathOfNearest(resolved))) return undefined;
	return canonicalPath(resolved);
}

/**
 * The read-only tools with their `path` checked against the scope. A search or list call without
 * a path searches the scope root, not the whole workspace; `read` always needs a path.
 */
export function createScopedTools(tools: readonly AgentTool[], gate: ScopeGate): AgentTool[] {
	return tools.map((tool) => ({
		...tool,
		execute: async (toolCallId, params, signal, onUpdate) => {
			// params is the model's schema-validated tool input (wire input).
			const args = { ...(params as Record<string, unknown>) };
			const decision = gate.authorize(tool.name, args);
			if (!decision.ok) {
				return { content: [{ type: "text", text: decision.reason }], details: undefined, isError: true };
			}
			return tool.execute(toolCallId, decision.args, signal, onUpdate);
		},
	}));
}

/** The canonical path when it exists, else the resolved path as written. */
function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** The real path of `path`, or of its nearest existing ancestor when it does not exist yet. */
function realPathOfNearest(path: string): string {
	let current = resolve(path);
	for (;;) {
		try {
			return realpathSync(current);
		} catch {
			const parent = dirname(current);
			if (parent === current) return current;
			current = parent;
		}
	}
}
