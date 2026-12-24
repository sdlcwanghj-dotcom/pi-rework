/**
 * Shared setup of the delegate benchmark (`delegate-bench.ts`) and evaluation (`delegate-eval.ts`):
 * a session with the delegate extension and the real OS sandbox, a faux parent that issues one
 * `task` call, git helpers, and the records the scripts read back.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { contentText, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getModel, type ToolResultMessage } from "@earendil-works/pi-ai/compat";
import type { ExtensionFactory, ProviderConfig } from "../src/core/extensions/types.ts";
import type { Settings } from "../src/core/settings-manager.ts";
import { createToolSandbox, type ToolSandbox } from "../src/core/tool-sandbox.ts";
import { createDelegateExtension } from "../src/extensions/delegate/index.ts";
import { READ_ONLY_TOOLS } from "../src/extensions/delegate/limits.ts";
import type { TaskResult } from "../src/extensions/delegate/report.ts";
import { createHarness, getToolResult, type Harness } from "./suite/harness.ts";

/** One child tool result, as the delegate's child saw it. */
export interface ChildResult {
	toolName: string;
	isError: boolean;
	text: string;
}

/** A session ready to run one `task` call, with what its child did recorded. */
export interface DelegateRun {
	harness: Harness;
	childResults: ChildResult[];
}

/** The real sandbox of this machine, or undefined where it has none (the scripts then report and skip). */
export function realSandbox(homeDir?: string): ToolSandbox | undefined {
	return createToolSandbox(homeDir === undefined ? {} : { homeDir }).sandbox;
}

/** What a delegate session differs in: its sandbox, settings, extra extensions, and faux models. */
export interface DelegateSessionOptions {
	sandbox?: ToolSandbox;
	settings?: Partial<Settings>;
	/** Extra extensions, such as the provider of a real model. */
	extensions?: ExtensionFactory[];
	/** Faux models of the parent's provider; the first is the parent's model. */
	models?: { id: string }[];
}

/** A session with the delegate extension and the default policy, recording what its child did. */
export async function delegateSession(options: DelegateSessionOptions = {}): Promise<DelegateRun> {
	const childResults: ChildResult[] = [];
	const harness = await createHarness({
		initialActiveToolNames: [...READ_ONLY_TOOLS, "task"],
		extensionFactories: [
			createDelegateExtension(),
			(pi) => {
				pi.on("tool_result", (event) => {
					if (event.agentId === undefined) return;
					childResults.push({
						toolName: event.toolName,
						isError: event.isError,
						text: contentText(event.content),
					});
				});
			},
			...(options.extensions ?? []),
		],
		toolSandbox: options.sandbox,
		useDefaultToolPolicy: true,
		...(options.settings ? { settings: options.settings } : {}),
		...(options.models ? { provider: "faux-bench", models: options.models } : {}),
	});
	await harness.session.bindExtensions({});
	return { harness, childResults };
}

/** The faux parent's call of `task` with one task. */
export function taskCall(task: Record<string, string | number>): ReturnType<typeof fauxAssistantMessage> {
	return fauxAssistantMessage(
		[fauxToolCall("task", { tasks: [{ scope: ".", stop: "Stop once answered.", ...task }] })],
		{
			stopReason: "toolUse",
		},
	);
}

/** The `task` result of the session's last call. */
export function taskResult(harness: Harness): { message: ToolResultMessage; task: TaskResult } {
	const message = getToolResult(harness, "task");
	const details = message.details as unknown as { tasks: TaskResult[] };
	return { message, task: details.tasks[0] as TaskResult };
}

/** Run git in `cwd` with a fixed identity and no hooks; returns its stdout. */
export function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		"git",
		[
			"-C",
			cwd,
			"-c",
			"user.name=bench",
			"-c",
			"user.email=bench@localhost",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{ encoding: "utf-8" },
	);
}

/** Worktrees git knows for the repository at `cwd`, the main one included. */
export function worktreeCount(cwd: string): number {
	return git(cwd, "worktree", "list").trim().split("\n").length;
}

/**
 * An extension that registers a provider from the user's `models.json`, read in memory: the key
 * never lands in another file. Throws when the provider or model is missing.
 */
export function userProvider(provider: string, modelId: string): ExtensionFactory {
	const candidates = [
		join(homedir(), ".pi-rework", "agent", "models.json"),
		join(homedir(), ".pi", "agent", "models.json"),
	];
	for (const path of candidates) {
		let config: ProviderConfig | undefined;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf-8")) as { providers?: Record<string, ProviderConfig> };
			config = parsed.providers?.[provider];
		} catch {
			continue;
		}
		if (config?.models?.some((model) => model.id === modelId)) {
			const found = withModelDefaults(config);
			return (pi) => pi.registerProvider(provider, found);
		}
	}
	throw new Error(`No ${provider}/${modelId} in ${candidates.join(" or ")}`);
}

/**
 * `models.json` lets a model omit its input types and prices; a provider registered from an
 * extension must state both. Missing prices come from the built-in OpenAI entry of the same id,
 * so costs are estimates at list price, or zero when there is none.
 */
function withModelDefaults(config: ProviderConfig): ProviderConfig {
	return {
		...config,
		models: (config.models ?? []).map((model) => ({
			...model,
			input: model.input ?? ["text"],
			cost: model.cost ??
				getModel("openai", model.id as never)?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})) as ProviderConfig["models"],
	};
}

/** Median and 95th percentile of `samples`, in their unit. */
export function percentiles(samples: readonly number[]): { median: number; p95: number } {
	const sorted = [...samples].sort((a, b) => a - b);
	const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number;
	return { median: at(0.5), p95: at(0.95) };
}
