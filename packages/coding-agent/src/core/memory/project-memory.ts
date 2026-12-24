/**
 * Editable, cross-session project memory. The notes file is edited by hand or appended to by
 * `/remember`; suggestions are appended by the `remember` tool after the user confirms them.
 * Suggestions carry a source and date and are always rendered as candidates that must be
 * re-verified, never as facts.
 *
 * Files are project-local and load only when project trust is active:
 * - `.pi/memory.md` freeform notes
 * - `.pi/memory-suggestions.jsonl`, one `{ "text", "source", "date" }` object per line
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ResourceDiagnostic } from "../diagnostics.ts";

export const PROJECT_MEMORY_NOTES_PATH = ".pi/memory.md";
export const PROJECT_MEMORY_SUGGESTIONS_PATH = ".pi/memory-suggestions.jsonl";

export interface ProjectMemorySuggestion {
	text: string;
	source: string;
	/** ISO calendar date (YYYY-MM-DD) the suggestion was observed. */
	date: string;
}

export interface ProjectMemory {
	notes?: string;
	suggestions: ProjectMemorySuggestion[];
}

export interface ProjectMemoryResult {
	memory: ProjectMemory;
	diagnostics: ResourceDiagnostic[];
}

/** Validate one JSONL suggestion. Files are a trust boundary: drop malformed lines with a warning. */
function parseSuggestion(value: unknown): ProjectMemorySuggestion | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.text !== "string" || record.text.trim() === "") return undefined;
	if (typeof record.source !== "string" || record.source.trim() === "") return undefined;
	if (typeof record.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(record.date)) return undefined;
	if (Number.isNaN(Date.parse(record.date))) return undefined;
	return { text: record.text.trim(), source: record.source.trim(), date: record.date };
}

/** Parse the editable suggestions file, reporting each malformed line. */
export function parseProjectMemorySuggestions(
	content: string,
	path: string,
): { suggestions: ProjectMemorySuggestion[]; diagnostics: ResourceDiagnostic[] } {
	const suggestions: ProjectMemorySuggestion[] = [];
	const diagnostics: ResourceDiagnostic[] = [];
	const lines = content.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index].trim();
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			diagnostics.push({ type: "warning", message: `Invalid suggestion on line ${index + 1}`, path });
			continue;
		}
		const suggestion = parseSuggestion(parsed);
		if (!suggestion) {
			diagnostics.push({
				type: "warning",
				message: `Suggestion on line ${index + 1} needs text, source, and a YYYY-MM-DD date`,
				path,
			});
			continue;
		}
		suggestions.push(suggestion);
	}
	return { suggestions, diagnostics };
}

/**
 * File contents keyed by absolute path, reused while the file's stat is unchanged. The owner (one
 * session) keeps it, so assembling every request's prompt reads the memory files only after a change.
 */
export type ProjectMemoryFileCache = Map<string, { size: number; mtimeMs: number; content: string }>;

/** Read project memory. Untrusted projects load nothing; the caller decides from project trust. */
export function readProjectMemory(
	cwd: string,
	projectTrusted: boolean,
	cache?: ProjectMemoryFileCache,
): ProjectMemoryResult {
	if (!projectTrusted) return { memory: { suggestions: [] }, diagnostics: [] };
	const diagnostics: ResourceDiagnostic[] = [];
	const suggestionsPath = join(cwd, PROJECT_MEMORY_SUGGESTIONS_PATH);
	const notes = readCached(join(cwd, PROJECT_MEMORY_NOTES_PATH), cache);
	const suggestionsText = readCached(suggestionsPath, cache);
	let suggestions: ProjectMemorySuggestion[] = [];
	if (suggestionsText !== undefined) {
		const parsed = parseProjectMemorySuggestions(suggestionsText, suggestionsPath);
		suggestions = parsed.suggestions;
		diagnostics.push(...parsed.diagnostics);
	}
	return {
		memory: {
			...(notes?.trim() ? { notes: notes.trim() } : {}),
			suggestions,
		},
		diagnostics,
	};
}

function readCached(path: string, cache: ProjectMemoryFileCache | undefined): string | undefined {
	if (!existsSync(path)) return undefined;
	const stats = statSync(path);
	const cached = cache?.get(path);
	if (cached && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs) return cached.content;
	const content = readFileSync(path, "utf8");
	cache?.set(path, { size: stats.size, mtimeMs: stats.mtimeMs, content });
	return content;
}

/** Append one note line to `.pi/memory.md`, creating the file when needed. Returns the file's path. */
export function appendProjectMemoryNote(cwd: string, text: string): string {
	const path = join(cwd, PROJECT_MEMORY_NOTES_PATH);
	mkdirSync(dirname(path), { recursive: true });
	const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
	const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
	appendFileSync(path, `${separator}- ${text.trim()}\n`);
	return path;
}

/** Append one suggestion to `.pi/memory-suggestions.jsonl`. Returns the file's path. */
export function appendProjectMemorySuggestion(cwd: string, suggestion: ProjectMemorySuggestion): string {
	const path = join(cwd, PROJECT_MEMORY_SUGGESTIONS_PATH);
	mkdirSync(dirname(path), { recursive: true });
	const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
	const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
	appendFileSync(path, `${separator}${JSON.stringify(suggestion)}\n`);
	return path;
}

/** Default token budget of the rendered `project_memory` section. */
export const DEFAULT_PROJECT_MEMORY_BUDGET = 2000;

/**
 * Render the fixed `project_memory` section. Every suggestion keeps its source, date, and re-verify
 * marker. Over `budgetTokens`, the oldest suggestions are left out first, then the end of the notes,
 * and a line says where the full text is.
 */
export function renderProjectMemory(memory: ProjectMemory, budgetTokens = DEFAULT_PROJECT_MEMORY_BUDGET): string {
	// Same estimate as the context-instructions budget: four characters per token.
	const budgetChars = budgetTokens * 4;
	const header = "Heuristic suggestions. Treat them as candidates, not facts; re-verify before relying on them.";
	const lines = memory.suggestions.map(
		(suggestion) => `- [re-verify] ${suggestion.text} (source: ${suggestion.source}, date: ${suggestion.date})`,
	);
	let notes = memory.notes ?? "";
	const size = (): number =>
		notes.length + (lines.length > 0 ? header.length + lines.reduce((sum, line) => sum + line.length + 1, 0) : 0);
	let droppedSuggestions = 0;
	while (lines.length > 0 && size() > budgetChars) {
		lines.shift();
		droppedSuggestions++;
	}
	let truncatedNotes = false;
	if (size() > budgetChars) {
		notes = notes.slice(0, Math.max(0, budgetChars - (size() - notes.length)));
		truncatedNotes = true;
	}
	const parts: string[] = [];
	if (notes)
		parts.push(
			truncatedNotes
				? `${notes}\n(notes truncated to the memory budget; read ${PROJECT_MEMORY_NOTES_PATH} for the rest)`
				: notes,
		);
	if (lines.length > 0 || droppedSuggestions > 0) {
		const omitted =
			droppedSuggestions > 0
				? [`(${droppedSuggestions} older suggestion(s) not shown; see ${PROJECT_MEMORY_SUGGESTIONS_PATH})`]
				: [];
		parts.push([header, ...omitted, ...lines].join("\n"));
	}
	return parts.join("\n\n");
}
