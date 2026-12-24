/**
 * A writable task's git worktree: created from a checkpoint of the workspace as it is now, so the
 * child sees the parent's uncommitted work; its changes collected as a patch against that
 * checkpoint; and removed afterwards. The parent's workspace, branch, and index are never touched.
 */

import { existsSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { GitCheckpointStore, runGit } from "../../core/git-checkpoint.ts";

/** A worktree a task writes in. */
export interface TaskWorktree {
	/** The worktree's root folder, a temporary folder of its own. */
	root: string;
	/** The session's working directory inside the worktree: the task's workspace. */
	workspace: string;
	/** The checkpoint commit the worktree started from; the patch is against it. */
	base: string;
	/** The parent repository's worktree root, where the patch applies. */
	toplevel: string;
	/** Links to the parent's dependency folders, relative to `root`; removed before the patch is taken. */
	links: readonly string[];
}

/** What a task changed in its worktree. */
export interface TaskChanges {
	/** Changed paths relative to the repository root, with git's status letter (A, M, D, R, ...). */
	files: { status: string; path: string }[];
	/** The patch file, when anything changed; apply it from `toplevel` with `git apply`. */
	patch?: string;
	/** Where the patch applies. */
	toplevel: string;
	/** The checkpoint commit the patch is against. */
	base: string;
}

/**
 * Dependency folders linked from the parent's workspace, so tests and type checks run without an
 * install (the worktree has no network). The parent's copy stays read-only: the sandbox mounts
 * only the worktree writable, and the session refuses tool paths that leave it through a link.
 */
const LINKED_DEPENDENCIES = ["node_modules", ".venv"];

/**
 * Create a detached worktree from a checkpoint of `cwd`'s workspace. Throws with a message for the
 * parent model when `cwd` is not in a git repository or git fails.
 */
export async function createTaskWorktree(cwd: string): Promise<TaskWorktree> {
	const store = new GitCheckpointStore();
	const repo = await store.resolveRepository(cwd);
	if (repo === undefined) throw new Error("A worktree task needs the workspace to be a git repository.");
	const checkpoint = await store.createCheckpoint(repo, await store.snapshot(repo));
	const root = mkdtempSync(join(tmpdir(), "pi-task-worktree-"));
	// No hooks: a post-checkout hook would run outside the sandbox, on a tree the parent did not commit.
	const added = await runGit(repo.toplevel, [
		"-c",
		"core.hooksPath=/dev/null",
		"worktree",
		"add",
		"--detach",
		"--quiet",
		root,
		checkpoint.commit,
	]);
	if (added.code !== 0) {
		rmSync(root, { recursive: true, force: true });
		throw new Error(`git worktree add failed: ${added.stderr.trim()}`);
	}
	const workspace = repo.scope === "" ? root : join(root, repo.scope);
	const links: string[] = [];
	for (const name of LINKED_DEPENDENCIES) {
		const source = join(cwd, name);
		const target = join(workspace, name);
		if (!existsSync(source) || existsSync(target)) continue;
		symlinkSync(source, target);
		links.push(relative(root, target));
	}
	return { root, workspace, base: checkpoint.commit, toplevel: repo.toplevel, links };
}

/**
 * Collect the worktree's changes against its base as a binary patch, written to a temporary file
 * that outlives the worktree. The worktree's own index is used; the parent's is never touched.
 */
export async function collectTaskChanges(worktree: TaskWorktree): Promise<TaskChanges> {
	// The child is done, so its dependency links go first: naming them in an exclude pathspec makes
	// git add fail when the parent's .gitignore ignores them, as it usually does node_modules.
	for (const link of worktree.links) unlinkSync(join(worktree.root, link));
	const staged = await runGit(worktree.root, ["add", "-A"]);
	if (staged.code !== 0) throw new Error(`git add failed in the task's worktree: ${staged.stderr.trim()}`);
	const names = await runGit(worktree.root, ["diff", "--cached", "--name-status", "-z", worktree.base]);
	if (names.code !== 0) throw new Error(`git diff failed in the task's worktree: ${names.stderr.trim()}`);
	const files = parseNameStatus(names.stdout.toString("utf8"));
	const result: TaskChanges = { files, toplevel: worktree.toplevel, base: worktree.base };
	if (files.length === 0) return result;
	const diff = await runGit(worktree.root, ["diff", "--cached", "--binary", worktree.base]);
	if (diff.code !== 0) throw new Error(`git diff failed in the task's worktree: ${diff.stderr.trim()}`);
	const patch = join(mkdtempSync(join(tmpdir(), "pi-task-patch-")), "changes.patch");
	writeFileSync(patch, diff.stdout);
	return { ...result, patch };
}

/** Remove the worktree and its folder; its patch stays. Never throws: a leftover folder is only temporary. */
export async function removeTaskWorktree(worktree: TaskWorktree): Promise<void> {
	await runGit(worktree.toplevel, ["worktree", "remove", "--force", worktree.root]);
	rmSync(worktree.root, { recursive: true, force: true });
	await runGit(worktree.toplevel, ["worktree", "prune"]);
}

/** Parse `git diff --name-status -z`: a status, then one path, or two for a rename or copy. */
function parseNameStatus(text: string): { status: string; path: string }[] {
	const parts = text.split("\0").filter((part) => part.length > 0);
	const files: { status: string; path: string }[] = [];
	for (let index = 0; index < parts.length; index++) {
		const status = parts[index] as string;
		const twoPaths = status.startsWith("R") || status.startsWith("C");
		const path = parts[twoPaths ? index + 2 : index + 1];
		if (path === undefined) break;
		files.push({ status: status.charAt(0), path });
		index += twoPaths ? 2 : 1;
	}
	return files;
}
