/**
 * A small POSIX shell word splitter for deciding policy on command text. It is not a shell: it
 * finds words, quoting, operators, redirections, substitutions, and heredocs so a policy can ask
 * what a command could reach, and reports anything it cannot read as unreliable instead of
 * guessing.
 */

/** One word between operators, with its raw text (quotes kept) and its value with quotes removed. */
export interface ShellWord {
	kind: "word";
	/** The word as written, including quotes. */
	text: string;
	/** The word's value for an unquoted read; quoted and escaped bytes are kept literally. */
	value: string;
	/** One more raw form, when the word holds a parameter expansion with a default. */
	alternate?: string;
}

/** An operator between words, such as `|`, `&&`, `;`, a redirection, or a bracket. */
export interface ShellOperator {
	kind: "operator";
	text: string;
}

export type ShellSegment = ShellWord | ShellOperator;

/** A command's words as the splitter found them. */
export interface ParsedShell {
	segments: readonly ShellSegment[];
	/** True when a construct works on text the splitter cannot see: substitution, quoting rules it cannot read, or an unclosed quote. */
	unreliable: boolean;
	/** Files a command reads through `<` and `<<<` or writes through `>`, `>>`, and `&>`. */
	inputFiles: readonly string[];
	outputFiles: readonly string[];
	/** The commands of `$(...)`, backticks, and process substitution, split on their own. */
	substitutions: readonly ParsedShell[];
	/** The text of heredoc bodies, which feed their command rather than run as commands. */
	heredocs: readonly string[];
}

const OPERATORS = [
	"&&",
	"||",
	";;",
	"|&",
	">>|",
	"&>>",
	">>",
	"<<",
	">&",
	"<&",
	"&>",
	"<<",
	"&",
	"|",
	";",
	"(",
	")",
	"<",
	">",
];
const INPUT_REDIRECTS = new Set(["<", "<<<", "<<", "<<-"]);
const OUTPUT_REDIRECTS = new Set([">", ">>", ">>|", "&>", ">&", "&>>"]);
/** A redirection's target is a file descriptor or a name, never a file it writes. */
const DUP_TARGET = /^[0-9-]+$/;

/** Split `text` into words and operators, tracking redirections and the commands of substitutions. */
export function parseShell(text: string): ParsedShell {
	let index = 0;
	let unreliable = false;
	const segments: ShellSegment[] = [];
	const inputFiles: string[] = [];
	const outputFiles: string[] = [];
	const substitutions: ParsedShell[] = [];
	const heredocs: string[] = [];
	let word = "";
	let raw = "";
	let wordStarted = false;
	let redirectTarget: "in" | "out" | undefined;

	const endWord = () => {
		if (!wordStarted) return;
		const segment: ShellWord = { kind: "word", text: raw, value: word };
		const alternate = parameterAlternate(raw);
		if (alternate !== undefined) segment.alternate = alternate;
		segments.push(segment);
		if (redirectTarget === "in" && !DUP_TARGET.test(word)) inputFiles.push(word);
		if (redirectTarget === "out" && !DUP_TARGET.test(word)) outputFiles.push(word);
		redirectTarget = undefined;
		word = "";
		raw = "";
		wordStarted = false;
	};
	const pushOperator = (operator: string) => {
		segments.push({ kind: "operator", text: operator });
		redirectTarget = INPUT_REDIRECTS.has(operator) ? "in" : OUTPUT_REDIRECTS.has(operator) ? "out" : undefined;
	};
	const appendWord = (piece: string, pieceRaw: string) => {
		word += piece;
		raw += pieceRaw;
		wordStarted = true;
	};

	while (index < text.length) {
		const char = text[index] as string;
		if (char === "\\") {
			const next = text[index + 1];
			appendWord(next ?? "", char + (next ?? ""));
			index += next === undefined ? 1 : 2;
			continue;
		}
		if (char === "'") {
			const close = text.indexOf("'", index + 1);
			if (close < 0) {
				unreliable = true;
				appendWord(text.slice(index + 1), text.slice(index));
				index = text.length;
				continue;
			}
			appendWord(text.slice(index + 1, close), text.slice(index, close + 1));
			index = close + 1;
			continue;
		}
		if (char === '"') {
			const read = readDoubleQuoted(text, index);
			appendWord(read.value, text.slice(index, read.end));
			if (read.unreliable) unreliable = true;
			if (read.substitution !== undefined) substitutions.push(parseShell(read.substitution));
			index = read.end;
			continue;
		}
		if (char === "$" && text[index + 1] === "(") {
			const read = readSubstitution(text, index + 2);
			appendWord(read.value, text.slice(index, read.end));
			unreliable = true;
			substitutions.push(parseShell(read.substitution));
			index = read.end;
			continue;
		}
		if (char === "`" || ((char === "<" || char === ">") && isProcessSubstitution(text, index))) {
			const start = char === "`" ? index + 1 : index + 2;
			const read = char === "`" ? readBacktick(text, start) : readSubstitution(text, start);
			appendWord("", text.slice(index, read.end));
			unreliable = true;
			substitutions.push(parseShell(read.substitution));
			index = read.end;
			continue;
		}
		if (char === "#" && !wordStarted) {
			const newline = text.indexOf("\n", index);
			index = newline < 0 ? text.length : newline;
			continue;
		}
		if (char === "\n") {
			endWord();
			segments.push({ kind: "operator", text: ";" });
			index++;
			continue;
		}
		if (/\s/.test(char)) {
			endWord();
			index++;
			continue;
		}
		const operator = OPERATORS.find((candidate) => text.startsWith(candidate, index));
		if (operator !== undefined) {
			endWord();
			pushOperator(operator);
			index += operator.length;
			// A heredoc body is data the shell feeds to the command: it never runs as a command,
			// even when the delimiter is quoted. Split it out and continue after it.
			if (operator === "<<" || operator === "<<-") {
				const lines = text.slice(index);
				const match = /^\s*([^\s]+)[^\n]*\n/.exec(lines);
				const delimiter = match?.[1];
				if (delimiter !== undefined) {
					const bodyStart = index + (match?.[0].length ?? 0);
					const endPattern = new RegExp(`^${escapeRegExp(delimiter)}\\s*$`, "m");
					const rest = text.slice(bodyStart);
					const endMatch = endPattern.exec(rest);
					heredocs.push(text.slice(bodyStart, endMatch ? bodyStart + endMatch.index : text.length));
					index = endMatch ? bodyStart + endMatch.index + endMatch[0].length : text.length;
				}
			}
			continue;
		}
		appendWord(char, char);
		index++;
	}
	endWord();
	return { segments, unreliable, inputFiles, outputFiles, substitutions, heredocs };
}

/** The commands of a shell line, split at operators that start another command. */
export function shellCommands(parsed: ParsedShell): string[][] {
	const commands: string[][] = [];
	let current: string[] = [];
	for (const segment of parsed.segments) {
		if (segment.kind === "word") {
			current.push(segment.value);
			continue;
		}
		if (
			segment.text === "|" ||
			segment.text === "|&" ||
			segment.text === "||" ||
			segment.text === "&&" ||
			segment.text === ";" ||
			segment.text === ";;" ||
			segment.text === "&" ||
			segment.text === "(" ||
			segment.text === ")"
		) {
			if (current.length > 0) commands.push(current);
			current = [];
		}
	}
	if (current.length > 0) commands.push(current);
	return commands;
}

/** The value of a word with a default, such as `${VAR:-default}`, when it can be read without shell expansion. */
function parameterAlternate(raw: string): string | undefined {
	const match = /^\$\{[A-Za-z_][A-Za-z0-9_]*:-([^{}]*)\}$/.exec(raw);
	return match?.[1];
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when `text` at `index` starts `<(`, `>(`, or `=>(`-like process substitution. */
function isProcessSubstitution(text: string, index: number): boolean {
	const char = text[index];
	return (char === "<" || char === ">") && text[index + 1] === "(";
}

function readBacktick(text: string, start: number): { end: number; substitution: string } {
	const close = text.indexOf("`", start);
	if (close < 0) return { end: text.length, substitution: text.slice(start) };
	return { end: close + 1, substitution: text.slice(start, close) };
}

function readSubstitution(text: string, start: number): { end: number; value: string; substitution: string } {
	let depth = 1;
	let index = start;
	while (index < text.length) {
		const char = text[index];
		if (char === "\\") {
			index += 2;
			continue;
		}
		if (char === "$" && text[index + 1] === "(") {
			depth++;
			index += 2;
			continue;
		}
		if (char === "(") depth++;
		if (char === ")") {
			depth--;
			if (depth === 0) {
				const inner = text.slice(start, index);
				return { end: index + 1, value: inner, substitution: inner };
			}
		}
		index++;
	}
	return { end: text.length, value: text.slice(start), substitution: text.slice(start) };
}

function readDoubleQuoted(
	text: string,
	start: number,
): { end: number; value: string; unreliable: boolean; substitution?: string } {
	let value = "";
	let unreliable = false;
	const substitutions: string[] = [];
	let index = start + 1;
	while (index < text.length) {
		const char = text[index];
		if (char === "\\" && index + 1 < text.length) {
			const next = text[index + 1] as string;
			value += '$`"\\\n'.includes(next) ? next : char + next;
			index += 2;
			continue;
		}
		if (char === '"') {
			return {
				end: index + 1,
				value,
				unreliable,
				...(substitutions.length ? { substitution: substitutions.join(";") } : {}),
			};
		}
		if (char === "$" && text[index + 1] === "(") {
			const read = readSubstitution(text, index + 2);
			unreliable = true;
			substitutions.push(read.substitution);
			index = read.end;
			continue;
		}
		if (char === "`") {
			const read = readBacktick(text, index + 1);
			unreliable = true;
			substitutions.push(read.substitution);
			index = read.end;
			continue;
		}
		value += char;
		index++;
	}
	unreliable = true;
	return {
		end: text.length,
		value,
		unreliable,
		...(substitutions.length ? { substitution: substitutions.join(";") } : {}),
	};
}
