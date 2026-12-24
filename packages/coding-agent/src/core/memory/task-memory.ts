/**
 * Task state and facts recorded explicitly by the main agent, persisted as session custom entries on
 * the current branch so compaction never summarizes them away. Facts name the files or directories
 * they relied on; changing those files marks a fact stale until it is verified again.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SessionEntry, SessionManager } from "../session-manager.ts";
import { affectsSource, type ToolFileEffects } from "./file-effects.ts";

/** Custom entry type for the latest task state and fact list on a branch. */
export const TASK_MEMORY_ENTRY_TYPE = "pi.memory.task";

/** The tool that writes task memory; the only write path besides staleness updates. */
export const TASK_MEMORY_TOOL_NAME = "task_memory";

/** Custom entry type written per tool call that touched files, keyed by tool call id. */
export const FILE_EFFECTS_ENTRY_TYPE = "pi.memory.file-effects";

export type FactStatus = "verified" | "unverified" | "stale";

export interface FactSource {
	/** Project-relative POSIX path when inside the working directory, else absolute. */
	path: string;
	kind?: "file" | "directory" | "missing";
	/** Content or directory-tree fingerprint captured when the fact was verified. */
	fingerprint?: string;
}

export interface TaskFact {
	id: string;
	statement: string;
	sources: FactSource[];
	status: FactStatus;
	verifiedBy?: string;
	verifiedAt?: string;
	staleReason?: string;
}

export interface TaskState {
	goal?: string;
	constraints: string[];
	acceptance: string[];
	progress?: string;
	blockers: string[];
	openQuestions: string[];
}

export interface TaskMemorySnapshot {
	version: 1;
	updatedAt: string;
	task: TaskState;
	facts: TaskFact[];
}

/** One recorded tool call's file effects, attributed to the call that produced them. */
export interface RecordedFileEffects {
	toolCallId: string;
	toolName: string;
	source: "model" | "nested" | "agent";
	agentId?: string;
	parentToolCallId?: string;
	read: string[];
	modified: string[];
	unknown?: string;
}

/** Facts and state updated by one explicit `task_memory` call. */
export interface TaskMemoryUpdate {
	task?: Partial<TaskState>;
	addFacts?: Array<{ id?: string; statement: string; sources?: string[]; verifiedBy?: string }>;
	updateFacts?: Array<{
		id: string;
		statement?: string;
		sources?: string[];
		verifiedBy?: string;
		status?: "verified" | "unverified";
	}>;
	removeFactIds?: string[];
}

const DIRECTORY_FINGERPRINT_LIMIT = 1000;
const FILE_HASH_LIMIT_BYTES = 512 * 1024;
const IGNORED_DIRECTORY_NAMES = new Set([".git", "node_modules"]);

/** A fresh task memory with no goal or facts. */
export function emptyTaskMemory(): TaskMemorySnapshot {
	return {
		version: 1,
		updatedAt: new Date(0).toISOString(),
		task: { constraints: [], acceptance: [], blockers: [], openQuestions: [] },
		facts: [],
	};
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function parseFactSource(value: unknown): FactSource | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.path !== "string" || record.path.trim() === "") return undefined;
	const kind =
		record.kind === "file" || record.kind === "directory" || record.kind === "missing" ? record.kind : undefined;
	return {
		path: record.path,
		...(kind ? { kind } : {}),
		...(typeof record.fingerprint === "string" ? { fingerprint: record.fingerprint } : {}),
	};
}

/** Validate stored custom-entry data. Session files are a trust boundary: older or hand-edited
 * files can hold any JSON, so malformed facts are dropped instead of crashing prompt assembly. */
export function parseTaskMemorySnapshot(data: unknown): TaskMemorySnapshot | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const record = data as Record<string, unknown>;
	// Entries written before the version field existed are still read as v1.
	if (record.version !== undefined && record.version !== 1) return undefined;
	const taskRecord =
		typeof record.task === "object" && record.task !== null ? (record.task as Record<string, unknown>) : {};
	const rawFacts = Array.isArray(record.facts) ? record.facts : [];
	const facts: TaskFact[] = [];
	for (const item of rawFacts) {
		if (typeof item !== "object" || item === null) continue;
		const factRecord = item as Record<string, unknown>;
		if (typeof factRecord.id !== "string" || typeof factRecord.statement !== "string") continue;
		const verifiedBy = optionalString(factRecord.verifiedBy);
		const verifiedAt = optionalString(factRecord.verifiedAt);
		const staleReason = optionalString(factRecord.staleReason);
		// Stored files are a trust boundary: a verified fact must still carry its verification basis.
		const status: FactStatus =
			factRecord.status === "stale"
				? "stale"
				: factRecord.status === "verified" && verifiedBy
					? "verified"
					: "unverified";
		const sources: FactSource[] = [];
		if (Array.isArray(factRecord.sources)) {
			for (const source of factRecord.sources) {
				const parsed = parseFactSource(source);
				if (parsed) sources.push(parsed);
			}
		}
		facts.push({
			id: factRecord.id,
			statement: factRecord.statement,
			sources,
			status,
			...(verifiedBy ? { verifiedBy } : {}),
			...(verifiedAt ? { verifiedAt } : {}),
			...(staleReason ? { staleReason } : {}),
		});
	}
	const goal = optionalString(taskRecord.goal);
	const progress = optionalString(taskRecord.progress);
	const updatedAt = optionalString(record.updatedAt);
	return {
		version: 1,
		updatedAt: updatedAt ?? new Date(0).toISOString(),
		task: {
			...(goal ? { goal } : {}),
			constraints: isStringArray(taskRecord.constraints) ? taskRecord.constraints : [],
			acceptance: isStringArray(taskRecord.acceptance) ? taskRecord.acceptance : [],
			...(progress ? { progress } : {}),
			blockers: isStringArray(taskRecord.blockers) ? taskRecord.blockers : [],
			openQuestions: isStringArray(taskRecord.openQuestions) ? taskRecord.openQuestions : [],
		},
		facts,
	};
}

/** The newest valid task memory on the branch, or an empty one. */
export function readTaskMemory(branch: SessionEntry[]): TaskMemorySnapshot {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "custom" || entry.customType !== TASK_MEMORY_ENTRY_TYPE) continue;
		const parsed = parseTaskMemorySnapshot(entry.data);
		if (parsed) return parsed;
	}
	return emptyTaskMemory();
}

/**
 * Whether a `task_memory` call succeeded on the branch after its latest compaction (or ever, before
 * the first one). Staleness updates also append snapshots, so the tool result decides, not the entry.
 */
export function taskMemoryWrittenSinceCompaction(branch: SessionEntry[]): boolean {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "compaction") return false;
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		if (entry.message.toolName === TASK_MEMORY_TOOL_NAME && !entry.message.isError) return true;
	}
	return false;
}

/** Persist a task memory snapshot as a branch custom entry and return the entry id. */
export function writeTaskMemory(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	snapshot: TaskMemorySnapshot,
): string {
	return sessionManager.appendCustomEntry(TASK_MEMORY_ENTRY_TYPE, snapshot);
}

function toProjectPath(cwd: string, absolutePath: string): string {
	if (
		isAbsolute(absolutePath) &&
		(absolutePath === cwd || absolutePath.startsWith(cwd.endsWith(sep) ? cwd : `${cwd}${sep}`))
	) {
		const relativePath = relative(cwd, absolutePath).split(sep).join("/");
		return relativePath || ".";
	}
	return absolutePath;
}

/** Resolve a stored source path (project-relative or absolute) to an absolute path. */
export function resolveFactSourcePath(cwd: string, storedPath: string): string {
	return isAbsolute(storedPath) ? storedPath : resolve(cwd, storedPath);
}

/** Prefix of a directory fingerprint that covers only the first entries of a larger tree. */
const PARTIAL_FINGERPRINT_PREFIX = "partial:";

function hashDirectory(directory: string): string {
	const hash = createHash("sha256");
	let count = 0;
	let truncated = false;
	const walk = (dir: string, prefix: string): void => {
		let entries: string[];
		try {
			entries = readdirSync(dir).sort();
		} catch {
			return;
		}
		for (const name of entries) {
			if (IGNORED_DIRECTORY_NAMES.has(name)) continue;
			if (count >= DIRECTORY_FINGERPRINT_LIMIT) {
				truncated = true;
				return;
			}
			const full = join(dir, name);
			const rel = prefix ? `${prefix}/${name}` : name;
			let stats: ReturnType<typeof statSync>;
			try {
				stats = statSync(full);
			} catch {
				hash.update(`${rel}:missing\n`);
				count++;
				continue;
			}
			if (stats.isDirectory()) {
				walk(full, rel);
				continue;
			}
			hash.update(`${rel}:${stats.size}:${stats.mtimeMs}\n`);
			count++;
		}
	};
	walk(directory, "");
	const digest = hash.digest("hex");
	// A tree past the limit is only partly covered: changes beyond the first entries go unseen.
	return truncated ? `${PARTIAL_FINGERPRINT_PREFIX}${digest}` : digest;
}

/** Whether a fingerprint covers only part of a directory tree, so a recheck cannot clear it. */
export function isPartialFingerprint(source: FactSource): boolean {
	return source.fingerprint?.startsWith(PARTIAL_FINGERPRINT_PREFIX) === true;
}

/**
 * Content hashes of source files keyed by absolute path, reused while the file's stat is unchanged.
 * The owner (one session) keeps it, so the per-request recheck reads a file only after it changed.
 */
export type FingerprintCache = Map<string, { size: number; mtimeMs: number; ino: number; fingerprint: string }>;

/** Fingerprint a source file or directory at the current moment. */
export function fingerprintSource(
	cwd: string,
	storedPath: string,
	cache?: FingerprintCache,
): { kind: "file" | "directory" | "missing"; fingerprint: string } {
	const absolutePath = resolveFactSourcePath(cwd, storedPath);
	if (!existsSync(absolutePath)) return { kind: "missing", fingerprint: "" };
	try {
		const stats = statSync(absolutePath);
		if (stats.isDirectory()) {
			return { kind: "directory", fingerprint: hashDirectory(absolutePath) };
		}
		if (stats.size > FILE_HASH_LIMIT_BYTES) {
			return { kind: "file", fingerprint: `stat:${stats.size}:${stats.mtimeMs}` };
		}
		const cached = cache?.get(absolutePath);
		if (cached && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs && cached.ino === stats.ino) {
			return { kind: "file", fingerprint: cached.fingerprint };
		}
		const fingerprint = createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
		cache?.set(absolutePath, { size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino, fingerprint });
		return { kind: "file", fingerprint };
	} catch {
		return { kind: "missing", fingerprint: "" };
	}
}

function snapshotSources(cwd: string, sourcePaths: string[]): FactSource[] {
	const seen = new Set<string>();
	const sources: FactSource[] = [];
	for (const sourcePath of sourcePaths) {
		if (sourcePath.trim() === "") continue;
		const absolute = isAbsolute(sourcePath) ? sourcePath : resolve(cwd, sourcePath);
		const stored = toProjectPath(cwd, absolute);
		if (seen.has(stored)) continue;
		seen.add(stored);
		const current = fingerprintSource(cwd, stored);
		sources.push({ path: stored, kind: current.kind, fingerprint: current.fingerprint });
	}
	return sources;
}

/**
 * Re-check every verified fact's sources against disk. A missing or changed source moves the fact
 * to `stale` and records why; the fact keeps its position so the injected block stays stable.
 */
export function refreshTaskMemoryStaleness(
	snapshot: TaskMemorySnapshot,
	cwd: string,
	cache?: FingerprintCache,
	now: string = new Date().toISOString(),
): { snapshot: TaskMemorySnapshot; changed: boolean } {
	let changed = false;
	const facts = snapshot.facts.map((fact) => {
		if (fact.status !== "verified" || fact.sources.length === 0) return fact;
		const staleReason = changedSourceReason(fact, cwd, cache);
		if (!staleReason) return fact;
		changed = true;
		return { ...fact, status: "stale" as const, staleReason };
	});
	if (!changed) return { snapshot, changed: false };
	return { snapshot: { ...snapshot, updatedAt: now, facts }, changed: true };
}

/** Why a fact's sources no longer match their verified fingerprints, or undefined when all match. */
function changedSourceReason(fact: TaskFact, cwd: string, cache: FingerprintCache | undefined): string | undefined {
	for (const source of fact.sources) {
		const current = fingerprintSource(cwd, source.path, cache);
		if (current.kind === "missing") return `source missing: ${source.path}`;
		if (source.kind !== current.kind || source.fingerprint !== current.fingerprint) {
			return `source changed since verification: ${source.path}`;
		}
	}
	return undefined;
}

function sourceChangedByModification(cwd: string, source: FactSource, modifiedPaths: string[]): string | undefined {
	const sourceAbsolute = resolveFactSourcePath(cwd, source.path);
	let kind = source.kind;
	if (!kind) {
		// Without a recorded kind, a stat decides whether the source is a directory tree.
		try {
			kind = statSync(sourceAbsolute).isDirectory() ? "directory" : "file";
		} catch {
			kind = "missing";
		}
	}
	if (kind === "missing") {
		// A source recorded as absent has no tree to compare; creating that exact path affects it.
		return modifiedPaths.find((modifiedPath) => modifiedPath === sourceAbsolute);
	}
	for (const modifiedPath of modifiedPaths) {
		if (affectsSource(sourceAbsolute, kind, modifiedPath)) return modifiedPath;
	}
	return undefined;
}

/**
 * Invalidate facts whose sources a tool call touched. For a call with unknown effects, every
 * verified fact's sources are fingerprinted again: the ones that changed go stale, the rest stay.
 */
export function applyToolFileEffects(
	snapshot: TaskMemorySnapshot,
	effects: ToolFileEffects,
	toolName: string,
	cwd: string,
	cache?: FingerprintCache,
	now: string = new Date().toISOString(),
): { snapshot: TaskMemorySnapshot; changed: boolean } {
	if (effects.modified.length === 0 && !effects.unknown) return { snapshot, changed: false };
	let changed = false;
	const facts = snapshot.facts.map((fact) => {
		// Only a fact that was trusted can become untrusted. An unverified fact is already untrusted.
		if (fact.status !== "verified" || fact.sources.length === 0) return fact;
		if (effects.unknown) {
			// The call's paths are unknown, but its result is on disk: a fingerprint recheck finds the
			// sources it changed. Only a partly fingerprinted directory cannot be cleared that way.
			const partial = fact.sources.find(isPartialFingerprint);
			const staleReason = partial
				? `possibly affected by ${effects.unknown}; ${partial.path} is too large to recheck; re-verify`
				: changedSourceReason(fact, cwd, cache);
			if (staleReason) {
				changed = true;
				return { ...fact, status: "stale" as const, staleReason };
			}
		}
		for (const source of fact.sources) {
			const modified = sourceChangedByModification(cwd, source, effects.modified);
			if (modified) {
				changed = true;
				return {
					...fact,
					status: "stale" as const,
					staleReason: `modified by ${toolName}: ${toProjectPath(cwd, modified)}`,
				};
			}
		}
		return fact;
	});
	if (!changed) return { snapshot, changed: false };
	return { snapshot: { ...snapshot, updatedAt: now, facts }, changed: true };
}

function normalizeLines(values: string[] | undefined): string[] | undefined {
	if (values === undefined) return undefined;
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of values) {
		const trimmed = value.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function normalizeOptionalText(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

function nextFactId(facts: TaskFact[]): string {
	let max = 0;
	for (const fact of facts) {
		const match = /^f(\d+)$/.exec(fact.id);
		if (match) max = Math.max(max, Number(match[1]));
	}
	let candidate = max + 1;
	while (facts.some((fact) => fact.id === `f${candidate}`)) candidate++;
	return `f${candidate}`;
}

function withVerification(
	fact: TaskFact,
	sourcePaths: string[],
	verifiedBy: string | undefined,
	cwd: string,
	now: string,
): TaskFact {
	const sources = snapshotSources(cwd, sourcePaths);
	if (verifiedBy === undefined) {
		return {
			...fact,
			sources,
			status: "unverified",
			verifiedBy: undefined,
			verifiedAt: undefined,
			staleReason: undefined,
		};
	}
	return {
		...fact,
		sources,
		status: "verified",
		verifiedBy,
		verifiedAt: now,
		staleReason: undefined,
	};
}

function sameSourcePaths(sourcePaths: string[], existing: FactSource[]): boolean {
	return (
		sourcePaths.length === existing.length &&
		sourcePaths.every((sourcePath, index) => sourcePath === existing[index].path)
	);
}

function normalizeSourcePaths(cwd: string, sourcePaths: string[]): string[] {
	return sourcePaths.map((sourcePath) => toProjectPath(cwd, resolve(cwd, sourcePath)));
}

/** Apply a fact edit without letting an edit silently restore trust. Only `verifiedBy` verifies. */
function updatedFact(
	existing: TaskFact,
	statement: string,
	sourcePaths: string[],
	verifiedBy: string | undefined,
	forceUnverified: boolean,
	cwd: string,
	now: string,
): TaskFact {
	const normalized = normalizeSourcePaths(cwd, sourcePaths);
	const changedSubject = statement !== existing.statement || !sameSourcePaths(normalized, existing.sources);
	if (verifiedBy !== undefined) {
		return withVerification({ ...existing, statement }, normalized, verifiedBy, cwd, now);
	}
	if (forceUnverified || changedSubject) {
		return withVerification({ ...existing, statement }, normalized, undefined, cwd, now);
	}
	// An unrelated field did not change, so the fact keeps its status and verification snapshot.
	return existing.statement === statement ? existing : { ...existing, statement };
}

/** Apply one explicit `task_memory` update, validating fact ids and refreshing source snapshots. */
export function updateTaskMemory(
	current: TaskMemorySnapshot,
	update: TaskMemoryUpdate,
	cwd: string,
	now: string = new Date().toISOString(),
): TaskMemorySnapshot {
	const task: TaskState = { ...current.task };
	if (update.task) {
		if (update.task.goal !== undefined) task.goal = normalizeOptionalText(update.task.goal);
		if (update.task.progress !== undefined) task.progress = normalizeOptionalText(update.task.progress);
		for (const field of ["constraints", "acceptance", "blockers", "openQuestions"] as const) {
			const values = normalizeLines(update.task[field]);
			if (values !== undefined) task[field] = values;
		}
	}

	let facts = [...current.facts];
	const findIndex = (id: string): number => facts.findIndex((fact) => fact.id === id);

	for (const input of update.addFacts ?? []) {
		const id = input.id?.trim() || nextFactId(facts);
		const existingIndex = findIndex(id);
		if (existingIndex >= 0) {
			const existing = facts[existingIndex];
			const sourcePaths = input.sources ?? existing.sources.map((source) => source.path);
			facts[existingIndex] = updatedFact(
				existing,
				input.statement.trim(),
				sourcePaths,
				input.verifiedBy?.trim() || undefined,
				false,
				cwd,
				now,
			);
			continue;
		}
		const base: TaskFact = { id, statement: input.statement.trim(), sources: [], status: "unverified" };
		facts.push(withVerification(base, input.sources ?? [], input.verifiedBy?.trim() || undefined, cwd, now));
	}

	for (const input of update.updateFacts ?? []) {
		const index = findIndex(input.id);
		if (index < 0) throw new Error(`Unknown fact id "${input.id}"`);
		const existing = facts[index];
		const statement = input.statement === undefined ? existing.statement : input.statement.trim();
		const sourcePaths = input.sources ?? existing.sources.map((source) => source.path);
		const verifiedBy = input.verifiedBy?.trim();
		if (input.status === "verified" && verifiedBy === undefined) {
			throw new Error(`Fact "${input.id}" needs verifiedBy to be marked verified`);
		}
		facts[index] = updatedFact(existing, statement, sourcePaths, verifiedBy, input.status === "unverified", cwd, now);
	}

	if (update.removeFactIds && update.removeFactIds.length > 0) {
		const remove = new Set(update.removeFactIds);
		facts = facts.filter((fact) => !remove.has(fact.id));
	}

	return { version: 1, updatedAt: now, task, facts };
}

/** Read the recorded file effects for tool calls on a branch, keyed by tool call id. */
export function readRecordedFileEffects(branch: SessionEntry[]): Map<string, RecordedFileEffects> {
	const effects = new Map<string, RecordedFileEffects>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== FILE_EFFECTS_ENTRY_TYPE) continue;
		const data = entry.data;
		if (typeof data !== "object" || data === null) continue;
		const record = data as Record<string, unknown>;
		if (typeof record.toolCallId !== "string" || typeof record.toolName !== "string") continue;
		if (!Array.isArray(record.read) || !Array.isArray(record.modified)) continue;
		if (!record.read.every((item) => typeof item === "string")) continue;
		if (!record.modified.every((item) => typeof item === "string")) continue;
		const source = record.source === "nested" || record.source === "agent" ? record.source : "model";
		effects.set(record.toolCallId, {
			toolCallId: record.toolCallId,
			toolName: record.toolName,
			source,
			...(typeof record.agentId === "string" ? { agentId: record.agentId } : {}),
			...(typeof record.parentToolCallId === "string" ? { parentToolCallId: record.parentToolCallId } : {}),
			read: record.read,
			modified: record.modified,
			...(typeof record.unknown === "string" ? { unknown: record.unknown } : {}),
		});
	}
	return effects;
}

function listOrNone(values: string[]): string {
	if (values.length === 0) return "(none)";
	return values.map((value) => `- ${value}`).join("\n");
}

/** Render task state for the fixed `task_state` prompt section. Empty fields stay explicit. */
export function renderTaskState(snapshot: TaskMemorySnapshot): string {
	const { task } = snapshot;
	return [
		`Goal: ${task.goal ?? "(none)"}`,
		"Constraints:",
		listOrNone(task.constraints),
		"Acceptance:",
		listOrNone(task.acceptance),
		`Progress: ${task.progress ?? "(none)"}`,
		"Blockers:",
		listOrNone(task.blockers),
		"Open questions:",
		listOrNone(task.openQuestions),
	].join("\n");
}

/** Default token budget of the rendered `task_facts` section. */
export const DEFAULT_TASK_FACTS_BUDGET = 2000;

/** Which facts give way first when the section is over budget: stale, then unverified, then verified. */
const FACT_DROP_ORDER: readonly FactStatus[] = ["stale", "unverified", "verified"];

/**
 * Render facts for the fixed `task_facts` prompt section. Stale facts stay visible with the reason.
 * Over `budgetTokens`, the oldest facts of the least trusted status are left out, in stored order
 * otherwise, and one line names them: they stay stored and the model can remove or re-verify them.
 */
export function renderTaskFacts(snapshot: TaskMemorySnapshot, budgetTokens = DEFAULT_TASK_FACTS_BUDGET): string {
	if (snapshot.facts.length === 0) return "(none)";
	const lines = snapshot.facts.map(renderFact);
	// Same estimate as the context-instructions budget: four characters per token.
	let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
	const omitted = new Set<number>();
	for (const status of FACT_DROP_ORDER) {
		for (let index = 0; index < snapshot.facts.length && total > budgetTokens * 4; index++) {
			if (snapshot.facts[index].status !== status) continue;
			omitted.add(index);
			total -= lines[index].length + 1;
		}
	}
	const shown = lines.filter((_line, index) => !omitted.has(index));
	if (omitted.size === 0) return shown.join("\n");
	const ids = snapshot.facts.filter((_fact, index) => omitted.has(index)).map((fact) => fact.id);
	shown.push(
		`(${ids.length} more fact(s) not shown to stay within the memory budget: ${ids.join(", ")}. They remain stored; remove facts that no longer matter with task_memory removeFactIds.)`,
	);
	return shown.join("\n");
}

function renderFact(fact: TaskFact): string {
	const sources =
		fact.sources.length === 0
			? "no recorded source"
			: `sources: ${fact.sources.map((source) => source.path).join(", ")}`;
	const verification =
		fact.status === "verified"
			? `verified by ${fact.verifiedBy ?? "unknown"}${fact.verifiedAt ? ` at ${fact.verifiedAt}` : ""}`
			: fact.status === "stale"
				? `STALE, re-verify before relying on it${fact.staleReason ? `: ${fact.staleReason}` : ""}`
				: "UNVERIFIED, verify before relying on it";
	return `- [${fact.status}] ${fact.statement} (${sources}; ${verification})`;
}
