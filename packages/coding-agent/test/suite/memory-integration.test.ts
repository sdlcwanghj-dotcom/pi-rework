import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	appendGitCheckpointEntry,
	GitFileRewind,
	type GitRewindHost,
	TREE_RESTORE_CHOICE,
} from "../../src/core/git-rewind.ts";
import { readRecordedFileEffects, readTaskMemory, TASK_MEMORY_ENTRY_TYPE } from "../../src/core/memory/task-memory.ts";
import { createDefaultToolPolicy } from "../../src/core/tool-policy.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createMemoryExtension } from "../../src/extensions/memory/index.ts";
import { assistantMsg, userMsg } from "../utilities.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

function git(cwd: string, args: string[]): string {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env } });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
	return result.stdout;
}

function initRepo(cwd: string): void {
	git(cwd, ["init", "-b", "main"]);
	git(cwd, ["config", "user.name", "Pi Test"]);
	git(cwd, ["config", "user.email", "pi-test@example.com"]);
	writeFileSync(join(cwd, "README.md"), "initial\n");
	git(cwd, ["add", "README.md"]);
	git(cwd, ["commit", "-m", "initial"]);
}

describe("task memory integration", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function createMemoryHarness(): Promise<Harness> {
		const harness = await createHarness({
			initialActiveToolNames: ["task_memory", "read", "write", "edit", "bash"],
			extensionFactories: [createMemoryExtension()],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return harness;
	}

	it("records an explicit task constraint and keeps it in the fixed prompt section", async () => {
		const harness = await createMemoryHarness();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						task: { goal: "finish memory", constraints: ["Do not change the public interface"] },
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
		]);

		await harness.session.prompt("Remember the constraint");

		const snapshot = readTaskMemory(harness.sessionManager.getBranch());
		expect(snapshot.task.constraints).toEqual(["Do not change the public interface"]);
		expect(
			harness.sessionManager
				.getBranch()
				.some((entry) => entry.type === "custom" && entry.customType === TASK_MEMORY_ENTRY_TYPE),
		).toBe(true);
		const taskState = harness.session.messages
			.filter((message) => message.role === "system")
			.map((message) => message.sections?.task_state ?? "")
			.join("\n");
		const taskFacts = harness.session.messages
			.filter((message) => message.role === "system")
			.map((message) => message.sections?.task_facts ?? "")
			.join("\n");
		expect(taskState).toContain("Do not change the public interface");
		expect(taskFacts).toContain("task_facts");
	});

	it("marks a verified fact stale when bash modifies its source file", async () => {
		const harness = await createMemoryHarness();
		const source = join(harness.tempDir, "a.ts");
		writeFileSync(source, "one\n");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [{ id: "f1", statement: "a.ts contains one", sources: ["a.ts"], verifiedBy: "read a.ts" }],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo two > a.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("changed"),
		]);

		await harness.session.prompt("Record the fact");
		expect(readTaskMemory(harness.sessionManager.getBranch()).facts[0].status).toBe("verified");

		await harness.session.prompt("Change the file");

		const fact = readTaskMemory(harness.sessionManager.getBranch()).facts[0];
		expect(fact.status).toBe("stale");
		expect(fact.staleReason).toContain("modified by bash");
		const taskFacts = harness.session.messages
			.filter((message) => message.role === "system")
			.map((message) => message.sections?.task_facts ?? "")
			.join("\n");
		expect(taskFacts).toContain("STALE");
	});

	it("persists staleness when a source changes outside a tool call before the next request", async () => {
		const harness = await createMemoryHarness();
		const source = join(harness.tempDir, "b.ts");
		writeFileSync(source, "one\n");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [{ id: "f1", statement: "b.ts contains one", sources: ["b.ts"], verifiedBy: "read b.ts" }],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
			fauxAssistantMessage("checked"),
		]);

		await harness.session.prompt("Record the fact");
		writeFileSync(source, "two\n");
		await harness.session.prompt("Check again");

		const fact = readTaskMemory(harness.sessionManager.getBranch()).facts[0];
		expect(fact.status).toBe("stale");
		expect(fact.staleReason).toContain("source changed");
	});

	it("injects editable project notes and re-verifiable suggestions from a trusted project", async () => {
		const harness = await createMemoryHarness();
		harness.settingsManager.setProjectTrusted(true);
		mkdirSync(join(harness.tempDir, ".pi"));
		writeFileSync(join(harness.tempDir, ".pi/memory.md"), "Build with npm run build.\n");
		writeFileSync(
			join(harness.tempDir, ".pi/memory-suggestions.jsonl"),
			'{"text":"The cache is keyed by model","source":"src/cache.ts","date":"2026-03-04"}\n',
		);
		harness.setResponses([fauxAssistantMessage("ok")]);

		await harness.session.prompt("hello");

		const projectMemory = harness.session.messages
			.filter((message) => message.role === "system")
			.map((message) => message.sections?.project_memory ?? "")
			.join("\n");
		expect(projectMemory).toContain("Build with npm run build.");
		expect(projectMemory).toContain("[re-verify]");
		expect(projectMemory).toContain("source: src/cache.ts");
		expect(projectMemory).toContain("date: 2026-03-04");
	});

	it("does not record file effects or stale facts when a policy denies a call non-interactively", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["task_memory", "read", "write", "edit", "bash"],
			extensionFactories: [createMemoryExtension()],
			toolPolicy: {
				query: async ({ toolName }) =>
					toolName === "bash"
						? { decision: "confirm", reason: "needs approval", rule: "danger" }
						: { decision: "allow", reason: "memory update" },
			},
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const source = join(harness.tempDir, "denied.ts");
		writeFileSync(source, "one\n");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [
							{ id: "f1", statement: "denied.ts contains one", sources: ["denied.ts"], verifiedBy: "read it" },
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo two > denied.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("denied"),
		]);

		await harness.session.prompt("Record the fact");
		await harness.session.prompt("Try the write");

		const branch = harness.sessionManager.getBranch();
		expect(readTaskMemory(branch).facts[0].status).toBe("verified");
		expect(readFileSync(source, "utf8")).toBe("one\n");
		expect([...readRecordedFileEffects(branch).values()].some((effect) => effect.toolName === "bash")).toBe(false);
		expect(harness.eventsOfType("tool_policy_decision").at(-1)).toMatchObject({
			toolName: "bash",
			decision: "deny",
			rule: "non-interactive",
		});
	});

	it("denies a network bash call non-interactively without memory or session side effects", async () => {
		const defaultPolicy = createDefaultToolPolicy({ cwd: process.cwd() });
		const harness = await createHarness({
			initialActiveToolNames: ["task_memory", "bash"],
			extensionFactories: [createMemoryExtension()],
			toolPolicy: {
				query: async (query) =>
					query.toolName === "task_memory"
						? { decision: "allow", reason: "memory update" }
						: defaultPolicy.query(query),
			},
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const target = join(harness.tempDir, "network-denied.ts");
		writeFileSync(target, "one\n");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [
							{
								id: "f1",
								statement: "network-denied.ts contains one",
								sources: ["network-denied.ts"],
								verifiedBy: "read it",
							},
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
			fauxAssistantMessage([fauxToolCall("bash", { command: "curl https://example.com -o network-denied.ts" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("denied"),
		]);

		await harness.session.prompt("Record the fact");
		const customBefore = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom")
			.map((entry) => entry.customType);
		await harness.session.prompt("Try the network call");

		const branch = harness.sessionManager.getBranch();
		expect(readTaskMemory(branch).facts[0].status).toBe("verified");
		expect(readFileSync(target, "utf8")).toBe("one\n");
		expect(existsSync(target)).toBe(true);
		expect([...readRecordedFileEffects(branch).values()].some((effect) => effect.toolName === "bash")).toBe(false);
		const customAfter = branch.filter((entry) => entry.type === "custom").map((entry) => entry.customType);
		expect(customAfter.slice(customBefore.length)).toEqual(["tool_policy_decision"]);
		expect(harness.eventsOfType("tool_policy_decision").at(-1)).toMatchObject({
			toolName: "bash",
			decision: "deny",
			rule: "non-interactive",
			reason: expect.stringContaining("network"),
		});
	});

	it("records a sandboxed tool's nested write at its real path", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["task_memory", "write", "codemode"],
			extensionFactories: [createMemoryExtension(), createCodemodeExtension()],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: 'return await tools.write({ path: "sandboxed.ts", content: "one\\n" });',
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("Write through the sandbox");

		const written = join(harness.tempDir, "sandboxed.ts");
		expect(readFileSync(written, "utf8")).toBe("one\n");
		const effects = [...readRecordedFileEffects(harness.sessionManager.getBranch()).values()];
		expect(effects.find((effect) => effect.toolName === "write")).toMatchObject({
			source: "nested",
			read: [],
			modified: [written],
		});
	});

	it("records the files a shell command actually changed from the git snapshot", async () => {
		const harness = await createMemoryHarness();
		initRepo(harness.tempDir);
		const source = join(harness.tempDir, "shell-target.ts");
		writeFileSync(source, "one\n");
		git(harness.tempDir, ["add", "shell-target.ts"]);
		git(harness.tempDir, ["commit", "-m", "source"]);

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [
							{
								id: "f1",
								statement: "shell-target.ts contains one",
								sources: ["shell-target.ts"],
								verifiedBy: "read",
							},
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo two > shell-target.ts" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("changed"),
		]);

		await harness.session.prompt("Record the fact");
		await harness.session.prompt("Write through a shell");

		const bashEffect = [...readRecordedFileEffects(harness.sessionManager.getBranch()).values()].find(
			(effect) => effect.toolName === "bash",
		);
		expect(bashEffect?.modified).toEqual([source]);
		expect(bashEffect?.unknown).toBeUndefined();
		const fact = readTaskMemory(harness.sessionManager.getBranch()).facts[0];
		expect(fact.status).toBe("stale");
		expect(fact.staleReason).toContain("modified by bash");
	});

	it("does not report a shell-written file as unattributed on tree restore", async () => {
		const harness = await createMemoryHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		initRepo(harness.tempDir);
		const source = join(harness.tempDir, "README.md");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [
							{ id: "f1", statement: "README says initial", sources: ["README.md"], verifiedBy: "read" },
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo shell > README.md" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("changed"),
		]);
		await harness.session.prompt("Record the fact");
		const manager = harness.sessionManager;
		const branchA = manager.getLeafId();
		if (branchA === null) throw new Error("expected the first branch to have a leaf");
		const host: GitRewindHost = {
			manager,
			hasUI: false,
			ui: { notify: () => {}, select: async () => undefined },
			appendCheckpoint: (record) => {
				appendGitCheckpointEntry(manager, record);
			},
		};
		const rewind = new GitFileRewind(harness.tempDir);
		await rewind.recordTurnBoundary(host);
		manager.appendMessage(userMsg("second branch"));
		const second = manager.appendMessage(assistantMsg("second answer"));
		await harness.session.prompt("Write through a shell");
		expect(readFileSync(source, "utf8")).toBe("shell\n");

		manager.branch(branchA);
		writeFileSync(source, "initial\n");
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ select: async () => TREE_RESTORE_CHOICE }),
		});
		await harness.session.navigateTree(second, { summarize: false });
		expect(manager.getLeafId()).toBe(second);
	});

	it("marks stale facts before session_tree listeners after a file restore", async () => {
		let statusAtEvent: string | undefined;
		const harness = await createHarness({
			initialActiveToolNames: ["task_memory", "read", "write", "edit", "bash"],
			extensionFactories: [
				createMemoryExtension(),
				(pi) => {
					pi.on("session_tree", (_event, ctx) => {
						statusAtEvent = readTaskMemory(ctx.sessionManager.getBranch()).facts[0]?.status;
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		initRepo(harness.tempDir);
		const source = join(harness.tempDir, "tree.ts");
		writeFileSync(source, "one\n");
		git(harness.tempDir, ["add", "tree.ts"]);
		git(harness.tempDir, ["commit", "-m", "source"]);

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("task_memory", {
						addFacts: [
							{ id: "f1", statement: "tree.ts contains one", sources: ["tree.ts"], verifiedBy: "read it" },
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded"),
		]);
		await harness.session.prompt("Record the fact");
		expect(readTaskMemory(harness.sessionManager.getBranch()).facts[0].status).toBe("verified");

		const manager = harness.sessionManager;
		const branchA = manager.getLeafId();
		if (branchA === null) throw new Error("expected the first branch to have a leaf");
		const host: GitRewindHost = {
			manager,
			hasUI: false,
			ui: { notify: () => {}, select: async () => undefined },
			appendCheckpoint: (record) => {
				appendGitCheckpointEntry(manager, record);
			},
		};
		const rewind = new GitFileRewind(harness.tempDir);
		await rewind.recordTurnBoundary(host);

		manager.appendMessage(userMsg("second branch"));
		const second = manager.appendMessage(assistantMsg("second answer"));
		writeFileSync(source, "two\n");
		await rewind.recordTurnBoundary(host);

		manager.branch(branchA);
		writeFileSync(source, "one\n");
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ select: async () => TREE_RESTORE_CHOICE }),
		});

		await harness.session.navigateTree(second, { summarize: false });

		expect(readFileSync(source, "utf8")).toBe("two\n");
		expect(statusAtEvent).toBe("stale");
		expect(readTaskMemory(manager.getBranch()).facts[0]).toMatchObject({
			status: "stale",
			staleReason: "source changed since verification: tree.ts",
		});
	});
});
