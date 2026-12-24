/**
 * One delegate's session: its own child `Agent`, its own context and budgets, and the stop
 * behaviour for token, tool-call, time, and parent-cancel limits. Every tool call the child makes
 * goes through `runWithParent`, so the parent session's hooks, policy, and approvals decide it.
 */

import {
	Agent,
	type AgentLoopTurnUpdate,
	type AgentMessage,
	type AgentTool,
	type AgentTurnContext,
	type BeforeToolCallResult,
	type PrepareNextTurnContext,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { retryDelayMs } from "@earendil-works/pi-ai";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { convertToLlm } from "../../core/messages.ts";
import { combineUsage } from "../../core/usage-totals.ts";
import { sleep } from "../../utils/sleep.ts";
import { createScopedTools, resolveInScope, type ScopeDecision, type TaskBudget } from "./limits.ts";
import { delegateBrief, delegateSystemPrompt } from "./prompt.ts";
import { type StopReason, type TaskStatus, type TaskUsage, zeroUsage } from "./report.ts";
import type { DelegateTask, TaskMode } from "./schema.ts";

/** What a delegate's run produced, whether or not it finished. */
export interface DelegateRun {
	messages: AgentMessage[];
	answer: string | undefined;
	status: TaskStatus;
	stopReason?: StopReason;
	error?: string;
	usage: TaskUsage;
	scopeRefusals: string[];
}

/** How often and how slowly a delegate repeats a request that failed with a transient provider error. */
export interface DelegateRetry {
	/** 0 turns retries off. */
	maxRetries: number;
	baseDelayMs: number;
	maxAgentDelayMs: number;
}

export interface DelegateSessionOptions {
	task: DelegateTask;
	/** Name of the child agent in `runWithParent`; `agentId` on its calls and their id segment. */
	taskId: string;
	budget: TaskBudget;
	scopeRoot: string;
	/** The workspace root, shown in the child's system prompt. */
	workspace: string;
	trace: string;
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	/** The read-only tools the child may call; they are wrapped with the scope gate. */
	tools: AgentTool[];
	/** The session's read-only or worktree shell, unwrapped so the session knows it; undefined without a sandbox. */
	shell: AgentTool | undefined;
	/** Whether the child only reads, or writes in its worktree; `workspace` is then the worktree. */
	mode: TaskMode;
	/** The parent's abort signal; aborting it stops the task. */
	signal: AbortSignal | undefined;
	/** Parent session tool context's `runWithParent`. */
	runWithParent: <T>(agent: Agent, run: () => Promise<T>, name?: string) => Promise<T>;
	/** Streams through the parent's model registry, so auth and provider registration are shared. */
	streamFn: StreamFn;
	/** The parent session's retry settings, applied to the child's requests. */
	retry: DelegateRetry;
}

const MAX_REPORT_CHARS = 24_000;

/**
 * Runs one task in a fresh child `Agent`. The child sees only the delegate system prompt and the
 * task brief; it never sees the parent transcript. Budgets count the child's own requests, and a
 * stop still returns the transcript so its partial answer can be reported.
 */
export class DelegateSession {
	private readonly options: DelegateSessionOptions;
	private readonly agent: Agent;
	private readonly startedAt = performance.now();
	private readonly scopeRefusals: string[] = [];
	private usage: Usage | undefined;
	private toolCalls = 0;
	private budgetHit: "tokens" | "toolCalls" | "time" | "cost" | undefined;
	private toolsDisabled = false;
	private parentCancelled = false;
	private timedOut = false;
	private failure: string | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private retries = 0;
	/** Aborted by a parent cancel or the time budget, so a retry wait ends with them. */
	private readonly stopped = new AbortController();

	constructor(options: DelegateSessionOptions) {
		this.options = options;
		this.agent = this.createAgent();
	}

	private createAgent(): Agent {
		const { budget, scopeRoot, workspace, trace, model, thinkingLevel, tools, shell, mode, streamFn } = this.options;
		const scoped = createScopedTools(tools, { authorize: (toolName, args) => this.authorize(toolName, args) });
		const childTools = shell === undefined ? scoped : [...scoped, shell];
		return new Agent({
			initialState: {
				systemPrompt: delegateSystemPrompt(
					workspace,
					scopeRoot,
					childTools.map((tool) => tool.name),
					mode,
				),
				tools: childTools,
				model,
				thinkingLevel,
				messages: [],
			},
			convertToLlm,
			streamFn,
			// Runs before the parent's policy, so a call refused there still counts.
			beforeToolCall: async () => this.countToolCall(),
			finishTurn: (turn) => this.finishTurn(turn),
			prepareNextTurnWithContext: (turn) => this.prepareNextTurn(turn, budget, trace),
		});
	}

	/**
	 * Run the task. Never rejects for budget exhaustion, provider errors, or cancellation: those
	 * come back as `DelegateRun` with the partial transcript and the reason.
	 */
	async run(): Promise<DelegateRun> {
		const { budget, signal, runWithParent, taskId, trace } = this.options;
		if (signal?.aborted) {
			this.parentCancelled = true;
			return this.finish();
		}
		const onAbort = (): void => {
			this.parentCancelled = true;
			this.agent.abort();
			this.stopped.abort();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			signal.removeEventListener("abort", onAbort);
			onAbort();
			return this.finish();
		}
		this.timer = setTimeout(() => {
			this.timedOut = true;
			this.agent.abort();
			this.stopped.abort();
		}, budget.timeoutMs);
		try {
			const brief = delegateBrief(this.options.task, budget, trace);
			await runWithParent(
				this.agent,
				async () => {
					await this.agent.prompt(brief);
					while (await this.prepareRetry()) await this.agent.continue();
				},
				taskId,
			);
		} catch (error) {
			if (!this.parentCancelled && !this.timedOut) {
				this.failure = error instanceof Error ? error.message : String(error);
			}
		} finally {
			signal?.removeEventListener("abort", onAbort);
			if (this.timer !== undefined) clearTimeout(this.timer);
		}
		return this.finish();
	}

	/**
	 * Like the parent session's auto-retry: when the run ended on a transient provider error (a
	 * dropped connection, a 5xx, a rate limit), drop the failed response, wait with backoff, and
	 * report whether to continue. The wait never outlasts the time budget; a cancel ends it.
	 */
	private async prepareRetry(): Promise<boolean> {
		const { retry, budget, model } = this.options;
		const messages = this.agent.state.messages;
		const last = messages.at(-1);
		if (last?.role !== "assistant" || isContextOverflow(last, model.contextWindow)) return false;
		if (!isRetryableAssistantError(last)) return false;
		if (this.parentCancelled || this.timedOut || this.budgetHit !== undefined) return false;
		if (this.retries >= retry.maxRetries) return false;
		const delayMs = retryDelayMs(retry, this.retries + 1);
		if (this.elapsedMs() + delayMs >= budget.timeoutMs) return false;
		this.retries += 1;
		this.agent.state.messages = messages.slice(0, -1);
		try {
			await sleep(delayMs, this.stopped.signal);
		} catch {
			return false;
		}
		return !this.parentCancelled && !this.timedOut;
	}

	/**
	 * Count one tool call, the shell's included. A refusal comes back as an error result, so the
	 * child still sees it, and a tool budget stops the next work turn, not the report.
	 */
	private countToolCall(): BeforeToolCallResult | undefined {
		const budget = this.options.budget;
		if (this.toolCalls >= budget.maxToolCalls) {
			this.budgetHit ??= "toolCalls";
			return {
				block: true,
				reason: `Refused: the tool-call budget (${budget.maxToolCalls} calls) is used up. Stop calling tools and write the partial report now.`,
			};
		}
		this.toolCalls += 1;
		return undefined;
	}

	/** Scope one file tool's call; a refusal comes back as an error result the child sees. */
	private authorize(toolName: string, args: Record<string, unknown>): ScopeDecision {
		if (toolName === "read" || toolName === "write" || toolName === "edit") {
			const rawPath = typeof args.path === "string" ? args.path : "";
			if (!rawPath) {
				return { ok: false, reason: `Refused: ${toolName} needs a path inside the task's scope.` };
			}
			const resolved = resolveInScope(rawPath, this.options.scopeRoot, this.options.workspace);
			if (resolved === undefined) return this.refuseScope(toolName, rawPath);
			args.path = resolved;
			return { ok: true, args };
		}

		const explicitPath = typeof args.path === "string" && args.path.length > 0 ? args.path : undefined;
		const rawPath = explicitPath ?? this.options.scopeRoot;
		const resolved = resolveInScope(rawPath, this.options.scopeRoot, this.options.workspace);
		if (resolved === undefined) return this.refuseScope(toolName, rawPath);
		args.path = resolved;
		return { ok: true, args };
	}

	private refuseScope(toolName: string, rawPath: string): ScopeDecision {
		this.scopeRefusals.push(`${toolName} ${rawPath}`);
		return {
			ok: false,
			reason: `Refused: \`${rawPath}\` is outside the task's scope (${this.options.scopeRoot}). Read only inside the scope, or report the rest under unchecked.`,
		};
	}

	private finishTurn(turn: AgentTurnContext): { action: "continue" | "end" } | undefined {
		// A failed request is judged in finish(), once retries are over.
		this.addUsage(turn.message.usage);
		if (this.budgetHit === undefined && this.tokensUsed() >= this.options.budget.maxTokens) {
			this.budgetHit = "tokens";
		}
		const maxCost = this.options.budget.maxCost;
		if (this.budgetHit === undefined && maxCost !== undefined && (this.usage?.cost.total ?? 0) >= maxCost) {
			this.budgetHit = "cost";
		}
		if (this.budgetHit === undefined && this.elapsedMs() >= this.options.budget.timeoutMs) {
			this.budgetHit = "time";
		}
		// A time stop ends here: there is no time left for a report request. Token and tool-call
		// stops continue naturally when the turn had tool calls, and prepareNextTurn disables tools.
		if (this.timedOut || this.budgetHit === "time") return { action: "end" };
		// Once tools are off, a model that still asks for one gets no further request: end with the
		// partial answer instead of looping on a tool it no longer has.
		if (this.toolsDisabled && turn.message.content.some((part) => part.type === "toolCall")) {
			return { action: "end" };
		}
		return undefined;
	}

	private prepareNextTurn(
		turn: PrepareNextTurnContext,
		budget: TaskBudget,
		trace: string,
	): AgentLoopTurnUpdate | undefined {
		if (this.budgetHit === undefined || this.toolsDisabled) return undefined;
		this.toolsDisabled = true;
		return {
			context: { ...turn.context, tools: [] },
			messages: [budgetNotice(this.budgetHit, budget, trace)],
		};
	}

	private addUsage(usage: Usage | undefined): void {
		if (!usage) return;
		this.usage = this.usage ? combineUsage(this.usage, usage) : usage;
	}

	private tokensUsed(): number {
		return (this.usage?.input ?? 0) + (this.usage?.output ?? 0);
	}

	private elapsedMs(): number {
		return performance.now() - this.startedAt;
	}

	private finish(): DelegateRun {
		const messages = this.agent.state.messages;
		const usage = usageFromMessages(messages, this.toolCalls, Math.round(this.elapsedMs()));
		const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
		if (
			!this.parentCancelled &&
			!this.timedOut &&
			lastAssistant?.role === "assistant" &&
			lastAssistant.stopReason === "error"
		) {
			this.failure ??= lastAssistant.errorMessage ?? "The model request failed.";
		}

		let status: TaskStatus = "completed";
		let stopReason: StopReason | undefined;
		if (this.parentCancelled) {
			status = "cancelled";
			stopReason = "cancelled";
		} else if (this.timedOut || this.budgetHit === "time") {
			status = "partial";
			stopReason = "time";
		} else if (this.failure !== undefined) {
			status = "failed";
			stopReason = "error";
		} else if (this.budgetHit !== undefined) {
			status = "partial";
			stopReason = this.budgetHit;
		} else if (lastAssistant?.role === "assistant" && lastAssistant.stopReason === "aborted") {
			status = "cancelled";
			stopReason = "cancelled";
		}
		return {
			messages,
			answer: lastAnswerText(messages),
			status,
			...(stopReason ? { stopReason } : {}),
			...(this.failure ? { error: this.failure } : {}),
			usage,
			scopeRefusals: [...this.scopeRefusals],
		};
	}
}

/** Sum the child's assistant usage and counts into the form the task result and parent use. */
function usageFromMessages(messages: readonly AgentMessage[], toolCalls: number, durationMs: number): TaskUsage {
	let provider: Usage | undefined;
	let requests = 0;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		requests += 1;
		provider = provider ? combineUsage(provider, message.usage) : message.usage;
	}
	const usage = provider ?? zeroUsage();
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		totalTokens: usage.totalTokens,
		cost: usage.cost.total,
		requests,
		toolCalls,
		durationMs,
		provider: usage,
	};
}

/** The last assistant text that is not only tool calls, capped for the report. */
function lastAnswerText(messages: readonly AgentMessage[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const text = message.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();
		if (text.length > 0)
			return text.length <= MAX_REPORT_CHARS ? text : `${text.slice(0, MAX_REPORT_CHARS)}\n... (truncated)`;
	}
	return undefined;
}

function budgetNotice(
	reason: "tokens" | "toolCalls" | "time" | "cost",
	budget: TaskBudget,
	trace: string,
): AgentMessage {
	const detail =
		reason === "tokens"
			? `the token budget (${budget.maxTokens} tokens)`
			: reason === "toolCalls"
				? `the tool-call budget (${budget.maxToolCalls} calls)`
				: reason === "cost"
					? `the cost budget ($${budget.maxCost})`
					: `the time budget (${budget.timeoutMs / 1000}s)`;
	return {
		role: "custom",
		customType: "delegate-budget",
		content: `Tools are disabled: ${detail} is used up (trace ${trace}). Write the report format now with the partial result you have, and list what remains unchecked.`,
		display: false,
		timestamp: Date.now(),
	};
}
