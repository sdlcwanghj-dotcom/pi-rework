/**
 * Session-linked file rewind.
 *
 * Checkpoints are recorded as `pi.git-checkpoint` custom entries on the session tree, each naming
 * the conversation position it belongs to. `/tree` navigation checkpoints the current workspace,
 * shows the diff to the destination checkpoint, restores it after confirmation, and never moves
 * HEAD or changes the user's index.
 */

import { isAbsolute, relative, resolve } from "node:path";
import { resolvePath } from "../utils/paths.ts";
import type {
	AgentSettledEvent,
	Extension,
	ExtensionContext,
	ExtensionUIContext,
	InputEvent,
	InputEventResult,
	PreToolMayWriteEvent,
	PreToolWriteEvent,
	ToolUndoScope,
} from "./extensions/types.ts";
import {
	canonicalPathWithMissing,
	type GitCheckpoint,
	GitCheckpointStore,
	type GitFileChange,
	type GitRepository,
	isGitObjectId,
} from "./git-checkpoint.ts";
import type { ReadonlySessionManager, SessionEntry, SessionManager } from "./session-manager.ts";
import { createSyntheticSourceInfo } from "./source-info.ts";

/** Custom entry type that links a session entry to a git checkpoint. */
export const GIT_CHECKPOINT_CUSTOM_TYPE = "pi.git-checkpoint";

/** Checkpoint association stored in a `pi.git-checkpoint` custom entry. */
export interface GitCheckpointRecord {
	/** Unreferenced checkpoint commit id in the repository's object database. */
	checkpoint: string;
	/** Tree id captured by the checkpoint. */
	tree: string;
	/** HEAD commit when the checkpoint was created, or null before the first commit. */
	baseHead: string | null;
	/** ISO 8601 time the checkpoint was created. */
	createdAt: string;
	/** Session entry whose file state this checkpoint records; null for the position before any entry. */
	anchorId: string | null;
	/** Real path of the worktree root the checkpoint belongs to. */
	worktree: string;
	/** Session directory relative to the worktree root (POSIX style), or empty at the root. */
	scope: string;
	/**
	 * Set when `/tree` recorded the files it arrived with on an entry that already existed. Such a
	 * record says what the files were on that visit, not what they were when the entry was made.
	 */
	landing?: true;
}

/** A parsed checkpoint entry in session file order. */
export interface GitCheckpointEntry {
	entry: Extract<SessionEntry, { type: "custom" }>;
	record: GitCheckpointRecord;
}

/** Choices offered before a `/tree` navigation restores files. */
export const TREE_RESTORE_CHOICE = "Restore files and navigate";
export const TREE_RESTORE_ORIGINAL_CHOICE = "Restore original files and navigate";
export const TREE_RESTORE_LATEST_CHOICE = "Restore latest files and navigate";
export const TREE_KEEP_CHOICE = "Navigate without restoring files";
export const TREE_CANCEL_CHOICE = "Cancel navigation";

const MAX_DIFF_LINES = 20;
const MAX_DIRTY_LINES = 10;

/** Read a checkpoint record from persisted data. Session files are an untrusted input. */
export function parseGitCheckpointRecord(value: unknown): GitCheckpointRecord | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const data = value as Record<string, unknown>;
	if (typeof data.checkpoint !== "string" || !isGitObjectId(data.checkpoint)) return undefined;
	if (typeof data.tree !== "string" || !isGitObjectId(data.tree)) return undefined;
	if (data.baseHead !== null && data.baseHead !== undefined) {
		if (typeof data.baseHead !== "string" || !isGitObjectId(data.baseHead)) return undefined;
	}
	if (typeof data.createdAt !== "string" || data.createdAt.length === 0) return undefined;
	if (data.anchorId !== null && data.anchorId !== undefined && typeof data.anchorId !== "string") return undefined;
	if (typeof data.worktree !== "string" || typeof data.scope !== "string") return undefined;
	return {
		checkpoint: data.checkpoint,
		tree: data.tree,
		baseHead: typeof data.baseHead === "string" ? data.baseHead : null,
		createdAt: data.createdAt,
		anchorId: typeof data.anchorId === "string" ? data.anchorId : null,
		worktree: data.worktree,
		scope: data.scope,
		...(data.landing === true ? { landing: true } : {}),
	};
}

/** All valid `pi.git-checkpoint` entries of `entries`, in file order. */
export function readGitCheckpointEntries(entries: readonly SessionEntry[]): GitCheckpointEntry[] {
	const result: GitCheckpointEntry[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== GIT_CHECKPOINT_CUSTOM_TYPE) continue;
		const record = parseGitCheckpointRecord(entry.data);
		if (record) result.push({ entry, record });
	}
	return result;
}

/** Append a checkpoint entry as a side child of the current leaf, leaving the leaf unchanged. */
export function appendGitCheckpointEntry(manager: SessionManager, record: GitCheckpointRecord): string {
	const leafId = manager.getLeafId();
	const entryId = manager.appendCustomEntry(GIT_CHECKPOINT_CUSTOM_TYPE, record);
	if (leafId === null) manager.resetLeaf();
	else manager.branch(leafId);
	return entryId;
}

/** Session context an internal rewind handler works with. */
export interface GitRewindHost {
	manager: ReadonlySessionManager;
	ui: Pick<ExtensionUIContext, "notify" | "select">;
	hasUI: boolean;
	appendCheckpoint: (record: GitCheckpointRecord) => void;
	signal?: AbortSignal;
}

/** Checkpoint work prepared before a navigation changes the leaf. */
export interface TreeRewindPlan {
	repo: GitRepository;
	/** Checkpoint recording the workspace as it is left. */
	departure: GitCheckpointRecord;
	/** Checkpoint the user confirmed restoring, applied once navigation succeeds. */
	restore?: {
		target: GitCheckpointRecord;
		workspaceTree: string;
		/** Paths `workspaceTree` was captured with beyond the ones git does not ignore. */
		alsoPaths: string[];
	};
	/** Entry the navigation goes to; the leaf differs from it when a branch summary is added there. */
	destinationId: string | null;
}

/** Files a `/tree` navigation can restore, and the choice that restores them. */
interface RestoreCandidate {
	choice: string;
	heading: string;
	target: GitCheckpointRecord;
}

/** Changes one candidate would make to the working tree. */
interface RestorePreview extends RestoreCandidate {
	changes: GitFileChange[];
	/** Changed paths this session's tools did not write. */
	dirty: string[];
}

/** The outcome of preparing a `/tree` navigation. */
export type TreeRewindPreparation = { kind: "cancel" } | { kind: "continue"; plan?: TreeRewindPlan };

export class GitFileRewind {
	private readonly cwd: string;
	private readonly store: GitCheckpointStore;
	private repository: Promise<GitRepository> | undefined;
	private notifiedUnavailable = false;
	private lastErrorMessage: string | undefined;
	/** Worktree paths written by this session's write tools since the last turn boundary. */
	private readonly attributedWrites = new Set<string>();
	/** Workspace trees captured before an allowed shell call, keyed by its tool call id. */
	private readonly pendingShellSnapshots = new Map<string, string>();

	constructor(cwd: string, store: GitCheckpointStore = new GitCheckpointStore()) {
		this.cwd = resolvePath(cwd);
		this.store = store;
	}

	/**
	 * Prepare a `/tree` navigation: checkpoint the current workspace, show the diff to the
	 * destination checkpoint, and ask what to do. Returning `cancel` leaves files and leaf untouched.
	 */
	async beforeTreeNavigation(
		host: GitRewindHost,
		targetId: string,
		oldLeafId: string | null,
	): Promise<TreeRewindPreparation> {
		const repo = await this.getRepository();
		if (!repo) {
			this.notifyUnavailable(host);
			return { kind: "continue" };
		}

		let plan: TreeRewindPlan | undefined;
		try {
			const destinationId = destinationLeafId(host.manager, targetId);
			const candidates: RestoreCandidate[] = [];
			for (const candidate of restoreCandidates(findPositionFiles(host.manager, repo, destinationId))) {
				if (await this.store.hasObject(repo, candidate.target.tree)) {
					candidates.push(candidate);
					continue;
				}
				host.ui.notify(
					`File rewind unavailable: checkpoint ${shortId(candidate.target.checkpoint)} is missing from the repository.`,
					"warning",
				);
			}
			// Capture what a restore could overwrite, also files git has come to ignore since then.
			const treePaths = await Promise.all(
				candidates.map((candidate) => this.store.treePaths(repo, candidate.target.tree)),
			);
			const alsoPaths = treePaths.flat();
			const current = await this.store.snapshot(repo, alsoPaths);
			const baseline = findPositionFiles(host.manager, repo, host.manager.getLeafId()).latest;
			const departure = await this.recordLeavingWorkspace(host, repo, current.tree, oldLeafId);
			plan = { repo, departure, destinationId };

			const previews: RestorePreview[] = [];
			for (const candidate of candidates) {
				if (candidate.target.tree === current.tree) continue;
				const changes = await this.store.diffTrees(repo, current.tree, candidate.target.tree);
				const dirty = await this.findUnattributedChanges(repo, baseline, current.tree, changes);
				previews.push({ ...candidate, changes, dirty });
			}
			this.attributedWrites.clear();
			if (previews.length === 0 || !host.hasUI) return { kind: "continue", plan };

			const choices = [...previews.map((preview) => preview.choice), TREE_KEEP_CHOICE, TREE_CANCEL_CHOICE];
			const choice = await host.ui.select(buildRestorePrompt(previews), choices, { signal: host.signal });
			if (choice === TREE_CANCEL_CHOICE || choice === undefined) return { kind: "cancel" };
			const chosen = previews.find((preview) => preview.choice === choice);
			if (chosen) plan.restore = { target: chosen.target, workspaceTree: current.tree, alsoPaths };
			return { kind: "continue", plan };
		} catch (error) {
			this.attributedWrites.clear();
			if (host.signal?.aborted) return { kind: "cancel" };
			this.reportError(host, "prepare tree navigation", error);
			return { kind: "continue", ...(plan ? { plan } : {}) };
		}
	}

	/** Finish a `/tree` navigation: apply the confirmed restore and link the destination to its files. */
	async afterTreeNavigation(
		host: GitRewindHost,
		plan: TreeRewindPlan | undefined,
		newLeafId: string | null,
	): Promise<void> {
		if (!plan) return;
		const repo = plan.repo;
		let landing: GitCheckpointRecord | undefined;
		let currentTree: string | undefined;
		try {
			if (plan.restore) {
				try {
					const { target, alsoPaths } = plan.restore;
					const fresh = await this.store.snapshot(repo, alsoPaths);
					currentTree = fresh.tree;
					if (fresh.tree !== plan.restore.workspaceTree) {
						host.ui.notify(
							"File rewind: the working tree changed while waiting for confirmation; files were not restored.",
							"warning",
						);
					} else {
						const result = await this.store.restoreTree(repo, fresh.tree, target.tree);
						const restored = await this.store.snapshot(repo, await this.store.treePaths(repo, target.tree));
						currentTree = restored.tree;
						if (restored.tree === target.tree) {
							landing = target;
							host.ui.notify(
								`Restored ${result.written.length + result.deleted.length} file(s) from checkpoint ${shortId(landing.checkpoint)}.`,
								"info",
							);
						} else if (result.kept.length > 0) {
							host.ui.notify(
								`File rewind: left ${result.kept.length} file(s) as they are because no checkpoint holds their current content: ${result.kept.slice(0, MAX_DIRTY_LINES).join(", ")}`,
								"warning",
							);
						} else {
							host.ui.notify(
								"File rewind: the working tree changed during restore; files were restored only in part.",
								"warning",
							);
						}
					}
				} catch (error) {
					this.reportError(host, "restore tree navigation", error);
				}
			}

			if (!landing) {
				currentTree ??= (await this.store.snapshot(repo)).tree;
				landing =
					plan.departure.tree === currentTree
						? plan.departure
						: await this.checkpointForTree(host, repo, currentTree);
			}
			const anchorId = anchorForLeaf(host.manager, newLeafId);
			const latest = latestCheckpointForAnchor(this.applicableCheckpoints(host.manager, repo), anchorId);
			if (latest?.tree !== landing.tree) {
				const isLanding = anchorId === anchorForLeaf(host.manager, plan.destinationId);
				host.appendCheckpoint(recordForAnchor(landing, anchorId, isLanding));
			}
		} catch (error) {
			this.reportError(host, "record tree navigation", error);
		}
	}

	/** Convert a worktree-root-relative path from git into an absolute path. */
	toAbsolutePath(repo: GitRepository, path: string): string {
		return resolve(repo.toplevel, ...path.split("/"));
	}

	/**
	 * Checkpoint before a write tool changes `path` (failure-recovery baseline) and attribute the
	 * write to this session so it is not mistaken for an unattributed user change later.
	 */
	async recordToolWrite(host: GitRewindHost, path: string): Promise<void> {
		const repo = await this.getRepository();
		if (!repo) return;
		const relativePath = relative(repo.toplevel, canonicalPathWithMissing(path));
		if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) return;
		const posixPath = relativePath.replace(/\\/g, "/");
		if (!inScope(posixPath, repo.scope)) return;
		this.attributedWrites.add(posixPath);
		try {
			const snapshot = await this.store.snapshot(repo);
			await this.recordCheckpointForCurrentPosition(host, repo, snapshot.tree);
		} catch (error) {
			this.reportError(host, "write checkpoint", error);
		}
	}

	/**
	 * Checkpoint before an allowed shell call that may change files, and remember its tree so
	 * {@link recordShellResult} can attribute the paths it changed to this call. The policy cannot
	 * name the files a shell command writes, so the checkpoint covers the whole session scope.
	 */
	async recordShellWrite(host: GitRewindHost, toolCallId: string): Promise<void> {
		const repo = await this.getRepository();
		if (!repo) return;
		try {
			const snapshot = await this.store.snapshot(repo);
			await this.recordCheckpointForCurrentPosition(host, repo, snapshot.tree);
			this.pendingShellSnapshots.set(toolCallId, snapshot.tree);
		} catch (error) {
			this.reportError(host, "shell checkpoint", error);
		}
	}

	/**
	 * Compare the workspace with the tree captured before this shell call and attribute the changed
	 * paths to the call. The set used for attribution and unattributed-change checks stays
	 * worktree-root-relative; the returned absolute paths let memory mark the exact facts the shell
	 * touched, regardless of how deep the session's cwd is in the worktree.
	 */
	async recordShellResult(host: GitRewindHost, toolCallId: string): Promise<string[]> {
		const before = this.pendingShellSnapshots.get(toolCallId);
		this.pendingShellSnapshots.delete(toolCallId);
		const repo = await this.getRepository();
		if (before === undefined || !repo) return [];
		try {
			const after = await this.store.snapshot(repo);
			const paths = await this.store.changedPaths(repo, before, after.tree);
			for (const path of paths) {
				if (inScope(path, repo.scope)) this.attributedWrites.add(path);
			}
			return paths.map((path) => this.toAbsolutePath(repo, path));
		} catch (error) {
			this.reportError(host, "shell result checkpoint", error);
			return [];
		}
	}

	/**
	 * Whether the checkpoint taken before a shell call can bring back everything `undo` removes or
	 * resets, so the call can run without asking. Outside a git worktree nothing is covered.
	 */
	async undoCovers(undo: ToolUndoScope): Promise<boolean> {
		const repo = await this.getRepository();
		if (!repo) return false;
		const paths: string[] = [];
		for (const path of undo.paths) {
			const relativePath = relative(repo.toplevel, canonicalPathWithMissing(path));
			if (relativePath.startsWith("..") || isAbsolute(relativePath)) return false;
			paths.push(relativePath.replace(/\\/g, "/"));
		}
		// Resetting tracked files loses only their working copy, which every snapshot captures.
		if (undo.kind === "tracked") return paths.every((path) => path === repo.scope || inScope(path, repo.scope));
		const lost = await this.store.uncapturedPaths(repo, paths);
		return lost !== undefined && lost.length === 0;
	}

	/** Drop a shell call's captured tree when the call ends without reporting a result. */
	discardShellWrite(toolCallId: string): void {
		this.pendingShellSnapshots.delete(toolCallId);
	}

	/** Record a turn-boundary checkpoint of the current workspace on the current position. */
	async recordTurnBoundary(host: GitRewindHost): Promise<void> {
		const repo = await this.getRepository();
		if (!repo) return;
		try {
			const snapshot = await this.store.snapshot(repo);
			await this.recordCheckpointForCurrentPosition(host, repo, snapshot.tree);
			this.attributedWrites.clear();
		} catch (error) {
			this.reportError(host, "turn checkpoint", error);
		}
	}

	private async getRepository(): Promise<GitRepository | undefined> {
		if (this.repository) return this.repository;
		const repository = await this.store.resolveRepository(this.cwd);
		if (repository) this.repository = Promise.resolve(repository);
		return repository;
	}

	private applicableCheckpoints(manager: ReadonlySessionManager, repo: GitRepository): GitCheckpointRecord[] {
		return readGitCheckpointEntries(manager.getEntries())
			.map((item) => item.record)
			.filter((record) => record.worktree === repo.toplevel && record.scope === repo.scope);
	}

	private async recordLeavingWorkspace(
		host: GitRewindHost,
		repo: GitRepository,
		tree: string,
		leafId: string | null,
	): Promise<GitCheckpointRecord> {
		const checkpoints = this.applicableCheckpoints(host.manager, repo);
		const anchorId = anchorForLeaf(host.manager, leafId);
		const latest = latestCheckpointForAnchor(checkpoints, anchorId);
		if (latest?.tree === tree) return latest;
		return this.createCheckpointRecord(host, repo, tree, anchorId);
	}

	private async recordCheckpointForCurrentPosition(
		host: GitRewindHost,
		repo: GitRepository,
		tree: string,
	): Promise<GitCheckpointRecord> {
		const checkpoints = this.applicableCheckpoints(host.manager, repo);
		const anchorId = anchorForLeaf(host.manager, host.manager.getLeafId());
		const latest = latestCheckpointForAnchor(checkpoints, anchorId);
		if (latest?.tree === tree) return latest;
		return this.createCheckpointRecord(host, repo, tree, anchorId);
	}

	private async createCheckpointRecord(
		host: GitRewindHost,
		repo: GitRepository,
		tree: string,
		anchorId: string | null,
	): Promise<GitCheckpointRecord> {
		const checkpoint: GitCheckpoint = await this.store.createCheckpoint(repo, { tree });
		const record: GitCheckpointRecord = {
			checkpoint: checkpoint.commit,
			tree: checkpoint.tree,
			baseHead: checkpoint.baseHead,
			createdAt: checkpoint.createdAt,
			anchorId,
			worktree: repo.toplevel,
			scope: repo.scope,
		};
		host.appendCheckpoint(record);
		return record;
	}

	private async checkpointForTree(
		host: GitRewindHost,
		repo: GitRepository,
		tree: string,
	): Promise<GitCheckpointRecord> {
		const checkpoints = this.applicableCheckpoints(host.manager, repo);
		for (let i = checkpoints.length - 1; i >= 0; i--) {
			const candidate = checkpoints[i];
			if (candidate.tree === tree && (await this.store.hasObject(repo, candidate.checkpoint))) return candidate;
		}
		const checkpoint = await this.store.createCheckpoint(repo, { tree });
		return {
			checkpoint: checkpoint.commit,
			tree: checkpoint.tree,
			baseHead: checkpoint.baseHead,
			createdAt: checkpoint.createdAt,
			anchorId: null,
			worktree: repo.toplevel,
			scope: repo.scope,
		};
	}

	/** Paths the confirmed restore would overwrite or delete that this session's write tools did not create. */
	private async findUnattributedChanges(
		repo: GitRepository,
		baseline: GitCheckpointRecord | undefined,
		currentTree: string,
		restoreChanges: readonly GitFileChange[],
	): Promise<string[]> {
		if (!baseline || !(await this.store.hasObject(repo, baseline.checkpoint))) return [];
		const changedByRestore = new Set(restoreChanges.map((change) => change.path));
		const changes = await this.store.diffTrees(repo, baseline.tree, currentTree);
		return changes
			.map((change) => change.path)
			.filter((path) => changedByRestore.has(path) && !this.attributedWrites.has(path));
	}

	private notifyUnavailable(host: GitRewindHost): void {
		if (this.notifiedUnavailable) return;
		this.notifiedUnavailable = true;
		host.ui.notify(
			"File rewind is unavailable: this working directory is not inside a git repository (or git is not installed).",
			"warning",
		);
	}

	private reportError(host: GitRewindHost, action: string, error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		if (message === this.lastErrorMessage) return;
		this.lastErrorMessage = message;
		host.ui.notify(`File rewind could not ${action}: ${message}`, "warning");
	}
}

/**
 * Build the hidden internal extension for the write and turn-boundary hooks. Tree navigation
 * calls {@link GitFileRewind} directly so the selected conversation leaf is installed first.
 */
export function createGitRewindExtension(
	rewind: GitFileRewind,
	appendCheckpoint: (record: GitCheckpointRecord) => void,
): Extension {
	const extension: Extension = {
		path: "<core:git-rewind>",
		resolvedPath: "<core:git-rewind>",
		hidden: true,
		sourceInfo: createSyntheticSourceInfo("<core:git-rewind>", { source: "core" }),
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
	addHandler<PreToolWriteEvent, void>(extension, "pre_tool_write", (event, ctx) =>
		rewind.recordToolWrite(hostFromContext(ctx, appendCheckpoint), event.path),
	);
	addHandler<PreToolMayWriteEvent, void>(extension, "pre_tool_may_write", (event, ctx) =>
		rewind.recordShellWrite(hostFromContext(ctx, appendCheckpoint), event.toolCallId),
	);
	addHandler<InputEvent, InputEventResult | undefined>(extension, "input", async (event, ctx) => {
		if (event.streamingBehavior === undefined) {
			await rewind.recordTurnBoundary(hostFromContext(ctx, appendCheckpoint));
		}
		return undefined;
	});
	addHandler<AgentSettledEvent, void>(extension, "agent_settled", (_event, ctx) =>
		rewind.recordTurnBoundary(hostFromContext(ctx, appendCheckpoint)),
	);
	return extension;
}

function hostFromContext(
	ctx: ExtensionContext,
	appendCheckpoint: (record: GitCheckpointRecord) => void,
	signal?: AbortSignal,
): GitRewindHost {
	return {
		manager: ctx.sessionManager,
		ui: ctx.ui,
		hasUI: ctx.hasUI,
		appendCheckpoint,
		...(signal ? { signal } : {}),
	};
}

function addHandler<TEvent, TResult>(
	extension: Extension,
	event: string,
	handler: (event: TEvent, ctx: ExtensionContext) => Promise<TResult> | TResult,
): void {
	// The runner passes this event's value and context; the map erases both argument types.
	const wrapped = async (...args: unknown[]): Promise<unknown> =>
		handler(args[0] as TEvent, args[1] as ExtensionContext);
	const handlers = extension.handlers.get(event) ?? [];
	handlers.push(wrapped);
	extension.handlers.set(event, handlers);
}

/** The leaf a navigation to `targetId` leaves the session at, mirroring resolveTreeNavigationTarget. */
function destinationLeafId(manager: ReadonlySessionManager, targetId: string): string | null {
	const entry = manager.getEntry(targetId);
	if (!entry) return targetId;
	if (entry.type === "message" && entry.message.role === "user") return entry.parentId;
	if (entry.type === "custom_message") return entry.parentId;
	return entry.id;
}

/** The conversation entry a leaf's file state belongs to, following checkpoint entries to their anchor. */
function anchorForLeaf(manager: ReadonlySessionManager, leafId: string | null): string | null {
	if (leafId === null) return null;
	const entry = manager.getEntry(leafId);
	if (entry?.type === "custom" && entry.customType === GIT_CHECKPOINT_CUSTOM_TYPE) {
		const record = parseGitCheckpointRecord(entry.data);
		if (record) return record.anchorId;
	}
	return leafId;
}

function latestCheckpointForAnchor(
	checkpoints: readonly GitCheckpointRecord[],
	anchorId: string | null,
): GitCheckpointRecord | undefined {
	for (let i = checkpoints.length - 1; i >= 0; i--) {
		if (checkpoints[i].anchorId === anchorId) return checkpoints[i];
	}
	return undefined;
}

/** File states recorded for one conversation position. */
interface PositionFiles {
	/** Files when the conversation first reached the position. Later visits never replace it. */
	original?: GitCheckpointRecord;
	/** Files the last time the session was at the position. */
	latest?: GitCheckpointRecord;
}

/**
 * The files recorded for the position `leafId`. A position without a record of its own, or first
 * recorded by a later visit, has the files its nearest recorded ancestor had when the conversation
 * went on from there: what another branch did at that ancestor afterwards does not count.
 */
function findPositionFiles(manager: ReadonlySessionManager, repo: GitRepository, leafId: string | null): PositionFiles {
	const order = new Map<string, number>();
	const byAnchor = new Map<string | null, Array<{ record: GitCheckpointRecord; order: number }>>();
	const entries = manager.getEntries();
	for (let i = 0; i < entries.length; i++) order.set(entries[i].id, i);
	for (const { entry, record } of readGitCheckpointEntries(entries)) {
		if (record.worktree !== repo.toplevel || record.scope !== repo.scope) continue;
		const item = { record, order: order.get(entry.id) ?? 0 };
		const items = byAnchor.get(record.anchorId);
		if (items) items.push(item);
		else byAnchor.set(record.anchorId, [item]);
	}

	const anchorId = anchorForLeaf(manager, leafId);
	const own = byAnchor.get(anchorId) ?? [];
	const latest = own[own.length - 1]?.record;
	if (own.length > 0 && !own[0].record.landing) return { original: own[0].record, latest };

	let child = anchorId === null ? undefined : manager.getEntry(anchorId);
	while (child) {
		const leftAt = order.get(child.id) ?? 0;
		const before = (byAnchor.get(anchorForLeaf(manager, child.parentId)) ?? []).filter((item) => item.order < leftAt);
		if (before.length > 0) {
			const inherited = before[before.length - 1].record;
			return { original: inherited, latest: latest ?? inherited };
		}
		child = child.parentId === null ? undefined : manager.getEntry(child.parentId);
	}
	return { latest };
}

/** The distinct file states a navigation can restore; both are offered when they differ. */
function restoreCandidates({ original, latest }: PositionFiles): RestoreCandidate[] {
	if (original && latest && original.tree !== latest.tree) {
		return [
			{
				choice: TREE_RESTORE_ORIGINAL_CHOICE,
				heading: "Original files, from when the conversation first reached this point",
				target: original,
			},
			{
				choice: TREE_RESTORE_LATEST_CHOICE,
				heading: "Latest files, from the last time the session was at this point",
				target: latest,
			},
		];
	}
	const target = latest ?? original;
	return target ? [{ choice: TREE_RESTORE_CHOICE, heading: "Files at this point", target }] : [];
}

function recordForAnchor(
	record: GitCheckpointRecord,
	anchorId: string | null,
	isLanding: boolean,
): GitCheckpointRecord {
	return {
		checkpoint: record.checkpoint,
		tree: record.tree,
		baseHead: record.baseHead,
		createdAt: record.createdAt,
		anchorId,
		worktree: record.worktree,
		scope: record.scope,
		...(isLanding ? { landing: true } : {}),
	};
}

function buildRestorePrompt(previews: readonly RestorePreview[]): string {
	const lines: string[] = [
		previews.length > 1 ? "Restore files to one of these checkpoints?" : "Restore files to this checkpoint?",
	];
	for (const { heading, target, changes, dirty } of previews) {
		lines.push(
			"",
			`${heading}:`,
			`Checkpoint ${shortId(target.checkpoint)}${
				target.baseHead ? ` (base HEAD ${shortId(target.baseHead)})` : " (no commits yet)"
			}`,
			`Created ${target.createdAt}`,
			"Changes from the current working tree to the checkpoint:",
		);
		for (const change of changes.slice(0, MAX_DIFF_LINES)) {
			const counts =
				change.additions !== undefined || change.deletions !== undefined
					? ` (+${change.additions ?? 0}/-${change.deletions ?? 0})`
					: "";
			lines.push(`  ${change.status} ${change.path}${counts}`);
		}
		if (changes.length > MAX_DIFF_LINES) lines.push(`  ... and ${changes.length - MAX_DIFF_LINES} more`);
		if (dirty.length > 0) {
			lines.push("Unattributed changes to these paths will be overwritten:");
			for (const path of dirty.slice(0, MAX_DIRTY_LINES)) lines.push(`  ${path}`);
			if (dirty.length > MAX_DIRTY_LINES) lines.push(`  ... and ${dirty.length - MAX_DIRTY_LINES} more`);
		}
	}
	lines.push("", "HEAD, the current branch, and the git index are not changed.");
	return lines.join("\n");
}

function inScope(path: string, scope: string): boolean {
	return scope === "" || path.startsWith(`${scope}/`);
}

function shortId(id: string): string {
	return id.slice(0, 8);
}
