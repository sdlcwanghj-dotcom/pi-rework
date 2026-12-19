/**
 * Instruction budget and global/project conflict checks for always-on context files (AGENTS.md and
 * its fallbacks). Pure functions over the loaded files; the resource loader reports their results.
 *
 * Conflict detection is lexical: it catches the same directive stated with opposite polarity in a
 * global and a project file ("do not run tests" vs "always run tests"), and CJK lines that share
 * most of their text. Semantic conflicts that share no words are out of scope for a startup check.
 */

import { relative, sep } from "node:path";
import type { ResourceDiagnostic } from "./diagnostics.ts";

/** Default cap for the text of all always-on context files sent in the `project_context` section. */
export const DEFAULT_CONTEXT_INSTRUCTION_BUDGET = 6000;

/** A file whose own estimate exceeds this share of the budget is named as the main culprit. */
const WHOLE_FILE_BUDGET_SHARE = 0.8;

/** Minimum content words a directive must have before it is compared across files. */
const MIN_DIRECTIVE_WORDS = 3;

/** How many conflicting pairs one warning lists before it points at the rest. */
const MAX_REPORTED_CONFLICTS = 5;

/** The smaller directive must supply at least this share of the larger one's words. */
const MIN_WORD_SHARE = 0.75;

type ContextFile = { path: string; content: string };

/** Tokens in a prompt section: the section text plus the tags the prompt wraps around it. */
export function estimateSectionTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** Token estimate for the whole `project_context` section as `renderProjectContext()` renders it. */
export function estimateContextTokens(contextFiles: ContextFile[]): number {
	if (contextFiles.length === 0) return 0;
	const rendered = [
		"<project_context>",
		"Project-specific instructions and guidelines:",
		...contextFiles.map(
			({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
		),
		"</project_context>",
	].join("\n\n");
	return estimateSectionTokens(rendered);
}

/** Token estimate for one context file inside the `project_context` section. */
export function estimateContextFileTokens(file: ContextFile): number {
	return estimateSectionTokens(
		`<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>\n\n`,
	);
}

/**
 * Warn when the context files exceed `budgetTokens`. The warning gives the total and names the
 * files that dominate it, so the user knows what to trim. Domain rules belong in a skill, which is
 * advertised by name and description and loaded only when a task matches.
 */
export function checkContextInstructionBudget(
	contextFiles: ContextFile[],
	budgetTokens: number,
): ResourceDiagnostic | undefined {
	const totalTokens = estimateContextTokens(contextFiles);
	if (totalTokens <= budgetTokens) return undefined;
	const oversized = contextFiles
		.map((file) => ({ path: file.path, tokens: estimateContextFileTokens(file) }))
		.filter((file) => file.tokens > budgetTokens * WHOLE_FILE_BUDGET_SHARE);
	const oversizedText =
		oversized.length > 0
			? ` Files over ${Math.floor(budgetTokens * WHOLE_FILE_BUDGET_SHARE)} tokens on their own: ${oversized
					.map((file) => `${file.path} (~${file.tokens})`)
					.join(", ")}.`
			: "";
	return {
		type: "warning",
		message: `Context instructions use ~${totalTokens} tokens, over the ${budgetTokens}-token budget. They are sent on every request.${oversizedText} Keep build commands, prohibitions, and layout rules in AGENTS.md; move task-specific guidance into a skill.`,
		path: oversized[0]?.path ?? contextFiles[0].path,
	};
}

interface Directive {
	path: string;
	line: number;
	text: string;
	negated: boolean;
	words: Set<string>;
}

interface Conflict {
	global: Directive;
	project: Directive;
}

const NEGATION_PREFIXES = ["do not ", "don't ", "dont ", "never ", "always avoid ", "must not ", "must never "];

const NEGATION_WORDS = new Set(["not", "never", "avoid", "prohibited", "forbidden"]);

const STOP_WORDS = new Set([
	"the",
	"a",
	"an",
	"to",
	"of",
	"in",
	"on",
	"for",
	"and",
	"or",
	"should",
	"must",
	"always",
	"never",
	"do",
	"not",
	"don't",
	"dont",
]);

const CJK_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** How a line states its subject: "do not run tests" and "run tests" share the words "run tests". */
function normalizeLine(line: string): string {
	return line
		.trim()
		.toLowerCase()
		.replace(/^[-*+]\s+/, "")
		.replace(/^\d+[.)]\s+/, "")
		.replace(/\s+/g, " ")
		.replace(/[.!;:,]+$/, "")
		.trim();
}

function wordsOf(text: string): Set<string> {
	const words = new Set<string>();
	for (const word of text.split(/[\s,:"'`()/]+/)) {
		if (!word) continue;
		if (CJK_TEXT.test(word)) {
			// CJK text has no spaces between words. Bigrams give the comparison word-like units
			// and still match "do not X" with "X" after the negation is stripped.
			const characters = [...word];
			if (characters.length === 1) words.add(characters[0]);
			for (let index = 0; index < characters.length - 1; index++) {
				words.add(`${characters[index]}${characters[index + 1]}`);
			}
			continue;
		}
		if (!STOP_WORDS.has(word)) words.add(word);
	}
	return words;
}

/** The directive's subject without its leading negation, so polarity is compared separately. */
function subjectOf(normalized: string): { negated: boolean; subject: string } {
	for (const prefix of NEGATION_PREFIXES) {
		if (normalized.startsWith(prefix)) return { negated: true, subject: normalized.slice(prefix.length) };
	}
	// CJK lines have no word boundaries where a prefix would end, so "不要" is only stripped when it opens the line.
	return { negated: false, subject: normalized };
}

function parseDirective(path: string, line: number, raw: string): Directive | undefined {
	const normalized = normalizeLine(raw);
	if (!normalized) return undefined;
	if (CJK_TEXT.test(normalized)) {
		const negated = /^(不要|禁止|不可|严禁|不能|勿)/.test(normalized);
		const subject = negated ? normalized.replace(/^(不要|禁止|不可|严禁|不能|勿)/, "") : normalized;
		const words = wordsOf(subject);
		if (words.size < MIN_DIRECTIVE_WORDS) return undefined;
		return { path, line, text: raw.trim(), negated, words };
	}
	const { negated: prefixNegated, subject } = subjectOf(normalized);
	// A mid-sentence negation ("use rg, not grep") reads as a prohibition too.
	const negated = prefixNegated || subject.split(/\s+/).some((word) => NEGATION_WORDS.has(word));
	const words = wordsOf(subject);
	if (words.size < MIN_DIRECTIVE_WORDS) return undefined;
	return { path, line, text: raw.trim(), negated, words };
}

/** Directives of the loaded files, skipping lines that must not be compared. */
function collectDirectives(files: ContextFile[], skip: (file: ContextFile) => boolean): Directive[] {
	const directives: Directive[] = [];
	for (const file of files) {
		if (skip(file)) continue;
		const lines = file.content.split(/\r?\n/);
		for (let index = 0; index < lines.length; index++) {
			const directive = parseDirective(file.path, index + 1, lines[index]);
			if (directive) directives.push(directive);
		}
	}
	return directives;
}

/** Whether two directives talk about the same thing with opposite polarity. */
function conflicts(left: Directive, right: Directive): boolean {
	if (left.negated === right.negated) return false;
	const [small, large] = left.words.size <= right.words.size ? [left.words, right.words] : [right.words, left.words];
	for (const word of small) {
		if (!large.has(word)) return false;
	}
	return small.size / large.size >= MIN_WORD_SHARE;
}

/** Repository-relative path for display; outside files, including the agent directory, stay absolute. */
function displayPath(path: string, cwd: string): string {
	const relativePath = relative(cwd, path);
	if (!relativePath || relativePath.startsWith("..") || relativePath.startsWith(sep)) return path;
	return relativePath.split(sep).join("/");
}

/**
 * One warning listing the contradicting global/project pairs. The files stay stacked in the prompt
 * (global first), so the model sees both; the warning tells the user which pair to settle. Lines an
 * `AGENTS.override.md` covered stay visible for the same reason: it replaces only its directory's
 * fallback file, and the model still needs to know what the global file said.
 */
export function checkContextInstructionConflicts(
	contextFiles: ContextFile[],
	isGlobal: (file: ContextFile) => boolean,
	cwd: string,
): ResourceDiagnostic[] {
	const globalDirectives = collectDirectives(contextFiles, (file) => !isGlobal(file));
	const projectDirectives = collectDirectives(contextFiles, isGlobal);
	const found: Conflict[] = [];
	for (const globalDirective of globalDirectives) {
		for (const projectDirective of projectDirectives) {
			if (conflicts(globalDirective, projectDirective))
				found.push({ global: globalDirective, project: projectDirective });
		}
	}
	if (found.length === 0) return [];
	const lines = found
		.slice(0, MAX_REPORTED_CONFLICTS)
		.map(
			({ global, project }) =>
				`  ${displayPath(global.path, cwd)}:${global.line} "${global.text}" conflicts with ${displayPath(project.path, cwd)}:${project.line} "${project.text}"`,
		);
	if (found.length > MAX_REPORTED_CONFLICTS) lines.push(`  (${found.length - MAX_REPORTED_CONFLICTS} more)`);
	return [
		{
			type: "warning",
			message: `Global and project instructions conflict. Project files load after global ones and both stay in the prompt; keep each rule in the scope that makes the decision.\n${lines.join("\n")}`,
			path: found[0].global.path,
		},
	];
}
