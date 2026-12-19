/**
 * Editable, cross-session project memory. The notes file is written by the user or agent by hand;
 * this module only reads it. Heuristic suggestions carry a source and date and are always rendered
 * as candidates that must be re-verified, never as facts.
 *
 * Files are project-local and load only when project trust is active:
 * - `.pi/memory.md` freeform notes
 * - `.pi/memory-suggestions.jsonl`, one `{ "text", "source", "date" }` object per line
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

/** Read project memory. Untrusted projects load nothing; the caller decides from project trust. */
export function readProjectMemory(cwd: string, projectTrusted: boolean): ProjectMemoryResult {
	if (!projectTrusted) return { memory: { suggestions: [] }, diagnostics: [] };
	const diagnostics: ResourceDiagnostic[] = [];
	const notesPath = join(cwd, PROJECT_MEMORY_NOTES_PATH);
	const suggestionsPath = join(cwd, PROJECT_MEMORY_SUGGESTIONS_PATH);
	let notes: string | undefined;
	let suggestions: ProjectMemorySuggestion[] = [];
	if (existsSync(notesPath)) notes = readFileSync(notesPath, "utf8");
	if (existsSync(suggestionsPath)) {
		const parsed = parseProjectMemorySuggestions(readFileSync(suggestionsPath, "utf8"), suggestionsPath);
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

/** Render the fixed `project_memory` section. Every suggestion keeps its source, date, and re-verify marker. */
export function renderProjectMemory(memory: ProjectMemory): string {
	const parts: string[] = [];
	if (memory.notes) parts.push(memory.notes);
	if (memory.suggestions.length > 0) {
		const lines = memory.suggestions.map(
			(suggestion) => `- [re-verify] ${suggestion.text} (source: ${suggestion.source}, date: ${suggestion.date})`,
		);
		parts.push(
			[
				"Heuristic suggestions. Treat them as candidates, not facts; re-verify before relying on them.",
				...lines,
			].join("\n"),
		);
	}
	return parts.join("\n\n");
}
