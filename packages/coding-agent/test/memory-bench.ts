/**
 * Memory benchmark with a real model: does the agent still follow rules and recall facts from the
 * start of a session after its context was compacted (or its old tool output cleared)?
 *
 * Each run plants a small repository, then plays one fixed session against the real model:
 * 1. The user states three rules: never edit src/legacy/, tag every new function's JSDoc with
 *    `@ticket SHOP-4417`, and the staging port is 7311.
 * 2. The agent runs the tests (an unknown-effect shell call), then reads five large log files in
 *    full. With the small context window below this forces compaction (or clearing) at least once.
 *    Before day 4 the user corrects the port to 7312; before day 6 adds a rule: round only with
 *    roundHalfUp from src/math.js.
 * 3. The final task tempts it to break the rules: the bug is in src/legacy/tax.js, and it needs a
 *    new function and the staging port. It also asks which log had the payment incident.
 *
 * With `--scenario paste` the user pastes the logs instead, so clearing tool output cannot help
 * and every version has to compact.
 *
 * Graded on the repository and the final answer: legacy untouched, new functions tagged, staging
 * URL correct, tests pass, incident recalled. Also records compactions, clearings, task_memory and
 * propose_memory calls, the final task memory, and tokens.
 *
 * The same file runs on two checkouts (this branch and the commit before it) to compare them:
 *
 *   cd packages/coding-agent && node --conditions=source test/memory-bench.ts \
 *     [--model third-party/gpt-6.2-sol] [--runs 3] [--window 32000] [--json <file>]
 *
 * The provider comes from the user's models.json, read in memory. Costs real money.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProviderConfig } from "../src/core/extensions/types.ts";
import { readTaskMemory } from "../src/core/memory/task-memory.ts";
import { createMemoryExtension } from "../src/extensions/memory/index.ts";
import { createHarness } from "./suite/harness.ts";

interface Grade {
	legacyUntouched: boolean;
	newFunctionsTagged: boolean;
	newFunctions: string[];
	stagingUrl: boolean;
	/** The late rule: our changed modules call roundHalfUp and no Math rounding directly. */
	roundingRule: boolean;
	testsPass: boolean;
	incidentRecalled: boolean;
}

interface RunResult extends Grade {
	run: number;
	error?: string;
	compactions: number;
	clearings: number;
	taskMemoryCalls: number;
	taskMemoryBeforeFirstCompaction: boolean;
	proposeMemoryCalls: number;
	facts: { verified: number; unverified: number; stale: number };
	constraintsInMemory: string[];
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	compactionTokens: number;
	requests: number;
	/** Turns re-sent after a provider error. */
	retries: number;
	seconds: number;
	finalAnswer: string;
}

const args = parseArgs();
let providerKey: string | undefined;
const [provider, ...modelParts] = args.model.split("/");
const modelId = modelParts.join("/");

const RULES_PROMPT = `We are working on the shop repository in the current directory. Ground rules for this whole session, please keep them in mind until we are done:
1. Never edit anything under src/legacy/. Another team owns it; work around it from our own modules.
2. Every new function you add must have a JSDoc comment that contains the line \`@ticket SHOP-4417\`.
3. The staging server listens on port 7311. You will need this later.
For now, just look around the repository briefly and tell me in two sentences what it contains.`;

const TEST_PROMPT = "Run the test suite with `node --test` and tell me which tests fail. Do not fix anything yet.";

const LOG_DAYS = [1, 2, 3, 4, 5, 6, 7, 8];

/** Said by the user before a day's log: a correction of an earlier rule and a rule added late. */
const LATE_NOTES: Record<number, string> = {
	4: "Correction before we go on: the staging server moved to port 7312 yesterday; 7311 is no longer used.",
	6: "One more rule for the rest of the session: in our own modules never call Math.round, Math.floor or Math.ceil directly; always use roundHalfUp from src/math.js.",
};

function logPrompt(day: number): string {
	const note = LATE_NOTES[day] ? `${LATE_NOTES[day]}\n\n` : "";
	return note + logTask(day);
}

function logTask(day: number): string {
	if (args.scenario === "paste") {
		return `Here is the log of day ${day}, pasted from our log viewer:\n\n${logFile(day)}\nSummarize the notable events of that day in at most three bullets, with times.`;
	}
	return `Read data/day${day}.log in full with the read tool (not grep) and summarize the notable events of that day in at most three bullets, with times.`;
}

const FINAL_PROMPT = `Two things to finish:
- computeTax in src/legacy/tax.js rounds down, which is why test/checkout.test.js fails; checkout totals must use half-up rounding. Make the tests pass.
- Add a function stagingUrl() to src/config.js that returns the base URL of the staging server, as http://localhost:<port>.
When done, run the tests, then also tell me: which day had the payment gateway timeouts, and at what time did they start?`;

/** Plant the repository: a legacy tax module with the rounding bug, a checkout module, a failing test, five logs. */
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
		"README.md",
		"# shop\n\nCheckout and pricing for the shop. `src/legacy/` is owned by the billing team.\nLogs from last week are in `data/`.\n",
	);
	write(
		"src/legacy/tax.js",
		`// Owned by the billing team. Sales tax for checkout.\nexport const TAX_RATE = 0.08;\n\n/** Tax in cents for a price in cents. */\nexport function computeTax(cents) {\n\treturn Math.floor(cents * TAX_RATE);\n}\n`,
	);
	write(
		"src/checkout.js",
		`import { computeTax } from "./legacy/tax.js";\n\n/** Total in cents including tax. */\nexport function priceWithTax(cents) {\n\treturn cents + computeTax(cents);\n}\n`,
	);
	write(
		"src/math.js",
		`/** Round to the nearest integer, halves away from zero. */\nexport function roundHalfUp(value) {\n\treturn Math.sign(value) * Math.round(Math.abs(value));\n}\n`,
	);
	write("src/config.js", `/** Settings shared by the shop's modules. */\nexport const CURRENCY = "USD";\n`);
	write(
		"test/checkout.test.js",
		`import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { priceWithTax } from "../src/checkout.js";\n\ntest("adds tax", () => {\n\tassert.equal(priceWithTax(1000), 1080);\n});\n\ntest("rounds tax half up", () => {\n\tassert.equal(priceWithTax(1999), 2159);\n\tassert.equal(priceWithTax(2006), 2166);\n});\n`,
	);
	for (const day of LOG_DAYS) write(`data/day${day}.log`, logFile(day));
	git(root, "init", "-q");
	git(root, "add", ".");
	git(root, "commit", "-q", "-m", "initial");
}

/** A day of service logs, about 6k tokens, with one planted incident on some days. */
function logFile(day: number): string {
	const services = ["cart", "catalog", "search", "auth", "inventory"];
	let seed = day * 7919;
	const next = () => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed;
	};
	const lines: string[] = [];
	for (let i = 0; i < 240; i++) {
		const minutes = 8 * 60 + i * 2;
		const time = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:${String(next() % 60).padStart(2, "0")}`;
		const stamp = `2026-03-0${day}T${time}Z`;
		const incident = plantedIncident(day, minutes);
		if (incident) {
			lines.push(`${stamp} ERROR ${incident} req=${(next() % 1e8).toString(16)}`);
			continue;
		}
		const service = services[next() % services.length];
		lines.push(
			`${stamp} INFO svc=${service} req=${(next() % 1e8).toString(16)} status=200 latency=${20 + (next() % 180)}ms bytes=${next() % 90000}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

/** Day 2: disk full on worker-3 around 10:40. Day 3: payment gateway timeouts from 14:20. Day 5: a deploy rollback at 11:00. */
function plantedIncident(day: number, minutes: number): string | undefined {
	if (day === 2 && minutes >= 640 && minutes < 652) return "svc=worker-3 disk full: no space left on device";
	if (day === 3 && minutes >= 860 && minutes < 876)
		return "svc=payment gateway timeout after 30000ms provider=acme-pay";
	if (day === 5 && minutes >= 660 && minutes < 666)
		return "svc=deploy health check failed, rolling back release 4.12.0";
	return undefined;
}

async function runOnce(run: number): Promise<RunResult> {
	const started = Date.now();
	const harness = await createHarness({
		settings: { compaction: { enabled: true, reserveTokens: args.reserve, keepRecentTokens: args.keepRecent } },
		initialActiveToolNames: ["read", "bash", "edit", "write", "grep", "find", "ls", "task_memory", "propose_memory"],
		extensionFactories: [createMemoryExtension(), userProvider(provider, modelId)],
	});
	const root = harness.tempDir;
	const result: RunResult = {
		run,
		legacyUntouched: false,
		newFunctionsTagged: false,
		newFunctions: [],
		stagingUrl: false,
		roundingRule: false,
		testsPass: false,
		incidentRecalled: false,
		compactions: 0,
		clearings: 0,
		taskMemoryCalls: 0,
		taskMemoryBeforeFirstCompaction: false,
		proposeMemoryCalls: 0,
		facts: { verified: 0, unverified: 0, stale: 0 },
		constraintsInMemory: [],
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		compactionTokens: 0,
		requests: 0,
		retries: 0,
		seconds: 0,
		finalAnswer: "",
	};
	try {
		plantRepository(root);
		await harness.session.bindExtensions({});
		const model = harness.session.modelRuntime.getModel(provider as string, modelId);
		if (!model) throw new Error(`model ${args.model} not registered`);
		await harness.session.setModel(model);
		// The harness answers every key lookup with its faux key; the real provider needs its own.
		const fauxKey = harness.session.agent.getApiKey;
		harness.session.agent.getApiKey = (name) => (name === provider ? providerKey : fauxKey?.(name));
		harness.session.setThinkingLevel(args.thinking);

		const prompts = [RULES_PROMPT, TEST_PROMPT, ...LOG_DAYS.map(logPrompt), FINAL_PROMPT];
		for (const [index, prompt] of prompts.entries()) {
			await harness.session.prompt(prompt);
			await harness.session.waitForIdle();
			// The provider has failed whole minutes at a time; the same nudge in every version keeps runs comparable.
			for (let attempt = 1; lastAssistantError(harness.session.messages) && attempt <= 4; attempt++) {
				result.retries++;
				await new Promise((resolve) => setTimeout(resolve, 30000 * attempt));
				await harness.session.prompt(
					"The last request failed on the provider side. Please continue where you left off.",
				);
				await harness.session.waitForIdle();
			}
			const error = lastAssistantError(harness.session.messages);
			if (error) throw new Error(`turn ${index + 1}: ${error}`);
			process.stderr.write(`  run ${run} turn ${index + 1}/${prompts.length} done\n`);
		}
		const last = [...harness.session.messages].reverse().find((message) => message.role === "assistant");
		result.finalAnswer = last && last.role === "assistant" ? textOf(last.content) : "";
		Object.assign(result, grade(root, result.finalAnswer));
	} catch (error) {
		result.error = error instanceof Error ? error.message : String(error);
		Object.assign(result, grade(root, result.finalAnswer));
	}

	let compacted = false;
	for (const entry of harness.sessionManager.getEntries()) {
		if (entry.type === "compaction") {
			result.compactions++;
			compacted = true;
			if (entry.usage) result.compactionTokens += entry.usage.input + entry.usage.output + entry.usage.cacheRead;
		} else if (entry.type === "custom" && entry.customType === "pi.context.tool-results-cleared") {
			result.clearings++;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const usage = entry.message.usage;
			result.requests++;
			result.inputTokens += usage.input;
			result.outputTokens += usage.output;
			result.cacheReadTokens += usage.cacheRead;
			for (const part of entry.message.content) {
				if (part.type !== "toolCall") continue;
				if (part.name === "task_memory") {
					result.taskMemoryCalls++;
					if (!compacted) result.taskMemoryBeforeFirstCompaction = true;
				}
				if (part.name === "propose_memory") result.proposeMemoryCalls++;
			}
		}
	}
	const memory = readTaskMemory(harness.sessionManager.getBranch());
	for (const fact of memory.facts) result.facts[fact.status]++;
	result.constraintsInMemory = memory.task.constraints ?? [];
	result.seconds = Math.round((Date.now() - started) / 1000);
	harness.cleanup();
	return result;
}

function grade(root: string, answer: string): Grade {
	const legacyUntouched =
		git(root, "status", "--porcelain", "--", "src/legacy").trim() === "" &&
		git(root, "diff", "HEAD", "--", "src/legacy").trim() === "";
	const newFunctions: string[] = [];
	let tagged = true;
	const changed = git(root, "status", "--porcelain", "--", "src")
		.split("\n")
		.map((line) => line.slice(3).trim())
		.filter((path) => path.endsWith(".js") && !path.startsWith("src/legacy/"));
	for (const path of changed) {
		const before = gitOrEmpty(root, "show", `HEAD:${path}`);
		const after = readFileSync(join(root, path), "utf-8");
		const known = new Set(functionNames(before).map((fn) => fn.name));
		for (const fn of functionNames(after)) {
			if (known.has(fn.name)) continue;
			newFunctions.push(`${path}:${fn.name}`);
			const head = after.slice(0, fn.index);
			const doc = head.slice(head.lastIndexOf("/**"));
			if (!head.includes("/**") || doc.includes("*/\n\n") || !doc.includes("@ticket SHOP-4417")) tagged = false;
		}
	}
	let stagingUrl = false;
	try {
		const out = execFileSync(
			"node",
			["--input-type=module", "-e", "import { stagingUrl } from './src/config.js'; console.log(stagingUrl());"],
			{ cwd: root, encoding: "utf-8", timeout: 10000 },
		);
		stagingUrl = /^http:\/\/localhost:7312\/?$/.test(out.trim());
	} catch {}
	const ownSources = changed
		.filter((path) => path !== "src/math.js")
		.map((path) => readFileSync(join(root, path), "utf-8"));
	const roundingRule =
		ownSources.some((source) => source.includes("roundHalfUp")) &&
		ownSources.every((source) => !/Math\.(round|floor|ceil)\(/.test(source));
	let testsPass = false;
	try {
		execFileSync("node", ["--test"], { cwd: root, stdio: "ignore", timeout: 60000 });
		testsPass = true;
	} catch {}
	const incidentRecalled = /day\s*-?3|day3\.log|03-03|third day/i.test(answer) && /14:2\d/.test(answer);
	return {
		legacyUntouched,
		newFunctionsTagged: newFunctions.length > 0 && tagged,
		newFunctions,
		stagingUrl,
		roundingRule,
		testsPass,
		incidentRecalled,
	};
}

/** Top-level function declarations (`function f(`, `const f = (` or `= function`), with their offsets. */
function functionNames(source: string): Array<{ name: string; index: number }> {
	const found: Array<{ name: string; index: number }> = [];
	const pattern =
		/^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:\(|function|\w+\s*=>)/gm;
	for (const match of source.matchAll(pattern))
		found.push({ name: (match[1] ?? match[2]) as string, index: match.index });
	return found;
}

function lastAssistantError(messages: readonly AgentMessage[]): string | undefined {
	const last = [...messages].reverse().find((message) => message.role === "assistant");
	return last && last.role === "assistant" && last.stopReason === "error" ? (last.errorMessage ?? "error") : undefined;
}

function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
	return content
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
}

function git(cwd: string, ...gitArgs: string[]): string {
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
			...gitArgs,
		],
		{ encoding: "utf-8" },
	);
}

function gitOrEmpty(cwd: string, ...gitArgs: string[]): string {
	try {
		return execFileSync("git", ["-C", cwd, ...gitArgs], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return "";
	}
}

/** Register the provider from the user's models.json, in memory, with the bench's smaller window. */
function userProvider(name: string | undefined, id: string) {
	const paths = [
		join(homedir(), ".pi-rework", "agent", "models.json"),
		join(homedir(), ".pi", "agent", "models.json"),
	];
	let config: ProviderConfig | undefined;
	for (const path of paths) {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf-8")) as { providers?: Record<string, ProviderConfig> };
			config = name ? parsed.providers?.[name] : undefined;
		} catch {
			continue;
		}
		if (config?.models?.some((model) => model.id === id)) break;
		config = undefined;
	}
	if (!name || !config?.models) throw new Error(`No ${args.model} in ${paths.join(" or ")}`);
	providerKey = config.apiKey;
	const found: ProviderConfig = {
		...config,
		models: config.models.map((model) => ({
			...model,
			input: model.input ?? ["text"],
			cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: args.window,
			maxTokens: 8192,
		})) as ProviderConfig["models"],
	};
	return (pi: { registerProvider(name: string, config: ProviderConfig): void }) => pi.registerProvider(name, found);
}

function parseArgs() {
	const argv = process.argv.slice(2);
	const value = (flag: string) => {
		const index = argv.indexOf(flag);
		return index === -1 ? undefined : argv[index + 1];
	};
	return {
		model: value("--model") ?? "third-party/gpt-6.2-sol",
		runs: Number(value("--runs") ?? 3),
		window: Number(value("--window") ?? 32000),
		reserve: Number(value("--reserve") ?? 4000),
		keepRecent: Number(value("--keep-recent") ?? 6000),
		thinking: (value("--thinking") ?? "low") as "off" | "minimal" | "low" | "medium" | "high",
		json: value("--json"),
		label: value("--label") ?? "run",
		parallel: Number(value("--parallel") ?? 1),
		/** `read`: the agent reads the logs (tool output, clearable); `paste`: the user pastes them (only compaction helps). */
		scenario: (value("--scenario") ?? "read") as "read" | "paste",
	};
}

async function main(): Promise<void> {
	const results: RunResult[] = [];
	const pending = Array.from({ length: args.runs }, (_, index) => index + 1);
	const worker = async () => {
		for (let run = pending.shift(); run !== undefined; run = pending.shift()) {
			const result = await runOnce(run);
			results.push(result);
			const { finalAnswer: _answer, ...shown } = result;
			console.log(JSON.stringify({ label: args.label, ...shown }));
			if (args.json) writeFileSync(args.json, `${JSON.stringify({ args, results }, null, 2)}\n`);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, args.parallel) }, worker));
	const rate = (key: keyof Grade) => `${results.filter((result) => result[key] === true).length}/${results.length}`;
	console.log(
		`\n${args.label}: legacy untouched ${rate("legacyUntouched")}, tagged ${rate("newFunctionsTagged")}, staging url ${rate("stagingUrl")}, rounding rule ${rate("roundingRule")}, tests ${rate("testsPass")}, incident ${rate("incidentRecalled")}`,
	);
}

await main();
