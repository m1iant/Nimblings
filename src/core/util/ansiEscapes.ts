const ESC = "\u001b";

/** An escape sequence longer than this is not a real one; it is shown as text. */
const MAX_ESCAPE_LENGTH = 256;

/**
 * Removes escape sequences from a stream of chunks. A sequence split across
 * two chunks is held until its end arrives, so no fragment reaches the text.
 */
export class AnsiEscapeStripper {
	private pending = "";

	push(text: string): string {
		const input = this.pending + text;
		this.pending = "";
		let output = "";
		let index = 0;
		while (index < input.length) {
			const escape = input.indexOf(ESC, index);
			const csi = input.indexOf("\u009b", index);
			const next = escape < 0 ? csi : csi < 0 ? escape : Math.min(escape, csi);
			if (next < 0) {
				output += input.slice(index);
				break;
			}
			output += input.slice(index, next);
			const end = escapeSequenceEnd(input, next);
			if (end === undefined) {
				const rest = input.slice(next);
				if (rest.length < MAX_ESCAPE_LENGTH) {
					this.pending = rest;
					return output;
				}
				// Too long to be a sequence: keep the text and drop only the escape byte.
				index = next + 1;
				continue;
			}
			index = end;
		}
		return output;
	}

	/** Text held for an unfinished sequence at the end of the stream is dropped. */
	flush(): string {
		this.pending = "";
		return "";
	}
}

/**
 * Keeps color and style sequences (SGR, `ESC [ ... m`) and removes every other
 * escape sequence, such as window titles and cursor moves, for console display.
 * An unfinished sequence at the end is removed too.
 */
export function keepColorEscapesOnly(text: string): string {
	if (!text.includes(ESC) && !text.includes("\u009b")) return text;
	let output = "";
	let index = 0;
	while (index < text.length) {
		const escape = text.indexOf(ESC, index);
		const csi = text.indexOf("\u009b", index);
		const next = escape < 0 ? csi : csi < 0 ? escape : Math.min(escape, csi);
		if (next < 0) {
			output += text.slice(index);
			break;
		}
		output += text.slice(index, next);
		const end = escapeSequenceEnd(text, next);
		if (end === undefined) break;
		const sequence = text.slice(next, end);
		if (/^(?:\u001b\[|\u009b)[0-9;:]*m$/u.test(sequence)) output += sequence;
		index = end;
	}
	return output;
}

/** Index just after the escape sequence starting at `start`, or undefined when it is not finished yet. */
function escapeSequenceEnd(text: string, start: number): number | undefined {
	if (text[start] === "\u009b") return controlSequenceEnd(text, start + 1);
	const kind = text[start + 1];
	if (kind === undefined) return undefined;
	// A lone escape before a control character such as a newline drops only itself.
	if (kind.charCodeAt(0) < 0x20) return start + 1;
	if (kind === "[")return controlSequenceEnd(text, start + 2);
	if (kind === "]" || kind === "P" || kind === "X" || kind === "^" || kind === "_") {
		// OSC, DCS and similar strings end with BEL or ESC \.
		for (let index = start + 2; index < text.length; index += 1) {
			if (text[index] === "\u0007") return index + 1;
			if (text[index] === ESC) {
				if (index + 1 >= text.length) return undefined;
				if (text[index + 1] === "\\") return index + 2;
			}
		}
		return undefined;
	}
	if (kind === "(" || kind === ")" || kind === "*" || kind === "+" || kind === "#" || kind === "%") {
		return start + 2 < text.length ? start + 3 : undefined;
	}
	return start + 2;
}

function controlSequenceEnd(text: string, from: number): number | undefined {
	for (let index = from; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code >= 0x40 && code <= 0x7e) return index + 1;
		if (code < 0x20 || code > 0x3f) return index;
	}
	return undefined;
}

/** Moves a cut that would split an escape sequence to that sequence's start. */
export function escapeSafeEnd(text: string, end: number): number {
	const escape = text.lastIndexOf(ESC, end - 1);
	if (escape < 0 || end - escape > MAX_ESCAPE_LENGTH) return end;
	const sequenceEnd = escapeSequenceEnd(text, escape);
	return sequenceEnd === undefined || sequenceEnd > end ? escape : end;
}

/** Moves a cut that would start inside an escape sequence to just after it. */
export function escapeSafeStart(text: string, start: number): number {
	const escape = text.lastIndexOf(ESC, start - 1);
	if (escape < 0 || start - escape > MAX_ESCAPE_LENGTH) return start;
	const sequenceEnd = escapeSequenceEnd(text, escape);
	return sequenceEnd !== undefined && sequenceEnd > start ? sequenceEnd : start;
}
