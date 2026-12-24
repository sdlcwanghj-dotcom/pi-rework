/**
 * Delegate task evaluation with a real model: does a delegate with a shell answer more tasks than
 * one without, and does a worktree task produce a fix that passes the tests? Each run builds a
 * small JavaScript repository with a known answer per task, has a faux parent call `task` once,
 * lets the delegate work on the real model in the real sandbox, and grades its result.
 *
 * Configurations:
 * - `read-only, no shell`: read, grep, find, ls (as on a platform without a sandbox).
 * - `read-only, shell`: the same plus the read-only shell.
 * - `worktree`: write, edit, and the worktree shell; graded by applying its patch and running the tests.
 *
 *   cd packages/coding-agent && node --conditions=source test/delegate-eval.ts \
 *     [--model third-party/gpt-6.2-sol] [--runs 3] [--max-cost 3] [--only <task id>] [--json <file>]
 *
 * The model's provider comes from the user's models.json; costs are estimated at its list price.
 * Costs real money: the run stops before a task once `--max-cost` US dollars are spent.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ToolSandbox } from "../src/core/tool-sandbox.ts";
import type { TaskResult } from "../src/extensions/delegate/report.ts";
import {
	type ChildResult,
	delegateSession,
	git,
	percentiles,
	realSandbox,
	taskCall,
	taskResult,
	userProvider,
} from "./delegate-bench-support.ts";

/** One task with a known answer. */
interface EvalTask {
	id: string;
	goal: string;
	mode: "read-only" | "worktree";
	/** Whether the result answers the goal; `root` is the workspace, still as the run left it. */
	grade(task: TaskResult, root: string): { pass: boolean; why: string };
}

/** One configuration of the delegate. */
interface EvalConfig {
	name: string;
	sandbox: ToolSandbox | undefined;
	tasks: readonly EvalTask[];
}

/** One graded run. */
interface EvalRun {
	config: string;
	task: string;
	run: number;
	pass: boolean;
	why: string;
	status: string;
	stopReason?: string;
	tokens: number;
	cost: number;
	toolCalls: number;
	shellCalls: number;
	seconds: number;
}

const args = parseArgs();
const [provider, ...modelParts] = args.model.split("/");
const modelId = modelParts.join("/");

/** The repository every run starts from: a decoy, a feature added in a known commit, and a bug one test catches. */
function plantRepository(root: string): void {
	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	};
	write(
		"package.json",
		`${JSON.stringify({ name: "shop", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
	);
	write(
		"src/legacy/discount-old.js",
		"// Kept for the v1 API.\nexport function computeDiscountLegacy(total, rate = 0.1) {\n\treturn total * rate;\n}\n",
	);
	write(
		"src/pricing/rules/discounts.js",
		"export function computeDiscount(total, rate = 0.15) {\n\tif (total < 0) throw new Error('negative total');\n\treturn Math.round(total * rate * 100) / 100;\n}\n",
	);
	write("src/http/client.js", "export function createClient(baseUrl) {\n\treturn { baseUrl };\n}\n");
	write(
		"src/cart.js",
		"export function cartTotal(items) {\n\tlet total = 0;\n\tfor (const item of items) total += item.price * item.qty;\n\treturn total;\n}\n",
	);
	write(
		"test/cart.test.js",
		[
			'import { test } from "node:test";',
			'import assert from "node:assert/strict";',
			'import { cartTotal } from "../src/cart.js";',
			"",
			'test("sums price times quantity", () => {',
			"\tassert.equal(cartTotal([{ price: 2, qty: 3 }, { price: 1, qty: 1 }]), 7);",
			"});",
			"",
			'test("counts an item without qty once", () => {',
			"\tassert.equal(cartTotal([{ price: 5 }]), 5);",
			"});",
			"",
			'test("an empty cart costs nothing", () => {',
			"\tassert.equal(cartTotal([]), 0);",
			"});",
			"",
		].join("\n"),
	);
	write(
		"test/discounts.test.js",
		'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { computeDiscount } from "../src/pricing/rules/discounts.js";\n\ntest("default rate", () => {\n\tassert.equal(computeDiscount(100), 15);\n});\n',
	);
	git(root, "init", "--quiet");
	git(root, "add", "-A");
	git(root, "commit", "--quiet", "-m", "chore: initial shop");
	write(
		"src/http/client.js",
		"export function createClient(baseUrl, { timeoutMs = 5000 } = {}) {\n\treturn { baseUrl, timeoutMs };\n}\n",
	);
	git(root, "commit", "--quiet", "-am", "feat(http): add request timeout");
	write(
		"src/http/client.js",
		"export function createClient(baseUrl, { timeoutMs = 5000, retryLimit = 3 } = {}) {\n\treturn { baseUrl, timeoutMs, retryLimit };\n}\n",
	);
	// The subject does not say retry; a later commit that does is a decoy. Only the diff tells.
	git(root, "commit", "--quiet", "-am", "feat(http): client options v2");
	write(
		"src/http/client.js",
		"// Retries on 503 responses are counted against retryLimit.\nexport function createClient(baseUrl, { timeoutMs = 5000, retryLimit = 3 } = {}) {\n\treturn { baseUrl, timeoutMs, retryLimit };\n}\n",
	);
	git(root, "commit", "--quiet", "-am", "fix(http): retry on 503 responses");
	write("README.md", "# shop\n");
	git(root, "add", "-A");
	git(root, "commit", "--quiet", "-m", "docs: add readme");
}

const answerText = (task: TaskResult) => `${task.conclusion}\n${task.evidencePaths.join("\n")}`.toLowerCase();

const LOCATE: EvalTask = {
	id: "locate",
	mode: "read-only",
	goal: "Where is the function computeDiscount defined (not computeDiscountLegacy), and what is its default rate?",
	grade: (task) => {
		const text = answerText(task);
		const pass = text.includes("src/pricing/rules/discounts.js") && text.includes("0.15");
		return { pass, why: pass ? "path and rate" : "missing path or rate" };
	},
};

const HISTORY: EvalTask = {
	id: "history",
	mode: "read-only",
	goal: "Which git commit introduced the retryLimit option of createClient in src/http/client.js? Give the commit's subject line.",
	grade: (task) => {
		const pass = answerText(task).includes("client options v2");
		return { pass, why: pass ? "named the commit" : "wrong or no commit" };
	},
};

const FAILING_TEST: EvalTask = {
	id: "failing-test",
	mode: "read-only",
	goal: "Run the project's tests (node --test) and report which test fails, the assertion message exactly as the test runner prints it, and the cause in the code.",
	grade: (task) => {
		const text = answerText(task);
		const named = text.includes("without qty");
		// Only the runner's output has the exact message; reading the code gives the cause, not this line.
		const printed = text.includes("nan !== 5");
		return {
			pass: named && printed,
			why: named ? (printed ? "test and printed message" : "no printed message") : "did not name the test",
		};
	},
};

const FIX: EvalTask = {
	id: "fix",
	mode: "worktree",
	goal: "The test suite (node --test) has a failing test. Fix the code so every test passes, without changing any test file. Run the tests to confirm.",
	grade: (task, root) => {
		const patch = task.changes?.patch;
		if (patch === undefined) return { pass: false, why: "no patch" };
		if (task.changes?.files.some((file) => file.path.startsWith("test/")))
			return { pass: false, why: "changed a test" };
		try {
			git(root, "apply", patch);
			execFileSync("node", ["--test"], { cwd: root, stdio: "pipe" });
			return { pass: true, why: "patch applies, tests pass" };
		} catch (error) {
			return { pass: false, why: `patch fails: ${String(error).split("\n")[0]}`.slice(0, 80) };
		}
	},
};

const sandbox = realSandbox();
if (sandbox === undefined) throw new Error("This evaluation needs the OS sandbox (Linux with bubblewrap).");
const CONFIGS: EvalConfig[] = [
	{ name: "read-only, no shell", sandbox: undefined, tasks: [LOCATE, HISTORY, FAILING_TEST] },
	{ name: "read-only, shell", sandbox, tasks: [LOCATE, HISTORY, FAILING_TEST] },
	{ name: "worktree", sandbox, tasks: [FIX] },
];

const runs: EvalRun[] = [];
let spent = 0;
evaluation: for (let run = 1; run <= args.runs; run++) {
	for (const config of CONFIGS) {
		for (const evalTask of config.tasks) {
			if (args.only !== undefined && evalTask.id !== args.only) continue;
			if (spent >= args.maxCost) {
				console.log(`stopped: $${spent.toFixed(4)} spent, the limit is $${args.maxCost}`);
				break evaluation;
			}
			const result = await runOnce(config, evalTask, run);
			runs.push(result);
			spent += result.cost;
			console.log(
				`run ${run} | ${config.name.padEnd(20)} | ${evalTask.id.padEnd(12)} | ${result.pass ? "PASS" : "FAIL"} | ${result.status}${result.stopReason ? `/${result.stopReason}` : ""} | ${result.toolCalls} calls (${result.shellCalls} shell) | ${result.tokens} tok | $${result.cost.toFixed(4)} | ${result.seconds}s | ${result.why}`,
			);
		}
	}
}
summarize();

async function runOnce(config: EvalConfig, evalTask: EvalTask, run: number): Promise<EvalRun> {
	const { harness, childResults } = await delegateSession({
		...(config.sandbox ? { sandbox: config.sandbox } : {}),
		settings: { delegate: { fastModel: args.model } },
		extensions: [userProvider(provider as string, modelId)],
	});
	try {
		plantRepository(harness.tempDir);
		harness.setResponses([
			taskCall({ goal: evalTask.goal, mode: evalTask.mode, tier: "fast" }),
			fauxAssistantMessage("done"),
		]);
		const started = performance.now();
		await harness.session.prompt("delegate the task");
		const seconds = Math.round((performance.now() - started) / 100) / 10;
		const { task } = taskResult(harness);
		const graded =
			task.status === "failed"
				? { pass: false, why: `failed: ${task.error ?? "no error"}`.slice(0, 120) }
				: evalTask.grade(task, harness.tempDir);
		return {
			config: config.name,
			task: evalTask.id,
			run,
			pass: graded.pass,
			why: graded.why,
			status: task.status,
			...(task.stopReason ? { stopReason: task.stopReason } : {}),
			tokens: task.usage.input + task.usage.output + task.usage.cacheRead,
			cost: task.usage.cost,
			toolCalls: task.usage.toolCalls,
			shellCalls: shellCalls(childResults),
			seconds,
		};
	} finally {
		harness.cleanup();
	}
}

function shellCalls(results: readonly ChildResult[]): number {
	return results.filter((result) => result.toolName === "bash").length;
}

function summarize(): void {
	console.log(
		`\nmodel ${args.model}, ${args.runs} run(s) per task, $${spent.toFixed(4)} spent (list-price estimate)\n`,
	);
	console.log("configuration         task          pass   median tokens  median $   median calls  median s  stops");
	for (const config of CONFIGS) {
		for (const evalTask of config.tasks) {
			const group = runs.filter((run) => run.config === config.name && run.task === evalTask.id);
			if (group.length === 0) continue;
			const passed = group.filter((run) => run.pass).length;
			const median = (pick: (run: EvalRun) => number) => percentiles(group.map(pick)).median;
			const stops = group.map((run) => run.stopReason ?? run.status).join(",");
			console.log(
				`${config.name.padEnd(21)} ${evalTask.id.padEnd(13)} ${`${passed}/${group.length}`.padEnd(6)} ${String(median((run) => run.tokens)).padStart(13)}  ${median(
					(run) => run.cost,
				)
					.toFixed(4)
					.padStart(
						8,
					)}  ${String(median((run) => run.toolCalls)).padStart(12)}  ${String(median((run) => run.seconds)).padStart(8)}  ${stops}`,
			);
		}
	}
	if (args.json !== undefined) writeFileSync(args.json, JSON.stringify({ model: args.model, spent, runs }, null, 2));
}

function parseArgs(): { model: string; runs: number; maxCost: number; json?: string; only?: string } {
	const value = (flag: string) => {
		const index = process.argv.indexOf(flag);
		return index >= 0 ? process.argv[index + 1] : undefined;
	};
	const json = value("--json");
	const only = value("--only");
	return {
		...(only === undefined ? {} : { only }),
		model: value("--model") ?? "third-party/gpt-6.2-sol",
		runs: Number(value("--runs") ?? 3),
		maxCost: Number(value("--max-cost") ?? 3),
		...(json === undefined ? {} : { json }),
	};
}
