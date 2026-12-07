import { isMap, isScalar, isSeq, parseDocument, Scalar, stringify } from "yaml";
import type { JsonValue } from "../core";

/** One line of the text a line read, character read or grep sees. */
export type ContentTextLine = {
	line: number;
	/** Unicode-character offsets in the whole rendered text. */
	start_char: number;
	end_char: number;
	text: string;
	/** The value this line shows, as a JSON pointer from the read's root. */
	json_pointer: string;
	/** For a line inside a multi-line string, its line number in that string. */
	string_line?: number;
};

export type ContentText = {
	text: string;
	lines: ContentTextLine[];
	/** "text": the selected value is a string, shown as is; "yaml": standard YAML. */
	format: "text" | "yaml";
};

const pointerToken = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");
// A quoted fallback (a string with a carriage return or control characters) stays on one line.
const YAML_OPTIONS = { blockQuote: "literal", lineWidth: 0, doubleQuotedMinMultiLineLength: Number.MAX_SAFE_INTEGER } as const;
let scopedTexts: WeakMap<object, string> | undefined;

/**
 * Reuse each object's YAML while `run` executes. Output budgeting re-renders the
 * same values on every pass over a copy it owns and never changes, so object
 * identity is enough; outside such a scope every call renders afresh.
 */
export function withContentTextCache<T>(run: () => T): T {
	const previous = scopedTexts;
	scopedTexts = new WeakMap();
	try {
		return run();
	} finally {
		scopedTexts = previous;
	}
}

/** The text alone, without line coordinates: a string as is, anything else as YAML. */
export function contentText(value: JsonValue): string {
	if (typeof value === "string") return value;
	if (value === null || typeof value !== "object") return stringify(value, YAML_OPTIONS);
	const cached = scopedTexts?.get(value);
	if (cached !== undefined) return cached;
	const text = stringify(value, YAML_OPTIONS);
	scopedTexts?.set(value, text);
	return text;
}

/** The lines of contentText; YAML's own final newline is not a line. */
export function contentTextLines(value: JsonValue): string[] {
	const rows = contentText(value).split("\n");
	if (typeof value !== "string" && rows.length > 1 && rows.at(-1) === "") rows.pop();
	return rows;
}

/**
 * The text form of a selected value for line reads, character reads and grep.
 * A string is shown as is, split on its own newlines. Anything else becomes
 * standard YAML whose multi-line strings are literal blocks, so stdout, stderr
 * and file contents keep their real lines; the YAML parses back to the value.
 * Each line records the most specific value it shows.
 */
export function renderContentText(value: JsonValue, basePointer = ""): ContentText {
	if (typeof value === "string")
		return {
			text: value,
			format: "text",
			lines: withCharacters(value.split("\n").map((text, index) => ({ text, json_pointer: basePointer, string_line: index + 1 }))),
		};
	const text = contentText(value);
	const rows = contentTextLines(value);
	const lineStarts: number[] = [];
	for (let offset = 0, index = 0; index < rows.length; index++) {
		lineStarts.push(offset);
		offset += rows[index]!.length + 1;
	}
	const lineOf = (offset: number) => {
		let low = 0, high = lineStarts.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (lineStarts[middle]! <= offset) low = middle;
			else high = middle - 1;
		}
		return low;
	};
	const pointers = rows.map(() => basePointer);
	const stringLines: Array<number | undefined> = rows.map(() => undefined);
	const mark = (start: number, end: number, pointer: string) => {
		for (let line = lineOf(start), last = lineOf(Math.max(start, end - 1)); line <= last; line++) {
			pointers[line] = pointer;
			stringLines[line] = undefined;
		}
	};
	const walk = (node: unknown, pointer: string) => {
		if (!node || typeof node !== "object") return;
		const range = (node as { range?: [number, number, number] }).range;
		if (range) mark(range[0], range[1], pointer);
		if (isMap(node))
			for (const pair of node.items) {
				const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
				const child = `${pointer}/${pointerToken(key)}`;
				if (isScalar(pair.key) && pair.key.range) mark(pair.key.range[0], pair.key.range[1], child);
				walk(pair.value, child);
			}
		else if (isSeq(node)) node.items.forEach((item, index) => walk(item, `${pointer}/${index}`));
		else if (range && isScalar(node) && node.type === Scalar.BLOCK_LITERAL) {
			// The header line (`|`, `|-`, `|+`) shows the field, not the string's first line.
			for (let line = lineOf(range[0]) + 1, last = lineOf(Math.max(range[0], range[1] - 1)), number = 1; line <= last; line++, number++)
				stringLines[line] = number;
		}
	};
	walk(parseDocument(text).contents, basePointer);
	return {
		text,
		format: "yaml",
		lines: withCharacters(rows.map((row, index) => ({
			text: row,
			json_pointer: pointers[index]!,
			...(stringLines[index] !== undefined ? { string_line: stringLines[index] } : {}),
		}))),
	};
}

function withCharacters(rows: Array<Omit<ContentTextLine, "line" | "start_char" | "end_char">>): ContentTextLine[] {
	let offset = 0;
	return rows.map((row, index) => {
		const end = offset + Array.from(row.text).length;
		const line = { line: index + 1, start_char: offset, end_char: end, ...row };
		offset = end + 1;
		return line;
	});
}
