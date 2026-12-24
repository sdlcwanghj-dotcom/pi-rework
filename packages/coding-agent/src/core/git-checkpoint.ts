/**
 * Git checkpoint storage.
 *
 * A checkpoint captures the working tree of the session's directory subtree, including untracked
 * files that git does not ignore. It is written through a temporary index and stored as an
 * unreferenced commit in the repository's object database: HEAD, the current branch, and the
 * user's index are never touched.
 */

import type { ChildProcess } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnProcess, waitForChildProcess } from "../utils/child-process.ts";

/** Path segments that are never captured when untracked, even when not ignored by git. */
const EXCLUDED_DIRECTORY_SEGMENTS = new Set([
	".git",
	"node_modules",
	"bower_components",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".tox",
	".nox",
	".gradle",
	".terraform",
	".next",
	".nuxt",
	".turbo",
	".parcel-cache",
	".yarn",
	".pnpm-store",
]);

/** Untracked file names that are excluded regardless of git ignore rules. */
const EXCLUDED_FILE_NAMES = new Set([
	".env",
	".npmrc",
	".pypirc",
	".netrc",
	".git-credentials",
	"id_rsa",
	"id_ed25519",
	"id_dsa",
	"id_ecdsa",
	"credentials.json",
	"secrets.json",
	"secrets.yaml",
	"secrets.yml",
]);

/**
 * Ignored path segments whose content a build or install recreates. Deleting them loses nothing a
 * person made, so a checkpoint that does not capture them can still count as an undo.
 */
const REGENERATED_DIRECTORY_SEGMENTS = new Set([
	...[...EXCLUDED_DIRECTORY_SEGMENTS].filter((segment) => segment !== ".git"),
	"dist",
	"build",
	"target",
	"out",
	"coverage",
	".cache",
]);

/** Example environment files that hold no secrets and stay capturable. */
const EXAMPLE_ENV_FILE_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);

/** Untracked file suffixes that usually hold private keys or certificates. */
const EXCLUDED_FILE_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];

/** A worktree found for a session working directory. */
export interface GitRepository {
	/** Absolute real path of the worktree root. */
	toplevel: string;
	/** Session working directory relative to the worktree root, POSIX style; empty at the root. */
	scope: string;
}

/** One captured working tree, held in the object database as a tree object. */
export interface GitSnapshot {
	/** Tree object id of the captured working tree. */
	tree: string;
}

/** A durable checkpoint held in the repository's object database. */
export interface GitCheckpoint {
	/** Commit object id of the checkpoint. It is not referenced by any ref. */
	commit: string;
	/** Tree object id the checkpoint commit points to. */
	tree: string;
	/** HEAD commit when the checkpoint was created, or null before the first commit. */
	baseHead: string | null;
	/** ISO 8601 creation time. */
	createdAt: string;
}

/** One path that differs between two captured trees. */
export interface GitFileChange {
	/** What restoring the target tree does to the path relative to the source tree. */
	status: "A" | "M" | "D";
	path: string;
	additions?: number;
	deletions?: number;
}

/** Files restored and removed in the working tree. */
export interface GitRestoreResult {
	written: string[];
	deleted: string[];
	/** Paths left as they are on disk because the current tree does not hold their content. */
	kept: string[];
}

/** One file a restore writes from the target tree. */
interface TreeFile {
	path: string;
	mode: string;
	oid: string;
}

/** Whether `value` is a full SHA-1 or SHA-256 object id. Session records are untrusted input. */
export function isGitObjectId(value: string): boolean {
	return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value);
}

export class GitCheckpointStore {
	/** Find the git worktree containing `cwd`, or undefined when `cwd` is not inside a worktree. */
	async resolveRepository(cwd: string): Promise<GitRepository | undefined> {
		const result = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
		if (result.code !== 0) return undefined;
		const toplevelLine = result.stdout.toString("utf8").trim();
		if (!toplevelLine) return undefined;
		const toplevel = canonicalPathWithMissing(toplevelLine);
		const cwdPath = canonicalPathWithMissing(cwd);
		const rel = relative(toplevel, cwdPath);
		if (rel === "") return { toplevel, scope: "" };
		if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
		return { toplevel, scope: toPosixPath(rel) };
	}

	/**
	 * Capture the current working tree of `repo` into a tree object through a temporary index.
	 * Tracked files and untracked files that git does not ignore are captured; excluded dependency
	 * and secret paths are skipped. `alsoPaths` names files to capture even when git ignores them now,
	 * so a restore that overwrites them can be undone; secret-looking ones are still skipped.
	 */
	async snapshot(repo: GitRepository, alsoPaths: readonly string[] = []): Promise<GitSnapshot> {
		const files = await this.listWorkspaceFiles(repo, alsoPaths);
		const tempDir = mkdtempSync(join(tmpdir(), "pi-git-checkpoint-"));
		const indexFile = join(tempDir, "index");
		const env = { GIT_INDEX_FILE: indexFile };
		try {
			if (files.length === 0) {
				const emptyTree = await runGit(repo.toplevel, ["mktree"], { env, input: Buffer.alloc(0) });
				if (emptyTree.code !== 0) throw gitError("mktree", emptyTree.stderr);
				const tree = emptyTree.stdout.toString("utf8").trim();
				if (!tree) throw new Error("git mktree returned no tree object");
				return { tree };
			} else {
				const update = await runGit(repo.toplevel, ["update-index", "--add", "-z", "--stdin"], {
					env,
					input: Buffer.from(`${files.join("\0")}\0`, "utf8"),
				});
				if (update.code !== 0) throw gitError("update-index", update.stderr);
			}
			const writeTree = await runGit(repo.toplevel, ["write-tree"], { env });
			if (writeTree.code !== 0) throw gitError("write-tree", writeTree.stderr);
			const tree = writeTree.stdout.toString("utf8").trim();
			if (!tree) throw new Error("git write-tree returned no tree object");
			return { tree };
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	}

	/** Turn a captured tree into an unreferenced checkpoint commit, without touching refs or the index. */
	async createCheckpoint(repo: GitRepository, snapshot: GitSnapshot): Promise<GitCheckpoint> {
		const head = await runGit(repo.toplevel, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		const baseHead =
			head.code === 0 && head.stdout.toString("utf8").trim() ? head.stdout.toString("utf8").trim() : null;
		const createdAt = new Date().toISOString();
		const args = ["commit-tree", snapshot.tree];
		if (baseHead) args.push("-p", baseHead);
		args.push("-m", `pi checkpoint ${createdAt}`);
		const commitResult = await runGit(repo.toplevel, args, {
			env: {
				GIT_AUTHOR_NAME: "pi",
				GIT_AUTHOR_EMAIL: "pi@localhost",
				GIT_COMMITTER_NAME: "pi",
				GIT_COMMITTER_EMAIL: "pi@localhost",
				GIT_AUTHOR_DATE: createdAt,
				GIT_COMMITTER_DATE: createdAt,
			},
		});
		if (commitResult.code !== 0) throw gitError("commit-tree", commitResult.stderr);
		const commit = commitResult.stdout.toString("utf8").trim();
		if (!commit) throw new Error("git commit-tree returned no commit object");
		return { commit, tree: snapshot.tree, baseHead, createdAt };
	}

	/** Resolve a checkpoint commit or tree id to its tree id, or undefined when the object is missing. */
	async resolveTree(repo: GitRepository, commitOrTree: string): Promise<string | undefined> {
		if (!isGitObjectId(commitOrTree)) return undefined;
		const result = await runGit(repo.toplevel, ["rev-parse", "--verify", "--quiet", `${commitOrTree}^{tree}`]);
		if (result.code !== 0) return undefined;
		const tree = result.stdout.toString("utf8").trim();
		return tree || undefined;
	}

	/** List the paths that differ between two captured trees, in diff-tree path order. */
	async diffTrees(repo: GitRepository, fromTree: string, toTree: string): Promise<GitFileChange[]> {
		if (fromTree === toTree) return [];
		const [statusResult, numstatResult] = await Promise.all([
			runGit(repo.toplevel, ["diff-tree", "-r", "--name-status", "--no-renames", "-z", fromTree, toTree]),
			runGit(repo.toplevel, ["diff-tree", "-r", "--numstat", "--no-renames", "-z", fromTree, toTree]),
		]);
		if (statusResult.code !== 0) throw gitError("diff-tree", statusResult.stderr);
		if (numstatResult.code !== 0) throw gitError("diff-tree --numstat", numstatResult.stderr);

		const counts = new Map<string, { additions?: number; deletions?: number }>();
		for (const record of splitNul(numstatResult.stdout.toString("utf8"))) {
			const firstTab = record.indexOf("\t");
			const secondTab = record.indexOf("\t", firstTab + 1);
			if (firstTab < 0 || secondTab < 0) continue;
			const path = record.slice(secondTab + 1);
			const additions = Number(record.slice(0, firstTab));
			const deletions = Number(record.slice(firstTab + 1, secondTab));
			counts.set(path, {
				...(Number.isFinite(additions) ? { additions } : {}),
				...(Number.isFinite(deletions) ? { deletions } : {}),
			});
		}

		const fields = splitNul(statusResult.stdout.toString("utf8"));
		const changes: GitFileChange[] = [];
		for (let i = 0; i + 1 < fields.length; i += 2) {
			const rawStatus = fields[i];
			if (rawStatus !== "A" && rawStatus !== "M" && rawStatus !== "D" && rawStatus !== "T") continue;
			const status = rawStatus === "T" ? "M" : rawStatus;
			const path = fields[i + 1];
			const count = counts.get(path);
			changes.push({
				status,
				path,
				...(count?.additions !== undefined ? { additions: count.additions } : {}),
				...(count?.deletions !== undefined ? { deletions: count.deletions } : {}),
			});
		}
		return changes;
	}

	/**
	 * Worktree-root-relative POSIX paths whose recorded content or mode differs between two captured
	 * trees. Unlike {@link diffTrees}, this needs no file content and is cheap for large snapshots.
	 */
	async changedPaths(repo: GitRepository, fromTree: string, toTree: string): Promise<string[]> {
		if (fromTree === toTree) return [];
		const [from, to] = await Promise.all([this.listTreeEntries(repo, fromTree), this.listTreeEntries(repo, toTree)]);
		const changed = new Set<string>();
		for (const [path, entry] of from) {
			const other = to.get(path);
			if (!other || other.oid !== entry.oid || other.mode !== entry.mode) changed.add(path);
		}
		for (const path of to.keys()) {
			if (!from.has(path)) changed.add(path);
		}
		return [...changed].sort();
	}

	/** Worktree-root-relative POSIX paths of the files a captured tree holds. */
	async treePaths(repo: GitRepository, tree: string): Promise<string[]> {
		return [...(await this.listTreeEntries(repo, tree)).keys()];
	}

	/**
	 * Make the working tree files match `targetTree`, comparing against `currentTree`.
	 * A file `currentTree` does not hold is never overwritten, and a file git ignores now is never
	 * deleted. Excluded paths and anything outside the captured scope stay untouched. The git index
	 * and refs are not modified.
	 */
	async restoreTree(repo: GitRepository, currentTree: string, targetTree: string): Promise<GitRestoreResult> {
		const [currentEntries, targetEntries, workspaceFiles] = await Promise.all([
			this.listTreeEntries(repo, currentTree),
			this.listTreeEntries(repo, targetTree),
			this.listWorkspaceFiles(repo),
		]);

		const deletable = new Set(workspaceFiles);
		const deletions = [...currentEntries.keys()].filter((path) => !targetEntries.has(path) && deletable.has(path));
		const writes: TreeFile[] = [];
		const attributes: TreeFile[] = [];
		for (const [path, target] of targetEntries) {
			const file: TreeFile = { path, mode: target.mode, oid: target.oid };
			const current = currentEntries.get(path);
			if (!current || current.oid !== target.oid || current.mode !== target.mode) writes.push(file);
			else if (path === ".gitattributes" || path.endsWith("/.gitattributes")) attributes.push(file);
		}

		const stagingRoot = mkdtempSync(join(tmpdir(), "pi-git-restore-"));
		try {
			// Check everything out first: a missing object or a failing filter then changes no file.
			const staged = await this.stageFiles(repo, stagingRoot, writes, attributes);

			for (const path of deletions) {
				const full = resolveTreePath(repo.toplevel, path);
				unlinkSync(full);
				pruneEmptyParents(dirname(full), repo.toplevel);
			}

			const written: string[] = [];
			const kept: string[] = [];
			for (const write of writes) {
				const existing = lstatIfExists(resolveTreePath(repo.toplevel, write.path));
				if (existing && !existing.isDirectory() && !currentEntries.has(write.path)) {
					kept.push(write.path);
					continue;
				}
				writeTreeFile(repo.toplevel, write.path, write.mode, readStagedFile(staged, write.path));
				written.push(write.path);
			}
			return { written, deleted: deletions, kept };
		} finally {
			rmSync(stagingRoot, { recursive: true, force: true });
		}
	}

	/**
	 * Restore the working tree to a saved checkpoint commit. This is the failure-recovery entry
	 * point: it needs only the repository and the checkpoint commit id, not session state.
	 */
	async restoreCheckpoint(repo: GitRepository, commit: string): Promise<GitRestoreResult> {
		const targetTree = await this.resolveTree(repo, commit);
		if (!targetTree) throw new Error(`Checkpoint ${commit} is not available in the repository object database`);
		const currentTree = (await this.snapshot(repo)).tree;
		return this.restoreTree(repo, currentTree, targetTree);
	}

	/** Whether `commitOrTree` exists in the repository's object database as a commit or tree. */
	async hasObject(repo: GitRepository, commitOrTree: string): Promise<boolean> {
		return (await this.resolveTree(repo, commitOrTree)) !== undefined;
	}

	/**
	 * Paths under `paths` (worktree-root-relative POSIX) that a call removing or rewriting them would
	 * lose because no snapshot captures them: ignored files and secret-looking untracked files, except
	 * regenerated build and dependency output. Undefined when a path is outside the snapshot scope or
	 * git cannot answer; callers treat that as "not covered".
	 */
	async uncapturedPaths(repo: GitRepository, paths: readonly string[]): Promise<string[] | undefined> {
		if (paths.some((path) => !inScope(path, repo.scope) || path === "" || path === repo.scope)) return undefined;
		// Literal pathspecs: a file named `*.log` names only itself.
		const env = { GIT_LITERAL_PATHSPECS: "1" };
		const [ignored, untracked] = await Promise.all([
			runGit(repo.toplevel, ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory", "--", ...paths], {
				env,
			}),
			runGit(repo.toplevel, ["ls-files", "-z", "-o", "--exclude-standard", "--", ...paths], { env }),
		]);
		if (ignored.code !== 0 || untracked.code !== 0) return undefined;
		const lost = [
			...splitNul(ignored.stdout.toString("utf8")),
			...splitNul(untracked.stdout.toString("utf8")).filter(isExcludedUntrackedPath),
		];
		return lost.filter((path) => !path.split("/").some((segment) => REGENERATED_DIRECTORY_SEGMENTS.has(segment)));
	}

	/**
	 * Files inside `repo.scope` that a snapshot with `alsoPaths` captures, as worktree-root-relative
	 * POSIX paths.
	 */
	private async listWorkspaceFiles(repo: GitRepository, alsoPaths: readonly string[] = []): Promise<string[]> {
		const [tracked, untracked] = await Promise.all([
			runGit(repo.toplevel, ["ls-files", "-z", "-c"]),
			runGit(repo.toplevel, ["ls-files", "-z", "-o", "--exclude-standard"]),
		]);
		if (tracked.code !== 0) throw gitError("ls-files", tracked.stderr);
		if (untracked.code !== 0) throw gitError("ls-files --others", untracked.stderr);

		const paths = new Set<string>();
		for (const path of splitNul(tracked.stdout.toString("utf8"))) {
			if (inScope(path, repo.scope)) paths.add(path);
		}
		for (const path of splitNul(untracked.stdout.toString("utf8"))) {
			if (inScope(path, repo.scope) && !isExcludedUntrackedPath(path)) paths.add(path);
		}
		for (const path of alsoPaths) {
			if (paths.has(path) || !inScope(path, repo.scope) || isExcludedUntrackedPath(path)) continue;
			// Git refuses to add a path that a symlinked directory leads to.
			const parent = dirname(resolveTreePath(repo.toplevel, path));
			if (canonicalPathWithMissing(parent) === parent) paths.add(path);
		}

		const files: string[] = [];
		for (const path of paths) {
			const stat = lstatIfExists(resolveTreePath(repo.toplevel, path));
			if (stat && (stat.isFile() || stat.isSymbolicLink())) files.push(path);
		}
		files.sort();
		return files;
	}

	/** Blob entries of a tree, keyed by worktree-root-relative POSIX path. Non-blob entries are skipped. */
	private async listTreeEntries(
		repo: GitRepository,
		tree: string,
	): Promise<Map<string, { mode: string; oid: string }>> {
		const result = await runGit(repo.toplevel, ["ls-tree", "-r", "-z", tree]);
		if (result.code !== 0) throw gitError("ls-tree", result.stderr);
		const entries = new Map<string, { mode: string; oid: string }>();
		for (const record of splitNul(result.stdout.toString("utf8"))) {
			const tab = record.indexOf("\t");
			if (tab < 0) continue;
			const [mode, type, oid] = record.slice(0, tab).split(" ");
			if (type !== "blob" || !mode || !oid) continue;
			entries.set(record.slice(tab + 1), { mode, oid });
		}
		return entries;
	}

	/**
	 * Check `writes` out into a scratch worktree under `stagingRoot` and return its path. Git does the
	 * checkout, so line endings and smudge filters (Git LFS) apply as in a normal checkout, by the
	 * target tree's own attribute files: `attributes` holds those that `writes` does not.
	 */
	private async stageFiles(
		repo: GitRepository,
		stagingRoot: string,
		writes: readonly TreeFile[],
		attributes: readonly TreeFile[],
	): Promise<string> {
		const worktree = join(stagingRoot, "worktree");
		mkdirSync(worktree);
		if (writes.length === 0) return worktree;
		// Attribute files above the session's subtree apply to it but are not part of the tree.
		const segments = repo.scope === "" ? [] : repo.scope.split("/");
		for (let depth = 0; depth < segments.length; depth++) {
			const source = join(repo.toplevel, ...segments.slice(0, depth), ".gitattributes");
			const directory = join(worktree, ...segments.slice(0, depth));
			mkdirSync(directory, { recursive: true });
			if (lstatIfExists(source)?.isFile()) copyFileSync(source, join(directory, ".gitattributes"));
		}

		const gitDir = await runGit(repo.toplevel, ["rev-parse", "--absolute-git-dir"]);
		if (gitDir.code !== 0) throw gitError("rev-parse", gitDir.stderr);
		const env = {
			GIT_DIR: gitDir.stdout.toString("utf8").trim(),
			GIT_WORK_TREE: worktree,
			GIT_INDEX_FILE: join(stagingRoot, "index"),
		};
		const records = [...writes, ...attributes].map((file) => `${file.mode} ${file.oid}\t${file.path}\0`);
		const index = await runGit(worktree, ["update-index", "-z", "--index-info"], {
			env,
			input: Buffer.from(records.join(""), "utf8"),
		});
		if (index.code !== 0) throw gitError("update-index", index.stderr);
		const checkout = await runGit(worktree, ["checkout-index", "--all", "--force"], { env });
		if (checkout.code !== 0) throw gitError("checkout-index", checkout.stderr);
		for (const write of writes) {
			if (!lstatIfExists(resolveTreePath(worktree, write.path))) {
				throw new Error(`Git did not check out ${write.path} from the checkpoint`);
			}
		}
		return worktree;
	}
}

/** What one git command printed and how it exited. */
export interface GitRunResult {
	code: number;
	stdout: Buffer;
	stderr: string;
}

/** Extra environment and standard input of one git command. */
export interface GitRunOptions {
	input?: Buffer;
	env?: NodeJS.ProcessEnv;
}

/** Run a git plumbing command against `cwd` without a shell, collecting binary stdout. */
export async function runGit(cwd: string, args: string[], options?: GitRunOptions): Promise<GitRunResult> {
	let child: ChildProcess;
	try {
		child = spawnProcess("git", ["-C", cwd, ...args], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options?.env },
		});
	} catch (error) {
		return { code: 1, stdout: Buffer.alloc(0), stderr: error instanceof Error ? error.message : String(error) };
	}
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
	// A child that exits before reading stdin (for example a missing git binary) can emit EPIPE here.
	child.stdin?.on("error", () => {});
	child.stdin?.end(options?.input);
	try {
		const code = await waitForChildProcess(child);
		return {
			code: code ?? 1,
			stdout: Buffer.concat(stdout),
			stderr: Buffer.concat(stderr).toString("utf8"),
		};
	} catch (error) {
		return { code: 1, stdout: Buffer.alloc(0), stderr: error instanceof Error ? error.message : String(error) };
	}
}

function gitError(command: string, stderr: string): Error {
	return new Error(`git ${command} failed${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
}

function splitNul(text: string): string[] {
	return text.split("\0").filter((part) => part.length > 0);
}

function toPosixPath(path: string): string {
	return sep === "\\" ? path.replace(/\\/g, "/") : path;
}

/** Resolve symlinks for existing prefixes without failing when the path does not exist yet. */
export function canonicalPathWithMissing(path: string): string {
	const absolute = resolve(path);
	let current = absolute;
	const trailing: string[] = [];
	while (true) {
		try {
			const real = realpathSync(current);
			return trailing.length === 0 ? real : join(real, ...trailing.reverse());
		} catch {
			const parent = dirname(current);
			if (parent === current) return absolute;
			trailing.push(current.slice(parent.length).replace(/^[/\\]/, ""));
			current = parent;
		}
	}
}

function inScope(path: string, scope: string): boolean {
	return scope === "" || path.startsWith(`${scope}/`);
}

/** Excluded dependency directories and secret-looking files are skipped for untracked paths only. */
function isExcludedUntrackedPath(path: string): boolean {
	const segments = path.split("/");
	if (segments.some((segment) => EXCLUDED_DIRECTORY_SEGMENTS.has(segment))) return true;
	const name = (segments[segments.length - 1] ?? "").toLowerCase();
	if (EXCLUDED_FILE_NAMES.has(name)) return true;
	if (name === ".env" || (name.startsWith(".env.") && !EXAMPLE_ENV_FILE_NAMES.has(name))) return true;
	return EXCLUDED_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function lstatIfExists(path: string) {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

function resolveTreePath(toplevel: string, path: string): string {
	const full = resolve(toplevel, ...path.split("/"));
	const rel = relative(toplevel, full);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Refusing to access a path outside the worktree: ${path}`);
	}
	return full;
}

function pruneEmptyParents(directory: string, stopAt: string): void {
	let current = directory;
	while (current !== stopAt && current.startsWith(`${stopAt}${sep}`)) {
		try {
			rmdirSync(current);
		} catch {
			return;
		}
		const parent = dirname(current);
		if (parent === current) return;
		current = parent;
	}
}

/** Content of a checked out file, or the target of a checked out symlink. */
function readStagedFile(worktree: string, path: string): Buffer {
	const full = resolveTreePath(worktree, path);
	return lstatSync(full).isSymbolicLink() ? Buffer.from(readlinkSync(full), "utf8") : readFileSync(full);
}

function writeTreeFile(toplevel: string, path: string, mode: string, content: Buffer): void {
	const full = resolveTreePath(toplevel, path);
	let existing = lstatIfExists(full);
	if (existing?.isDirectory()) {
		try {
			rmdirSync(full);
		} catch {
			throw new Error(`Cannot replace directory with file while restoring checkpoint: ${path}`);
		}
		existing = undefined;
	}
	mkdirSync(dirname(full), { recursive: true });
	if (mode === "120000") {
		if (existing) unlinkSync(full);
		symlinkSync(content.toString("utf8"), full);
		return;
	}
	if (existing?.isSymbolicLink()) unlinkSync(full);
	const temp = join(dirname(full), `.pi-rewind-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);
	try {
		writeFileSync(temp, content);
		chmodSync(temp, mode === "100755" ? 0o755 : 0o644);
		renameSync(temp, full);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// The temporary file was already moved or never created.
		}
		throw error;
	}
}
