import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { GitCheckpointStore } from "../../src/core/git-checkpoint.ts";
import {
	appendGitCheckpointEntry,
	GIT_CHECKPOINT_CUSTOM_TYPE,
	GitFileRewind,
	type GitRewindHost,
	readGitCheckpointEntries,
	TREE_CANCEL_CHOICE,
	TREE_KEEP_CHOICE,
	TREE_RESTORE_CHOICE,
	TREE_RESTORE_LATEST_CHOICE,
	TREE_RESTORE_ORIGINAL_CHOICE,
} from "../../src/core/git-rewind.ts";
import {
	emptyTaskMemory,
	readRecordedFileEffects,
	readTaskMemory,
	updateTaskMemory,
	writeTaskMemory,
} from "../../src/core/memory/task-memory.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const tempDirs: string[] = [];
const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env } });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
	}
	return result.stdout;
}

function initRepo(withCommit = true): string {
	const dir = tempDir("pi-git-rewind-");
	git(dir, ["init", "-b", "main"]);
	git(dir, ["config", "user.name", "Pi Test"]);
	git(dir, ["config", "user.email", "pi-test@example.com"]);
	if (withCommit) {
		writeFileSync(join(dir, "README.md"), "initial\n");
		git(dir, ["add", "README.md"]);
		git(dir, ["commit", "-m", "initial"]);
	}
	return dir;
}

function repoState(dir: string) {
	return {
		head: git(dir, ["rev-parse", "HEAD"]).trim(),
		branch: git(dir, ["symbolic-ref", "--short", "HEAD"]).trim(),
		refs: git(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]),
		index: git(dir, ["write-tree"]).trim(),
		cached: git(dir, ["diff", "--cached", "--name-status"]),
	};
}

function seedConversation(manager: SessionManager) {
	const u1 = manager.appendMessage(userMsg("first prompt"));
	const a1 = manager.appendMessage(assistantMsg("first answer"));
	const u2 = manager.appendMessage(userMsg("second prompt"));
	const a2 = manager.appendMessage(assistantMsg("second answer"));
	return { u1, a1, u2, a2 };
}

interface RewindHostFixture {
	host: GitRewindHost;
	prompts: string[];
	notifications: Array<{ message: string; type: string | undefined }>;
}

function rewindHost(
	manager: SessionManager,
	select?: (title: string, options: string[]) => Promise<string | undefined>,
): RewindHostFixture {
	const prompts: string[] = [];
	const notifications: Array<{ message: string; type: string | undefined }> = [];
	return {
		prompts,
		notifications,
		host: {
			manager,
			hasUI: select !== undefined,
			ui: {
				notify: (message, type) => {
					notifications.push({ message, type });
				},
				select: async (title, options) => {
					prompts.push(title);
					return select ? select(title, options) : undefined;
				},
			},
			appendCheckpoint: (record) => {
				appendGitCheckpointEntry(manager, record);
			},
		},
	};
}

async function recordPosition(rewind: GitFileRewind, manager: SessionManager, host: GitRewindHost, leafId: string) {
	manager.branch(leafId);
	await rewind.recordTurnBoundary(host);
}

/** Navigate to an assistant entry the way `/tree` does, answering the restore prompt with `choice`. */
async function navigate(dir: string, manager: SessionManager, targetId: string, choice: string) {
	const rewind = new GitFileRewind(dir);
	const offered: string[][] = [];
	const fixture = rewindHost(manager, async (_title, options) => {
		offered.push(options);
		return choice;
	});
	const preparation = await rewind.beforeTreeNavigation(fixture.host, targetId, manager.getLeafId());
	if (preparation.kind === "continue") {
		manager.branch(targetId);
		await rewind.afterTreeNavigation(fixture.host, preparation.plan, targetId);
	}
	return { offered, prompts: fixture.prompts, notifications: fixture.notifications.map((item) => item.message) };
}

/** Append one settled turn whose work leaves README.md with `content`. */
async function turn(dir: string, manager: SessionManager, content: string): Promise<string> {
	const rewind = new GitFileRewind(dir);
	const { host } = rewindHost(manager);
	await rewind.recordTurnBoundary(host);
	manager.appendMessage(userMsg("prompt"));
	writeFileSync(join(dir, "README.md"), content);
	const answer = manager.appendMessage(assistantMsg("answer"));
	await rewind.recordTurnBoundary(host);
	return answer;
}

describe("GitCheckpointStore", () => {
	it("captures tracked and nonignored untracked files without touching refs or the index", async () => {
		const dir = initRepo();
		writeFileSync(join(dir, ".gitignore"), "ignored.txt\nnode_modules/\n");
		git(dir, ["add", ".gitignore"]);
		git(dir, ["commit", "-m", "ignore rules"]);

		writeFileSync(join(dir, "README.md"), "staged version\n");
		git(dir, ["add", "README.md"]);
		writeFileSync(join(dir, "README.md"), "worktree version\n");
		writeFileSync(join(dir, "untracked.txt"), "untracked\n");
		writeFileSync(join(dir, "ignored.txt"), "ignored\n");
		mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "dependency\n");
		writeFileSync(join(dir, ".env"), "SECRET=1\n");
		writeFileSync(join(dir, ".env.example"), "SAFE=1\n");
		writeFileSync(join(dir, "private.pem"), "key\n");

		const before = repoState(dir);
		const store = new GitCheckpointStore();
		const repo = await store.resolveRepository(dir);
		expect(repo).toEqual({ toplevel: realpathSync(dir), scope: "" });
		const snapshot = await store.snapshot(repo!);
		const names = git(dir, ["ls-tree", "-r", "--name-only", snapshot.tree]).trim().split("\n").sort();
		expect(names).toEqual([".env.example", ".gitignore", "README.md", "untracked.txt"].sort());
		expect(git(dir, ["cat-file", "-p", `${snapshot.tree}:README.md`]).trim()).toBe("worktree version");

		const checkpoint = await store.createCheckpoint(repo!, snapshot);
		expect(checkpoint.tree).toBe(snapshot.tree);
		expect(checkpoint.baseHead).toBe(before.head);
		expect(Number.isNaN(Date.parse(checkpoint.createdAt))).toBe(false);
		expect(git(dir, ["cat-file", "-p", checkpoint.commit])).toContain(`tree ${checkpoint.tree}`);
		expect(git(dir, ["rev-list", "--all"]).trim()).not.toContain(checkpoint.commit);
		expect(repoState(dir)).toEqual(before);
	});

	it("creates an empty checkpoint before the first commit", async () => {
		const dir = initRepo(false);
		const store = new GitCheckpointStore();
		const repo = await store.resolveRepository(dir);
		const snapshot = await store.snapshot(repo!);
		expect(git(dir, ["ls-tree", "-r", "--name-only", snapshot.tree]).trim()).toBe("");
		const checkpoint = await store.createCheckpoint(repo!, snapshot);
		expect(checkpoint.baseHead).toBeNull();
		expect(git(dir, ["cat-file", "-t", checkpoint.commit]).trim()).toBe("commit");
	});

	it("restores tracked, untracked, executable and symlink files while preserving ignored files and the index", async () => {
		const dir = initRepo();
		writeFileSync(join(dir, ".gitignore"), "ignored.txt\n");
		git(dir, ["add", ".gitignore"]);
		git(dir, ["commit", "-m", "ignore rules"]);

		writeFileSync(join(dir, "README.md"), "checkpoint version\n");
		writeFileSync(join(dir, "untracked.txt"), "keep me\n");
		writeFileSync(join(dir, "ignored.txt"), "original ignored\n");
		let originalLink = "";
		if (process.platform !== "win32") {
			symlinkSync("README.md", join(dir, "link"));
			writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho ok\n");
			chmodSync(join(dir, "run.sh"), 0o755);
		}

		const store = new GitCheckpointStore();
		const repo = await store.resolveRepository(dir);
		const checkpoint = await store.createCheckpoint(repo!, await store.snapshot(repo!));

		writeFileSync(join(dir, "README.md"), "changed version\n");
		git(dir, ["add", "README.md"]);
		writeFileSync(join(dir, "README.md"), "changed worktree version\n");
		writeFileSync(join(dir, "untracked.txt"), "do not keep\n");
		writeFileSync(join(dir, "new.txt"), "remove me\n");
		writeFileSync(join(dir, "ignored.txt"), "new ignored value\n");
		writeFileSync(join(dir, ".env"), "SECRET=2\n");
		if (process.platform !== "win32") {
			originalLink = readlinkSync(join(dir, "link"));
			rmSync(join(dir, "run.sh"));
		}

		const before = repoState(dir);
		const result = await store.restoreCheckpoint(repo!, checkpoint.commit);
		expect(result.written).toContain("README.md");
		expect(result.deleted).toContain("new.txt");
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("checkpoint version\n");
		expect(readFileSync(join(dir, "untracked.txt"), "utf8")).toBe("keep me\n");
		expect(existsSync(join(dir, "new.txt"))).toBe(false);
		expect(readFileSync(join(dir, "ignored.txt"), "utf8")).toBe("new ignored value\n");
		expect(readFileSync(join(dir, ".env"), "utf8")).toBe("SECRET=2\n");
		if (process.platform !== "win32") {
			expect(readlinkSync(join(dir, "link"))).toBe(originalLink);
			expect(lstatSync(join(dir, "run.sh")).mode & 0o111).not.toBe(0);
		}
		expect(repoState(dir)).toEqual(before);
	});

	it("limits a subdirectory session to its own subtree", async () => {
		const dir = initRepo();
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "root.txt"), "root initial\n");
		writeFileSync(join(dir, "sub", "only.txt"), "sub initial\n");
		git(dir, ["add", "root.txt", "sub/only.txt"]);
		git(dir, ["commit", "-m", "nested files"]);

		writeFileSync(join(dir, "root.txt"), "root changed\n");
		writeFileSync(join(dir, "sub", "only.txt"), "sub changed\n");
		const store = new GitCheckpointStore();
		const repo = await store.resolveRepository(join(dir, "sub"));
		expect(repo).toEqual({ toplevel: realpathSync(dir), scope: "sub" });
		const snapshot = await store.snapshot(repo!);
		expect(git(dir, ["ls-tree", "-r", "--name-only", snapshot.tree]).trim()).toBe("sub/only.txt");
		const checkpoint = await store.createCheckpoint(repo!, snapshot);

		writeFileSync(join(dir, "root.txt"), "root user edit\n");
		writeFileSync(join(dir, "sub", "only.txt"), "sub later edit\n");
		await store.restoreCheckpoint(repo!, checkpoint.commit);
		expect(readFileSync(join(dir, "sub", "only.txt"), "utf8")).toBe("sub changed\n");
		expect(readFileSync(join(dir, "root.txt"), "utf8")).toBe("root user edit\n");
	});

	it("restores line endings and filtered files as git checks them out", async () => {
		const dir = initRepo();
		git(dir, ["config", "filter.fake-lfs.clean", "sed s/REAL/POINTER/"]);
		git(dir, ["config", "filter.fake-lfs.smudge", "sed s/POINTER/REAL/"]);
		// The root attributes apply to a session in `sub`, whose checkpoints do not hold them.
		writeFileSync(join(dir, ".gitattributes"), "*.bin filter=fake-lfs\n");
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "sub", ".gitattributes"), "*.bat text eol=crlf\n");
		writeFileSync(join(dir, "sub", "a.bin"), "REAL 1\n");
		writeFileSync(join(dir, "sub", "a.bat"), "one\r\n");
		for (const cwd of [dir, join(dir, "sub")]) {
			const store = new GitCheckpointStore();
			const repo = (await store.resolveRepository(cwd))!;
			const saved = await store.snapshot(repo);
			writeFileSync(join(dir, "sub", "a.bin"), "REAL 2\n");
			writeFileSync(join(dir, "sub", "a.bat"), "two\r\n");
			rmSync(join(dir, "sub", ".gitattributes"));
			await store.restoreTree(repo, (await store.snapshot(repo)).tree, saved.tree);
			expect(readFileSync(join(dir, "sub", "a.bin"), "utf8")).toBe("REAL 1\n");
			expect(readFileSync(join(dir, "sub", "a.bat"), "utf8")).toBe("one\r\n");
			expect((await store.snapshot(repo)).tree).toBe(saved.tree);
		}
	});

	it("changes no file when a checkpoint object is missing", async () => {
		const dir = initRepo();
		const store = new GitCheckpointStore();
		const repo = (await store.resolveRepository(dir))!;
		writeFileSync(join(dir, "README.md"), "lost content\n");
		const saved = await store.snapshot(repo);
		const oid = git(dir, ["rev-parse", `${saved.tree}:README.md`]).trim();
		writeFileSync(join(dir, "README.md"), "current\n");
		writeFileSync(join(dir, "new.txt"), "new\n");
		const current = await store.snapshot(repo);
		rmSync(join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)), { force: true });
		await expect(store.restoreTree(repo, current.tree, saved.tree)).rejects.toThrow();
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("current\n");
		expect(existsSync(join(dir, "new.txt"))).toBe(true);
	});

	it("never overwrites a file the current tree does not hold", async () => {
		const dir = initRepo();
		const store = new GitCheckpointStore();
		const repo = (await store.resolveRepository(dir))!;
		writeFileSync(join(dir, "local.cfg"), "v1\n");
		const checkpoint = await store.createCheckpoint(repo, await store.snapshot(repo));
		writeFileSync(join(dir, ".gitignore"), "local.cfg\n");
		writeFileSync(join(dir, "local.cfg"), "v2\n");
		const result = await store.restoreCheckpoint(repo, checkpoint.commit);
		expect(result.kept).toEqual(["local.cfg"]);
		expect(readFileSync(join(dir, "local.cfg"), "utf8")).toBe("v2\n");
	});
});

describe("GitFileRewind", () => {
	it("navigates away and back with the destination files and conversation leaf", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		const { a1, u2, a2 } = seedConversation(manager);
		const rewind = new GitFileRewind(dir);
		const fixture = rewindHost(manager, async () => TREE_RESTORE_CHOICE);

		writeFileSync(join(dir, "README.md"), "state one\n");
		writeFileSync(join(dir, "note.txt"), "untracked one\n");
		await recordPosition(rewind, manager, fixture.host, a1);
		writeFileSync(join(dir, "README.md"), "state two\n");
		rmSync(join(dir, "note.txt"));
		await recordPosition(rewind, manager, fixture.host, a2);

		const before = repoState(dir);
		const preparation = await rewind.beforeTreeNavigation(fixture.host, u2, a2);
		expect(preparation.kind).toBe("continue");
		expect(fixture.prompts).toHaveLength(1);
		expect(fixture.prompts[0]).toContain("M README.md");
		expect(fixture.prompts[0]).toContain("A note.txt");
		manager.branch(a1);
		if (preparation.kind === "continue") {
			await rewind.afterTreeNavigation(fixture.host, preparation.plan, manager.getLeafId());
		}

		expect(manager.getLeafId()).toBe(a1);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("state one\n");
		expect(readFileSync(join(dir, "note.txt"), "utf8")).toBe("untracked one\n");
		expect(repoState(dir)).toEqual(before);
	});

	it("keeps files when the user cancels or chooses not to restore", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		const { a1, u2, a2 } = seedConversation(manager);
		const rewind = new GitFileRewind(dir);
		let choice = TREE_CANCEL_CHOICE;
		const fixture = rewindHost(manager, async () => choice);

		writeFileSync(join(dir, "README.md"), "state one\n");
		await recordPosition(rewind, manager, fixture.host, a1);
		writeFileSync(join(dir, "README.md"), "state two\n");
		await recordPosition(rewind, manager, fixture.host, a2);

		const cancelled = await rewind.beforeTreeNavigation(fixture.host, u2, a2);
		expect(cancelled).toEqual({ kind: "cancel" });
		expect(manager.getLeafId()).toBe(a2);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("state two\n");

		choice = TREE_KEEP_CHOICE;
		const kept = await rewind.beforeTreeNavigation(fixture.host, u2, a2);
		expect(kept.kind).toBe("continue");
		manager.branch(a1);
		if (kept.kind === "continue") await rewind.afterTreeNavigation(fixture.host, kept.plan, manager.getLeafId());
		expect(manager.getLeafId()).toBe(a1);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("state two\n");
	});

	it("keeps a position's original files after navigating there without restoring", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		const start = await turn(dir, manager, "base\n");
		const idea = await turn(dir, manager, "idea one\n");

		await navigate(dir, manager, start, TREE_KEEP_CHOICE);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("idea one\n");
		await navigate(dir, manager, idea, TREE_KEEP_CHOICE);
		const back = await navigate(dir, manager, start, TREE_RESTORE_ORIGINAL_CHOICE);
		expect(back.offered).toEqual([[TREE_RESTORE_ORIGINAL_CHOICE, TREE_KEEP_CHOICE, TREE_CANCEL_CHOICE]]);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("base\n");
	});

	it("offers the original and the latest files of a position edited before another branch", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		const start = await turn(dir, manager, "base\n");
		const first = await turn(dir, manager, "idea one\n");
		await navigate(dir, manager, start, TREE_RESTORE_CHOICE);
		writeFileSync(join(dir, "README.md"), "hand edit\n");
		const second = await turn(dir, manager, "idea two\n");

		const latest = await navigate(dir, manager, start, TREE_RESTORE_LATEST_CHOICE);
		expect(latest.offered[0]).toEqual([
			TREE_RESTORE_ORIGINAL_CHOICE,
			TREE_RESTORE_LATEST_CHOICE,
			TREE_KEEP_CHOICE,
			TREE_CANCEL_CHOICE,
		]);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("hand edit\n");
		await navigate(dir, manager, second, TREE_RESTORE_CHOICE);
		await navigate(dir, manager, start, TREE_RESTORE_ORIGINAL_CHOICE);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("base\n");
		await navigate(dir, manager, first, TREE_RESTORE_CHOICE);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("idea one\n");
	});

	it("gives an entry without a checkpoint the files its branch had, not another branch's", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		const start = await turn(dir, manager, "base\n");
		const unrecorded = manager.appendMessage(assistantMsg("no checkpoint here"));
		manager.branch(start);
		writeFileSync(join(dir, "README.md"), "hand edit\n");
		await turn(dir, manager, "idea two\n");
		await navigate(dir, manager, unrecorded, TREE_RESTORE_CHOICE);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("base\n");
	});

	it("brings back a file that git came to ignore after the destination checkpoint", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		writeFileSync(join(dir, "local.cfg"), "v1\n");
		const start = await turn(dir, manager, "base\n");
		writeFileSync(join(dir, ".gitignore"), "local.cfg\n");
		writeFileSync(join(dir, "local.cfg"), "v2\n");
		const later = await turn(dir, manager, "later\n");

		const there = await navigate(dir, manager, start, TREE_RESTORE_ORIGINAL_CHOICE);
		expect(there.prompts[0]).toContain("M local.cfg");
		expect(readFileSync(join(dir, "local.cfg"), "utf8")).toBe("v1\n");
		const back = await navigate(dir, manager, later, TREE_RESTORE_LATEST_CHOICE);
		expect(back.notifications.some((message) => message.startsWith("Restored"))).toBe(true);
		expect(readFileSync(join(dir, "local.cfg"), "utf8")).toBe("v2\n");
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("later\n");
	});

	it("leaves a secret-looking file it cannot capture as it is and says so", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		writeFileSync(join(dir, ".env"), "TOKEN=old\n");
		git(dir, ["add", "-f", ".env"]);
		const start = await turn(dir, manager, "base\n");
		git(dir, ["rm", "--cached", "-q", ".env"]);
		writeFileSync(join(dir, ".env"), "TOKEN=new\n");
		await turn(dir, manager, "later\n");

		const result = await navigate(dir, manager, start, TREE_RESTORE_ORIGINAL_CHOICE);
		expect(readFileSync(join(dir, ".env"), "utf8")).toBe("TOKEN=new\n");
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("base\n");
		expect(result.notifications.some((message) => message.includes("left 1 file(s) as they are"))).toBe(true);
	});

	it("reports unattributed changes instead of overwriting them without confirmation", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		const { a1, u2, a2 } = seedConversation(manager);
		const rewind = new GitFileRewind(dir);
		const fixture = rewindHost(manager, async () => TREE_KEEP_CHOICE);

		writeFileSync(join(dir, "README.md"), "session state\n");
		await recordPosition(rewind, manager, fixture.host, a1);
		writeFileSync(join(dir, "README.md"), "second session state\n");
		await recordPosition(rewind, manager, fixture.host, a2);
		writeFileSync(join(dir, "README.md"), "another session or user edit\n");

		const preparation = await rewind.beforeTreeNavigation(fixture.host, u2, a2);
		expect(preparation.kind).toBe("continue");
		expect(fixture.prompts[0]).toContain("Unattributed changes to these paths will be overwritten");
		expect(fixture.prompts[0]).toContain("README.md");
		manager.branch(a1);
		if (preparation.kind === "continue") {
			await rewind.afterTreeNavigation(fixture.host, preparation.plan, manager.getLeafId());
		}
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("another session or user edit\n");
		expect(manager.getLeafId()).toBe(a1);
	});

	it("refuses to restore when the workspace changes while the confirmation is open", async () => {
		const dir = initRepo();
		const manager = SessionManager.inMemory(dir);
		const { a1, u2, a2 } = seedConversation(manager);
		const rewind = new GitFileRewind(dir);
		const fixture = rewindHost(manager, async () => {
			writeFileSync(join(dir, "README.md"), "changed during prompt\n");
			return TREE_RESTORE_CHOICE;
		});

		writeFileSync(join(dir, "README.md"), "state one\n");
		await recordPosition(rewind, manager, fixture.host, a1);
		writeFileSync(join(dir, "README.md"), "state two\n");
		await recordPosition(rewind, manager, fixture.host, a2);

		const preparation = await rewind.beforeTreeNavigation(fixture.host, u2, a2);
		manager.branch(a1);
		if (preparation.kind === "continue") {
			await rewind.afterTreeNavigation(fixture.host, preparation.plan, manager.getLeafId());
		}
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("changed during prompt\n");
		expect(fixture.notifications.map((item) => item.message)).toContain(
			"File rewind: the working tree changed while waiting for confirmation; files were not restored.",
		);
	});

	it("reports unavailable without changing files outside a git repository", async () => {
		const dir = tempDir("pi-git-rewind-nongit-");
		const manager = SessionManager.inMemory(dir);
		const { u1 } = seedConversation(manager);
		const rewind = new GitFileRewind(dir);
		const fixture = rewindHost(manager, async () => TREE_RESTORE_CHOICE);
		writeFileSync(join(dir, "README.md"), "not in git\n");

		const preparation = await rewind.beforeTreeNavigation(fixture.host, u1, manager.getLeafId());
		expect(preparation).toEqual({ kind: "continue" });
		expect(fixture.notifications[0]?.message).toContain("File rewind is unavailable");
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("not in git\n");
	});

	it("restores a checkpoint from a reopened session and new store", async () => {
		const dir = initRepo();
		const sessionDir = join(dir, "sessions");
		const manager = SessionManager.create(dir, sessionDir);
		manager.appendMessage(userMsg("start"));
		const target = manager.appendMessage(assistantMsg("saved"));
		const rewind = new GitFileRewind(dir);
		const fixture = rewindHost(manager);
		writeFileSync(join(dir, "README.md"), "checkpoint state\n");
		writeFileSync(join(dir, "untracked.txt"), "saved untracked\n");
		await recordPosition(rewind, manager, fixture.host, target);
		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBeDefined();

		writeFileSync(join(dir, "README.md"), "after crash\n");
		rmSync(join(dir, "untracked.txt"));
		const reopened = SessionManager.open(sessionFile!, sessionDir);
		const records = readGitCheckpointEntries(reopened.getEntries());
		expect(records).toHaveLength(1);
		const store = new GitCheckpointStore();
		const repo = await store.resolveRepository(dir);
		await store.restoreCheckpoint(repo!, records[0].record.checkpoint);
		expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("checkpoint state\n");
		expect(readFileSync(join(dir, "untracked.txt"), "utf8")).toBe("saved untracked\n");
	});

	it("checkpoints writes through the agent session without moving the leaf", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		git(harness.tempDir, ["init", "-b", "main"]);
		git(harness.tempDir, ["config", "user.name", "Pi Test"]);
		git(harness.tempDir, ["config", "user.email", "pi-test@example.com"]);
		writeFileSync(join(harness.tempDir, "README.md"), "initial\n");
		git(harness.tempDir, ["add", "README.md"]);
		git(harness.tempDir, ["commit", "-m", "initial"]);
		const before = repoState(harness.tempDir);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "notes.txt", content: "from tool\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("write a note");

		expect(readFileSync(join(harness.tempDir, "notes.txt"), "utf8")).toBe("from tool\n");
		const records = readGitCheckpointEntries(harness.sessionManager.getEntries());
		expect(records.length).toBeGreaterThan(0);
		const trees = records.map((item) => git(harness.tempDir, ["ls-tree", "-r", "--name-only", item.record.tree]));
		expect(trees.some((tree) => !tree.includes("notes.txt"))).toBe(true);
		expect(trees.some((tree) => tree.includes("notes.txt"))).toBe(true);
		expect(harness.sessionManager.getLeafEntry()?.type).toBe("message");
		expect(repoState(harness.tempDir)).toEqual(before);
	});

	it("records a subdirectory shell write once in absolute coordinates and marks facts stale", async () => {
		const repo = initRepo();
		const app = join(repo, "app");
		mkdirSync(app);
		writeFileSync(join(app, "out.txt"), "old\n");
		const harness = await createHarness({
			useDefaultToolPolicy: true,
			initialActiveToolNames: ["bash"],
			cwd: app,
		});
		harnesses.push(harness);
		writeTaskMemory(
			harness.sessionManager,
			updateTaskMemory(
				emptyTaskMemory(),
				{ addFacts: [{ statement: "out.txt holds the answer", sources: ["out.txt"], verifiedBy: "test" }] },
				app,
			),
		);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo x > out.txt" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("write through the shell");

		const branch = harness.sessionManager.getBranch();
		const effects = [...readRecordedFileEffects(branch).values()].find((entry) => entry.toolName === "bash");
		expect(effects?.modified).toContain(join(app, "out.txt"));
		expect(effects?.modified ?? []).not.toContain(join(app, "app", "out.txt"));
		const fact = readTaskMemory(branch).facts[0];
		expect(fact).toMatchObject({ status: "stale" });
		expect(fact?.staleReason).toContain("bash");
	});

	it("keeps a subdirectory shell write attributed in worktree-relative coordinates", async () => {
		const repo = initRepo();
		const app = join(repo, "app");
		mkdirSync(app);
		writeFileSync(join(app, "out.txt"), "old\n");
		const manager = SessionManager.inMemory(app);
		const { a1, u2 } = seedConversation(manager);
		const rewind = new GitFileRewind(app);
		const fixture = rewindHost(manager, async () => TREE_KEEP_CHOICE);

		manager.branch(a1);
		await rewind.recordTurnBoundary(fixture.host);
		await rewind.recordShellWrite(fixture.host, "shell-1");
		const shell = spawnSync("sh", ["-c", "echo x > out.txt"], { cwd: app, encoding: "utf8" });
		expect(shell.status).toBe(0);
		const changed = await rewind.recordShellResult(fixture.host, "shell-1");
		expect(changed).toEqual([join(app, "out.txt")]);

		const preparation = await rewind.beforeTreeNavigation(fixture.host, u2, a1);
		expect(preparation.kind).toBe("continue");
		expect(fixture.prompts[0]).toContain("M app/out.txt");
		expect(fixture.prompts[0]).not.toContain("Unattributed changes");
	});

	it("checkpoints before an allowed shell command that may write", async () => {
		const harness = await createHarness({ useDefaultToolPolicy: true, initialActiveToolNames: ["bash"] });
		harnesses.push(harness);
		git(harness.tempDir, ["init", "-b", "main"]);
		git(harness.tempDir, ["config", "user.name", "Pi Test"]);
		git(harness.tempDir, ["config", "user.email", "pi-test@example.com"]);
		writeFileSync(join(harness.tempDir, "README.md"), "initial\n");
		git(harness.tempDir, ["add", "README.md"]);
		git(harness.tempDir, ["commit", "-m", "initial"]);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo from shell > shell.txt" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("write through the shell");

		expect(readFileSync(join(harness.tempDir, "shell.txt"), "utf8")).toBe("from shell\n");
		const records = readGitCheckpointEntries(harness.sessionManager.getEntries());
		const trees = records.map((item) => git(harness.tempDir, ["ls-tree", "-r", "--name-only", item.record.tree]));
		expect(trees.some((tree) => !tree.includes("shell.txt"))).toBe(true);
	});

	it("fires the may-write hook only for shell calls that can change files", async () => {
		let mayWrite = 0;
		const harness = await createHarness({
			useDefaultToolPolicy: true,
			initialActiveToolNames: ["bash"],
			extensionFactories: [
				(pi) => {
					pi.on("pre_tool_may_write", () => {
						mayWrite++;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo hello" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("listed"),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo changed > shell.txt" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("written"),
		]);

		await harness.session.prompt("read only");
		expect(mayWrite).toBe(0);
		await harness.session.prompt("write a file");
		expect(mayWrite).toBe(1);
		expect(readFileSync(join(harness.tempDir, "shell.txt"), "utf8")).toBe("changed\n");
	});

	it("restores files through AgentSession tree navigation and degrades outside git", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		git(harness.tempDir, ["init", "-b", "main"]);
		git(harness.tempDir, ["config", "user.name", "Pi Test"]);
		git(harness.tempDir, ["config", "user.email", "pi-test@example.com"]);
		writeFileSync(join(harness.tempDir, "README.md"), "initial\n");
		git(harness.tempDir, ["add", "README.md"]);
		git(harness.tempDir, ["commit", "-m", "initial"]);

		const manager = harness.sessionManager;
		const { a1, u2, a2 } = seedConversation(manager);
		const direct = new GitFileRewind(harness.tempDir);
		const directHost = rewindHost(manager).host;
		writeFileSync(join(harness.tempDir, "README.md"), "state one\n");
		await recordPosition(direct, manager, directHost, a1);
		writeFileSync(join(harness.tempDir, "README.md"), "state two\n");
		await recordPosition(direct, manager, directHost, a2);

		const prompts: string[] = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				select: async (title) => {
					prompts.push(title);
					return TREE_RESTORE_CHOICE;
				},
			}),
		});
		const result = await harness.session.navigateTree(u2, { summarize: false });
		expect(result.cancelled).toBe(false);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("M README.md");
		expect(manager.getLeafId()).toBe(a1);
		expect(readFileSync(join(harness.tempDir, "README.md"), "utf8")).toBe("state one\n");

		harnesses.pop()?.cleanup();
		const nonGit = await createHarness();
		harnesses.push(nonGit);
		const nonGitTree = seedConversation(nonGit.sessionManager);
		const notifications: string[] = [];
		writeFileSync(join(nonGit.tempDir, "keep.txt"), "keep\n");
		await nonGit.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				notify: (message) => {
					notifications.push(message);
				},
			}),
		});
		await nonGit.session.navigateTree(nonGitTree.a1, { summarize: false });
		expect(nonGit.sessionManager.getLeafId()).toBe(nonGitTree.a1);
		expect(notifications.some((message) => message.includes("File rewind is unavailable"))).toBe(true);
		expect(readFileSync(join(nonGit.tempDir, "keep.txt"), "utf8")).toBe("keep\n");
	});

	it("ignores malformed checkpoint entries from a session file", () => {
		const manager = SessionManager.inMemory();
		manager.appendCustomEntry(GIT_CHECKPOINT_CUSTOM_TYPE, { checkpoint: "--help", tree: "nope" });
		expect(readGitCheckpointEntries(manager.getEntries())).toEqual([]);
	});
});

describe("undo coverage", () => {
	function repoWithFiles(): string {
		const dir = initRepo();
		writeFileSync(join(dir, ".gitignore"), ".env\nnode_modules/\ndist/\n");
		mkdirSync(join(dir, "app", "node_modules", "left-pad"), { recursive: true });
		mkdirSync(join(dir, "app", "dist"), { recursive: true });
		writeFileSync(join(dir, "app", "main.ts"), "export {};\n");
		writeFileSync(join(dir, "app", "notes.md"), "untracked notes\n");
		writeFileSync(join(dir, "app", "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
		writeFileSync(join(dir, "app", "dist", "main.js"), "built\n");
		git(dir, ["add", ".gitignore", "app/main.ts"]);
		git(dir, ["commit", "-m", "app"]);
		return dir;
	}

	it("finds the files a deletion would lose: ignored and secret-looking ones, not regenerated output", async () => {
		const dir = repoWithFiles();
		const store = new GitCheckpointStore();
		const repo = await store.resolveRepository(dir);
		if (!repo) throw new Error("expected a repository");
		expect(await store.uncapturedPaths(repo, ["app"])).toEqual([]);
		writeFileSync(join(dir, "app", ".env"), "TOKEN=x\n");
		writeFileSync(join(dir, "app", "server.pem"), "key\n");
		expect((await store.uncapturedPaths(repo, ["app"]))?.sort()).toEqual(["app/.env", "app/server.pem"]);
		expect(await store.uncapturedPaths(repo, ["app/main.ts", "app/dist"])).toEqual([]);
	});

	it("covers nothing outside the session's subtree or outside a worktree", async () => {
		const dir = repoWithFiles();
		const store = new GitCheckpointStore();
		const sub = await store.resolveRepository(join(dir, "app"));
		if (!sub) throw new Error("expected a repository");
		expect(await store.uncapturedPaths(sub, ["README.md"])).toBeUndefined();
		const rewind = new GitFileRewind(join(dir, "app"));
		expect(await rewind.undoCovers({ kind: "tracked", paths: [join(dir, "app", "main.ts")] })).toBe(true);
		expect(await rewind.undoCovers({ kind: "tracked", paths: [join(dir, "README.md")] })).toBe(false);
		const plain = tempDir("pi-no-git-");
		expect(await new GitFileRewind(plain).undoCovers({ kind: "delete", paths: [join(plain, "a")] })).toBe(false);
	});

	it("runs a workspace delete the checkpoint can undo without asking, and asks for one it cannot", async () => {
		const harness = await createHarness({ useDefaultToolPolicy: true, initialActiveToolNames: ["bash"] });
		harnesses.push(harness);
		const dir = harness.tempDir;
		git(dir, ["init", "-b", "main"]);
		git(dir, ["config", "user.name", "Pi Test"]);
		git(dir, ["config", "user.email", "pi-test@example.com"]);
		writeFileSync(join(dir, ".gitignore"), ".env\n");
		writeFileSync(join(dir, "notes.md"), "notes\n");
		writeFileSync(join(dir, ".env"), "TOKEN=x\n");
		git(dir, ["add", ".gitignore", "notes.md"]);
		git(dir, ["commit", "-m", "initial"]);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "rm notes.md" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "rm .env" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "rm -f notes.md && curl https://example.com" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("clean up");

		const decisions = harness.eventsOfType("tool_policy_decision");
		expect(decisions.map(({ decision, rule, approval }) => [decision, rule, approval?.kind])).toEqual([
			["allow", "delete", "checkpoint"],
			// Ignored by git, so no checkpoint holds it: a person must decide.
			["deny", "non-interactive", undefined],
			// The delete is undoable, but the line also reaches the network.
			["deny", "non-interactive", undefined],
		]);
		expect(existsSync(join(dir, "notes.md"))).toBe(false);
		expect(existsSync(join(dir, ".env"))).toBe(true);
		const trees = readGitCheckpointEntries(harness.sessionManager.getEntries()).map((item) =>
			git(dir, ["ls-tree", "-r", "--name-only", item.record.tree]),
		);
		// The checkpoint taken before the delete still holds the file, so /tree can bring it back.
		expect(trees.some((tree) => tree.includes("notes.md"))).toBe(true);
	});

	it("asks again when autoApproveUndoable is off", async () => {
		const harness = await createHarness({
			useDefaultToolPolicy: true,
			initialActiveToolNames: ["bash"],
			settings: { autoApproveUndoable: false },
		});
		harnesses.push(harness);
		git(harness.tempDir, ["init", "-b", "main"]);
		writeFileSync(join(harness.tempDir, "notes.md"), "notes\n");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "rm notes.md" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("clean up");
		expect(harness.eventsOfType("tool_policy_decision")).toMatchObject([
			{ decision: "deny", rule: "non-interactive" },
		]);
		expect(existsSync(join(harness.tempDir, "notes.md"))).toBe(true);
	});
});
