import { escapeSafeEnd, escapeSafeStart } from "../util/ansiEscapes";
import { prefixEndWithinBytes, suffixStartWithinBytes, utf8ByteLength } from "../util/utf8";

/**
 * What a person sees of a Shell command: stdout and stderr together in the
 * order they arrived, with the command's own color codes, like a console.
 * The server keeps it while the command runs and saves it when it ends; the
 * page rebuilds the same buffer from a snapshot plus later chunks, so the
 * running view and the saved view are cut by the same rule.
 */

/** Head and tail of the console text kept per command; the middle of a longer output is omitted. */
export const SHELL_CONSOLE_OUTPUT_BYTES = 64 * 1024;

export type ShellConsoleOutputState = {
	head: string;
	tail: string;
	/** Every byte the command wrote, including the omitted middle. */
	bytes: number;
	truncated: boolean;
	/** Sequence number of the next chunk this buffer has not seen. */
	next_sequence: number;
};

export type ShellConsoleOutputText = {
	text: string;
	bytes: number;
	truncated: boolean;
};

export class ShellConsoleOutputBuffer {
	private readonly headLimit: number;
	private readonly tailLimit: number;
	private head: string;
	private headBytes: number;
	private tail: string;
	private tailBytes: number;
	private bytes: number;
	private truncated: boolean;
	private nextSequence: number;

	constructor(
		private readonly maxBytes = SHELL_CONSOLE_OUTPUT_BYTES,
		state?: ShellConsoleOutputState,
	) {
		this.headLimit = Math.ceil(Math.max(0, maxBytes) / 2);
		this.tailLimit = Math.max(0, maxBytes) - this.headLimit;
		this.head = state?.head ?? "";
		this.headBytes = utf8ByteLength(this.head);
		this.tail = state?.tail ?? "";
		this.tailBytes = utf8ByteLength(this.tail);
		this.bytes = state?.bytes ?? this.headBytes + this.tailBytes;
		this.truncated = state?.truncated ?? false;
		this.nextSequence = state?.next_sequence ?? 0;
	}

	/** Appends one chunk; `sequence` is the chunk's number in the whole process output. */
	push(text: string, sequence?: number): void {
		if (sequence !== undefined) this.nextSequence = Math.max(this.nextSequence, sequence + 1);
		if (text.length === 0) return;
		const textBytes = utf8ByteLength(text);
		this.bytes += textBytes;
		if (!this.truncated) {
			if (this.headBytes + textBytes <= this.maxBytes) {
				this.head += text;
				this.headBytes += textBytes;
				return;
			}
			const whole = this.head + text;
			this.truncated = true;
			const headEnd = escapeSafeEnd(whole, prefixEndWithinBytes(whole, 0, this.headLimit));
			this.head = whole.slice(0, headEnd);
			this.headBytes = utf8ByteLength(this.head);
			this.tail = "";
			this.tailBytes = 0;
			this.appendTail(whole.slice(headEnd));
			return;
		}
		this.appendTail(text);
	}

	state(): ShellConsoleOutputState {
		return {
			head: this.head,
			tail: this.tail,
			bytes: this.bytes,
			truncated: this.truncated,
			next_sequence: this.nextSequence,
		};
	}

	snapshot(): ShellConsoleOutputText {
		return shellConsoleOutputText(this.state());
	}

	private appendTail(text: string): void {
		if (this.tailLimit === 0) return;
		this.tail += text;
		this.tailBytes += utf8ByteLength(text);
		if (this.tailBytes <= this.tailLimit) return;
		const start = escapeSafeStart(
			this.tail,
			suffixStartWithinBytes(this.tail, this.tailBytes - this.tailLimit),
		);
		this.tailBytes -= utf8ByteLength(this.tail.slice(0, start));
		this.tail = this.tail.slice(start);
	}
}

/** The text a buffer state shows, with the same omission line as the model's Shell output. */
export function shellConsoleOutputText(state: ShellConsoleOutputState): ShellConsoleOutputText {
	if (!state.truncated) return { text: state.head + state.tail, bytes: state.bytes, truncated: false };
	const omitted = Math.max(0, state.bytes - utf8ByteLength(state.head) - utf8ByteLength(state.tail));
	const marker = omitted > 0 ? `\n...[truncated ${omitted} byte(s)]...\n` : "";
	return { text: `${state.head}${marker}${state.tail}`, bytes: state.bytes, truncated: true };
}
