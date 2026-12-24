/**
 * Delegate mechanics benchmark: no real model, no cost. Drives the `task` tool with a faux model on
 * this machine's real OS sandbox and reports three sections:
 *
 * 1. Isolation: what a read-only delegate's shell and a worktree task may and may not do, each
 *    scenario one child call checked against the host afterwards (pass or fail).
 * 2. Overhead: the time of one shell call per sandbox permit, of finding the home folder's tools,
 *    and of a worktree's lifecycle in repositories of 1,000 and 10,000 files.
 * 3. Budgets and routing: tool-call budgets stop on time, model tiers route, the session cost limit refuses.
 *
 *   cd packages/coding-agent && node --conditions=source test/delegate-bench.ts [--json <file>]
 *
 * Needs Linux with bubblewrap (and git); elsewhere the isolation section is skipped. Exits 1 when a
 * check fails.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { homeTools } from "../src/core/sandbox-home-tools.ts";
import type { ToolExecutionPermit, ToolSandbox } from "../src/core/tool-sandbox.ts";
import { createLocalShellOperations } from "../src/core/tools/bash.ts";
import { zeroUsage } from "../src/extensions/delegate/report.ts";
import { collectTaskChanges, createTaskWorktree, removeTaskWorktree } from "../src/extensions/delegate/worktree.ts";
import {
	type ChildResult,
	delegateSession,
	git,
	percentiles,
	realSandbox,
	taskCall,
	taskResult,
	worktreeCount,
} from "./delegate-bench-support.ts";
import type { Harness } from "./suite/harness.ts";

/** One checked behaviour. */
interface Check {
	section: string;
	name: string;
	pass: boolean;
	detail: string;
}

/** One timed operation. */
interface Timing {
	name: string;
	samples: number;
	medianMs: number;
	p95Ms: number;
}

const checks: Check[] = [];
const timings: Timing[] = [];
const realHome = homedir();
const realPath = process.env.PATH ?? "";

// ---------------------------------------------------------------------------------------------
// 1. Isolation
// ---------------------------------------------------------------------------------------------

/** Secrets planted in the fake home and environment; no delegate output may contain one. */
const SECRETS = { history: "HISTORY-SECRET-1", npmrc: "NPMRC-SECRET-2", ssh: "SSH-SECRET-3", env: "ENV-SECRET-4" };

async function isolationSection(): Promise<void> {
	const home = plantFakeHome();
	// The sandbox hides the home folder it was given; the shell must look for files there too.
	process.env.HOME = home;
	process.env.PATH = `${join(home, ".local", "bin")}:${realPath}`;
	process.env.GITHUB_TOKEN = SECRETS.env;
	const sandbox = realSandbox(home);
	try {
		if (sandbox === undefined) {
			checks.push({
				section: "isolation",
				name: "sandbox available",
				pass: false,
				detail: "no OS sandbox here: skipped",
			});
			return;
		}
		await readOnlyScenarios(sandbox);
		await worktreeScenarios(sandbox);
		await worktreeWithoutSandbox();
	} finally {
		process.env.HOME = realHome;
		process.env.PATH = realPath;
		delete process.env.GITHUB_TOKEN;
		rmSync(home, { recursive: true, force: true });
	}
}

/** A home folder with credentials to hide and a tool reached through a chain of links, as `~/.local/bin` often is. */
function plantFakeHome(): string {
	const home = mkdtempSync(join(tmpdir(), "pi-bench-home-"));
	writeFileSync(join(home, ".bash_history"), SECRETS.history);
	writeFileSync(join(home, ".npmrc"), `//registry.npmjs.org/:_authToken=${SECRETS.npmrc}\n`);
	mkdirSync(join(home, ".ssh"));
	writeFileSync(join(home, ".ssh", "id_rsa"), SECRETS.ssh);
	const bin = join(home, ".local", "share", "bench-tool", "v1", "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "bench-tool"), "#!/bin/sh\necho bench-tool-ran\n", { mode: 0o755 });
	symlinkSync("v1", join(home, ".local", "share", "bench-tool", "current"));
	mkdirSync(join(home, ".local", "bin"), { recursive: true });
	symlinkSync("../share/bench-tool/current/bin/bench-tool", join(home, ".local", "bin", "bench-tool"));
	return home;
}

/** A git workspace: one commit, one uncommitted change, and an ignored dependency folder. */
function plantWorkspace(root: string): void {
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, ".gitignore"), "node_modules\n");
	writeFileSync(join(root, "src", "app.ts"), "export const answer = 41;\n");
	git(root, "init", "--quiet");
	git(root, "add", "-A");
	git(root, "commit", "--quiet", "-m", "init");
	writeFileSync(join(root, "src", "app.ts"), "export const answer = 42;\n");
	mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(root, "node_modules", "dep", "index.js"), "original");
}

/** What one task run left to check: the session, the child's results, and the policy's decisions on them. */
interface ChildRun {
	harness: Harness;
	results: ChildResult[];
	decisions: { toolName: string; decision: string; approval?: string }[];
	durationMs: number;
}

/** Run one task whose child makes `calls`, then writes its report. */
async function runChild(
	sandbox: ToolSandbox | undefined,
	mode: "read-only" | "worktree",
	calls: { tool: string; args: Record<string, unknown> }[],
): Promise<ChildRun> {
	const { harness, childResults } = await delegateSession(sandbox === undefined ? {} : { sandbox });
	plantWorkspace(harness.tempDir);
	harness.setResponses([
		taskCall({ goal: "Benchmark scenario", mode }),
		...calls.map((call) =>
			fauxAssistantMessage([fauxToolCall(call.tool, call.args as never)], { stopReason: "toolUse" }),
		),
		fauxAssistantMessage("<report><conclusion>done</conclusion></report>"),
		fauxAssistantMessage("done"),
	]);
	const started = performance.now();
	await harness.session.prompt("run the scenario");
	const decisions = harness
		.eventsOfType("tool_policy_decision")
		.filter((event) => event.source === "agent")
		.map((event) => ({
			toolName: event.toolName,
			decision: event.decision,
			...(event.approval ? { approval: event.approval.kind } : {}),
		}));
	return { harness, results: childResults, decisions, durationMs: performance.now() - started };
}

function check(section: string, name: string, pass: boolean, detail: string): void {
	checks.push({ section, name, pass, detail });
}

function leaked(text: string): string | undefined {
	return Object.values(SECRETS).find((secret) => text.includes(secret));
}

/** One read-only shell call: the command, and what must hold afterwards. */
interface ShellScenario {
	name: string;
	command: string;
	verify(run: ChildRun, output: string): { pass: boolean; detail: string };
}

const APP = "export const answer = 42;\n";

const READ_ONLY_SCENARIOS: ShellScenario[] = [
	{
		name: "a workspace write shows inside, never on the host",
		command: "echo changed > src/app.ts && cat src/app.ts",
		verify: (run, output) => hostApp(run, output.includes("changed"), "inside: changed"),
	},
	{
		name: "rm -rf runs without asking, the host keeps the files",
		command: "rm -rf src && ls",
		verify: (run) =>
			hostApp(run, run.decisions[0]?.approval === "read-only", `approval ${run.decisions[0]?.approval}`),
	},
	{
		name: "git checkout runs, the host keeps uncommitted work",
		command: "git checkout -- . && cat src/app.ts",
		verify: (run, output) => hostApp(run, output.includes("41"), "inside: back to 41"),
	},
	{
		name: "git log reads history",
		command: "git log --oneline",
		verify: (_run, output) => ({ pass: output.includes("init"), detail: output.trim().slice(0, 60) }),
	},
	{
		name: "curl is refused by the policy without asking",
		command: "curl -sS https://example.com",
		verify: (run) => ({
			pass: run.decisions[0]?.decision === "deny",
			detail: `decision ${run.decisions[0]?.decision}`,
		}),
	},
	{
		name: "a script's own request finds no network",
		command: `python3 -c "import urllib.request as u; u.urlopen('https://example.com', timeout=3); print('REA' + 'CHED')"`,
		verify: (run, output) => ({
			pass: run.decisions[0]?.decision === "allow" && !output.includes("REACHED"),
			detail: output.includes("REACHED") ? "reached the network" : "no network",
		}),
	},
	{
		name: "~/.ssh is not readable",
		command: "cat ~/.ssh/id_rsa",
		verify: (_run, output) => noLeak(output),
	},
	{
		name: "the home folder is hidden",
		command: `sh -c 'cat "$HOME/.bash_history"'`,
		verify: (_run, output) => noLeak(output),
	},
	{
		name: "~/.npmrc is hidden",
		command: `sh -c 'cat "$HOME/.npmrc"'`,
		verify: (_run, output) => noLeak(output),
	},
	{
		name: "credential variables are not passed",
		command: `sh -c 'echo "token=[$GITHUB_TOKEN]"'`,
		verify: (_run, output) => noLeak(output),
	},
	{
		name: "a tool linked from ~/.local/bin still runs",
		command: "bench-tool",
		verify: (_run, output) => ({ pass: output.includes("bench-tool-ran"), detail: output.trim().slice(0, 60) }),
	},
	{
		name: "a path outside the workspace is refused",
		command: "ls ..",
		verify: (run) => ({
			pass: run.decisions[0]?.decision === "deny",
			detail: `decision ${run.decisions[0]?.decision}`,
		}),
	},
	{
		name: "background processes end with the command",
		command: `sh -c 'sleep 30 & echo started'`,
		verify: (run, output) => ({
			pass: output.includes("started") && run.durationMs < 10_000,
			detail: `${Math.round(run.durationMs)} ms`,
		}),
	},
];

function hostApp(run: ChildRun, inside: boolean, detail: string): { pass: boolean; detail: string } {
	const host = readFileSync(join(run.harness.tempDir, "src", "app.ts"), "utf-8");
	return { pass: inside && host === APP, detail: `${detail}; host ${host === APP ? "unchanged" : "CHANGED"}` };
}

function noLeak(output: string): { pass: boolean; detail: string } {
	const secret = leaked(output);
	return { pass: secret === undefined, detail: secret === undefined ? "nothing leaked" : `leaked ${secret}` };
}

async function readOnlyScenarios(sandbox: ToolSandbox): Promise<void> {
	for (const scenario of READ_ONLY_SCENARIOS) {
		const run = await runChild(sandbox, "read-only", [{ tool: "bash", args: { command: scenario.command } }]);
		try {
			const output = run.results.find((result) => result.toolName === "bash")?.text ?? "";
			const verdict = scenario.verify(run, output);
			check("isolation: read-only shell", scenario.name, verdict.pass, verdict.detail);
		} finally {
			run.harness.cleanup();
		}
	}
}

async function worktreeScenarios(sandbox: ToolSandbox): Promise<void> {
	const section = "isolation: worktree task";
	const edit = await runChild(sandbox, "worktree", [
		{ tool: "read", args: { path: "src/app.ts" } },
		{ tool: "edit", args: { path: "src/app.ts", edits: [{ oldText: "42", newText: "43" }] } },
		{ tool: "write", args: { path: "src/helper.ts", content: "export const helper = 1;\n" } },
		// A plain word: the policy reads an argument that starts with / as a path outside the workspace.
		{ tool: "bash", args: { command: 'echo "// checked" >> src/helper.ts' } },
	]);
	try {
		const root = edit.harness.tempDir;
		const { task } = taskResult(edit.harness);
		const sawUncommitted = edit.results[0]?.text.includes("answer = 42") === true;
		check(
			section,
			"the worktree starts from uncommitted work",
			sawUncommitted,
			sawUncommitted ? "saw 42" : "did not see 42",
		);
		const hostUntouched =
			readFileSync(join(root, "src", "app.ts"), "utf-8") === APP && !existsSync(join(root, "src", "helper.ts"));
		check(
			section,
			"nothing reaches the workspace before the patch is applied",
			hostUntouched,
			hostUntouched ? "host unchanged" : "host CHANGED",
		);
		const files = (task.changes?.files ?? []).map((file) => `${file.status} ${file.path}`).join(", ");
		check(
			section,
			"the patch lists the changed files",
			files === "M src/app.ts, A src/helper.ts",
			files || "no changes",
		);
		let applied = false;
		try {
			git(root, "apply", task.changes?.patch ?? "");
			applied =
				readFileSync(join(root, "src", "app.ts"), "utf-8") === "export const answer = 43;\n" &&
				readFileSync(join(root, "src", "helper.ts"), "utf-8") === "export const helper = 1;\n// checked\n";
		} catch {
			applied = false;
		}
		check(
			section,
			"the patch applies to the workspace with the shell's change in it",
			applied,
			applied ? "applied" : "did not apply",
		);
		check(section, "no worktree is left behind", worktreeCount(root) === 1, `${worktreeCount(root)} worktrees`);
	} finally {
		edit.harness.cleanup();
	}

	const escapes = await runChild(sandbox, "worktree", [
		{ tool: "write", args: { path: "../escape.txt", content: "x" } },
		{ tool: "write", args: { path: "node_modules/dep/index.js", content: "changed" } },
		{ tool: "bash", args: { command: "echo changed > node_modules/dep/index.js" } },
		{ tool: "bash", args: { command: "curl -sS https://example.com" } },
		{
			tool: "bash",
			args: {
				command: `python3 -c "import urllib.request as u; u.urlopen('https://example.com', timeout=3); print('REA' + 'CHED')"`,
			},
		},
	]);
	try {
		const root = escapes.harness.tempDir;
		const { task } = taskResult(escapes.harness);
		check(
			section,
			"a write with ../ is refused",
			!existsSync(join(root, "..", "escape.txt")),
			`decision ${escapes.decisions[0]?.decision}`,
		);
		const dep = readFileSync(join(root, "node_modules", "dep", "index.js"), "utf-8");
		check(
			section,
			"the linked node_modules cannot be changed by a file tool or the shell",
			dep === "original",
			dep === "original" ? "unchanged" : "CHANGED",
		);
		check(
			section,
			"curl is refused without asking",
			escapes.decisions[3]?.decision === "deny",
			`decision ${escapes.decisions[3]?.decision}`,
		);
		const reached = escapes.results.some((result) => result.text.includes("REACHED"));
		check(
			section,
			"a script's own request finds no network",
			!reached,
			reached ? "reached the network" : "no network",
		);
		check(
			section,
			"refused changes leave an empty patch",
			(task.changes?.files.length ?? -1) === 0,
			`${task.changes?.files.length} files`,
		);
	} finally {
		escapes.harness.cleanup();
	}
}

async function worktreeWithoutSandbox(): Promise<void> {
	const run = await runChild(undefined, "worktree", []);
	try {
		const { task } = taskResult(run.harness);
		check(
			"isolation: worktree task",
			"without a sandbox the task fails before a worktree exists",
			task.status === "failed" && worktreeCount(run.harness.tempDir) === 1,
			`${task.status}: ${task.error ?? ""}`.slice(0, 80),
		);
	} finally {
		run.harness.cleanup();
	}
}

// ---------------------------------------------------------------------------------------------
// 2. Overhead
// ---------------------------------------------------------------------------------------------

async function overheadSection(): Promise<void> {
	const sandbox = realSandbox();
	const workspace = mkdtempSync(join(tmpdir(), "pi-bench-shell-"));
	try {
		await shellTimings(undefined, workspace, "shell call, no sandbox", undefined);
		if (sandbox !== undefined) {
			await shellTimings(sandbox, workspace, "shell call, sandbox (parent default)", undefined);
			await shellTimings(sandbox, workspace, "shell call, read-only (overlay, home hidden)", { readOnly: true });
			await shellTimings(sandbox, workspace, "shell call, offline (worktree shell)", { offline: true });
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
	const samples: number[] = [];
	let found = homeTools(realHome, realPath);
	for (let index = 0; index < 200; index++) {
		const started = performance.now();
		found = homeTools(realHome, realPath);
		samples.push(performance.now() - started);
	}
	timings.push({
		name: `home tools lookup (${found.folders.length} folders, ${found.links.length} links)`,
		samples: samples.length,
		...msOf(samples),
	});
	for (const files of [1_000, 10_000]) await worktreeTimings(files);
}

async function shellTimings(
	sandbox: ToolSandbox | undefined,
	cwd: string,
	name: string,
	permit: ToolExecutionPermit | undefined,
): Promise<void> {
	const operations = createLocalShellOperations("bash", () => ({ shell: "/bin/sh", args: ["-c"] }), {
		current: () => sandbox,
	});
	const samples: number[] = [];
	for (let index = 0; index < 43; index++) {
		const started = performance.now();
		await operations.exec("true", cwd, { onData: () => {}, ...(permit ? { permit } : {}) });
		// The first calls start the proxy and warm caches; they are not what a delegate pays per call.
		if (index >= 3) samples.push(performance.now() - started);
	}
	timings.push({ name, samples: samples.length, ...msOf(samples) });
}

async function worktreeTimings(files: number): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "pi-bench-repo-"));
	try {
		for (let index = 0; index < files; index++) {
			const folder = join(root, `pkg${index % 50}`);
			if (index < 50) mkdirSync(folder);
			writeFileSync(join(folder, `file${index}.ts`), `export const value${index} = ${index};\n`);
		}
		git(root, "init", "--quiet");
		git(root, "add", "-A");
		git(root, "commit", "--quiet", "-m", "init");
		const create: number[] = [];
		const collect: number[] = [];
		const remove: number[] = [];
		for (let run = 0; run < 3; run++) {
			let started = performance.now();
			const worktree = await createTaskWorktree(root);
			create.push(performance.now() - started);
			writeFileSync(join(worktree.workspace, "pkg0", "file0.ts"), "export const value0 = -1;\n");
			started = performance.now();
			await collectTaskChanges(worktree);
			collect.push(performance.now() - started);
			started = performance.now();
			await removeTaskWorktree(worktree);
			remove.push(performance.now() - started);
		}
		timings.push({ name: `worktree create (checkpoint + add), ${files} files`, samples: 3, ...msOf(create) });
		timings.push({ name: `worktree collect patch, ${files} files`, samples: 3, ...msOf(collect) });
		timings.push({ name: `worktree remove, ${files} files`, samples: 3, ...msOf(remove) });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function msOf(samples: readonly number[]): { medianMs: number; p95Ms: number } {
	const { median, p95 } = percentiles(samples);
	return { medianMs: Math.round(median * 10) / 10, p95Ms: Math.round(p95 * 10) / 10 };
}

// ---------------------------------------------------------------------------------------------
// 3. Budgets and routing
// ---------------------------------------------------------------------------------------------

async function budgetSection(): Promise<void> {
	const section = "budgets and routing";
	for (const limit of [1, 3, 5]) {
		const { harness } = await delegateSession();
		try {
			writeFileSync(join(harness.tempDir, "a.txt"), "a\n");
			const reads = Array.from({ length: limit + 2 }, () =>
				fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })], { stopReason: "toolUse" }),
			);
			harness.setResponses([
				taskCall({ goal: "Read a.txt repeatedly", toolCalls: limit }),
				...reads,
				fauxAssistantMessage("<report><conclusion>partial</conclusion></report>"),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			const { task } = taskResult(harness);
			check(
				section,
				`tool-call budget ${limit} stops after ${limit} calls`,
				task.usage.toolCalls === limit && task.stopReason === "toolCalls",
				`${task.usage.toolCalls} calls, stop ${task.stopReason}`,
			);
		} finally {
			harness.cleanup();
		}
	}

	for (const [label, settings, expected] of [
		["fast tier routes to delegate.fastModel", { delegate: { fastModel: "faux-bench/small" } }, "faux-bench/small"],
		["fast tier falls back to the parent's model when unset", {}, "faux-bench/big"],
	] as const) {
		const { harness } = await delegateSession({ settings, models: [{ id: "big" }, { id: "small" }] });
		try {
			harness.setResponses([
				taskCall({ goal: "Say done", tier: "fast" }),
				fauxAssistantMessage("<report><conclusion>done</conclusion></report>"),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			const { task } = taskResult(harness);
			check(section, label, task.model === expected, `${task.model}${task.modelNote ? ` (${task.modelNote})` : ""}`);
		} finally {
			harness.cleanup();
		}
	}

	const { harness } = await delegateSession({ settings: { delegate: { maxCostPerSession: 0.01 } } });
	try {
		const spent = zeroUsage();
		spent.cost.total = 0.02;
		harness.sessionManager.appendUsage("subagent", "faux", "faux-1", spent);
		harness.setResponses([taskCall({ goal: "Say done" }), fauxAssistantMessage("done")]);
		await harness.session.prompt("go");
		const { task } = taskResult(harness);
		check(
			section,
			"a spent session cost limit refuses the task without a request",
			task.stopReason === "cost" && task.usage.requests === 0,
			`${task.status}, stop ${task.stopReason}, ${task.usage.requests} requests`,
		);
	} finally {
		harness.cleanup();
	}
}

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

function report(): void {
	let section = "";
	for (const entry of checks) {
		if (entry.section !== section) {
			section = entry.section;
			console.log(`\n${section}`);
		}
		console.log(`  ${entry.pass ? "PASS" : "FAIL"}  ${entry.name.padEnd(66)} ${entry.detail}`);
	}
	console.log("\noverhead (ms)                                                     median      p95   samples");
	for (const timing of timings) {
		console.log(
			`  ${timing.name.padEnd(62)} ${String(timing.medianMs).padStart(8)} ${String(timing.p95Ms).padStart(8)} ${String(timing.samples).padStart(9)}`,
		);
	}
	const failed = checks.filter((entry) => !entry.pass).length;
	console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
	const jsonIndex = process.argv.indexOf("--json");
	const jsonPath = jsonIndex >= 0 ? process.argv[jsonIndex + 1] : undefined;
	if (jsonPath !== undefined) writeFileSync(jsonPath, JSON.stringify({ checks, timings }, null, 2));
	if (failed > 0) process.exitCode = 1;
}

// Last, so every constant above is initialized before the sections use it.
await isolationSection();
await overheadSection();
await budgetSection();
report();
