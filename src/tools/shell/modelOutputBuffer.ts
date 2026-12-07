import type { ShellOutputSnapshot } from "./types";

type Part = { start: number; bytes: Buffer };
type Tail = { parts: Array<Part | undefined>; start: number; bytes: number };
type Stream = { limit: number; parts: Part[]; bytes: number; tail?: Tail };

/** Retain each stream's head/tail before merging in arrival order and applying the combined cap. */
export class ShellModelOutputBuffer {
	private readonly streams: Record<"stdout" | "stderr", Stream>;
	private totalBytes = 0;

	constructor(private readonly maxBytes: number, limits: { max_stdout_bytes: number; max_stderr_bytes: number }) {
		this.streams = {
			stdout: { limit: Math.min(maxBytes, limits.max_stdout_bytes), parts: [], bytes: 0 },
			stderr: { limit: Math.min(maxBytes, limits.max_stderr_bytes), parts: [], bytes: 0 },
		};
	}

	push(stream: "stdout" | "stderr", text: string): void {
		const bytes = Buffer.from(text, "utf8");
		if (!bytes.length) return;
		const part = { start: this.totalBytes, bytes };
		this.totalBytes += bytes.length;
		const state = this.streams[stream];
		state.bytes += bytes.length;
		if (!state.tail) {
			state.parts.push(part);
			if (state.bytes <= state.limit) return;
			const head = Math.ceil(state.limit / 2), tail = Math.floor(state.limit / 2);
			const last = window(state.parts, state.bytes - tail, state.bytes);
			state.parts = window(state.parts, 0, head);
			state.tail = { parts: last, start: 0, bytes: last.reduce((n, p) => n + p.bytes.length, 0) };
			return;
		}
		state.tail.parts.push(part);
		state.tail.bytes += bytes.length;
		trimTail(state.tail, Math.floor(state.limit / 2));
	}

	snapshot(): ShellOutputSnapshot {
		const ordered = Object.values(this.streams).flatMap(state => [
			...state.parts, ...(state.tail?.parts.slice(state.tail.start) as Part[] | undefined ?? []),
		]).sort((a, b) => a.start - b.start);
		const parts = retain(ordered, this.maxBytes);
		const kept = parts.reduce((sum, part) => sum + part.bytes.length, 0);
		const text: string[] = [];
		let end = 0;
		for (const part of parts) {
			if (part.start > end) text.push(`\n...[truncated ${part.start - end} byte(s)]...\n`);
			text.push(part.bytes.toString("utf8"));
			end = part.start + part.bytes.length;
		}
		if (end < this.totalBytes) text.push(`\n...[truncated ${this.totalBytes - end} byte(s)]...\n`);
		return { text: text.join(""), bytes: this.totalBytes, truncated: kept < this.totalBytes };
	}

	/** Retains the real stream positions, including omitted bytes and arrival order. */
	checkpoint() {
		const encode = (parts: Part[]) => parts.map(p => ({ start: p.start, bytes: p.bytes.toString("base64") }));
		const stream = (s: Stream) => ({ limit: s.limit, bytes: s.bytes, parts: encode(s.parts),
			...(s.tail ? { tail: { parts: encode(s.tail.parts.slice(s.tail.start).filter((p): p is Part => Boolean(p))), start: 0, bytes: s.tail.bytes } } : {}) });
		return { maxBytes: this.maxBytes, totalBytes: this.totalBytes, stdout: stream(this.streams.stdout), stderr: stream(this.streams.stderr) };
	}

	static fromCheckpoint(state: ReturnType<ShellModelOutputBuffer["checkpoint"]>): ShellModelOutputBuffer {
		const result = new ShellModelOutputBuffer(state.maxBytes, { max_stdout_bytes: state.stdout.limit, max_stderr_bytes: state.stderr.limit });
		const decode = (s: typeof state.stdout): Stream => ({ limit: s.limit, bytes: s.bytes, parts: s.parts.map(p => ({ start: p.start, bytes: Buffer.from(p.bytes, "base64") })),
			...(s.tail ? { tail: { ...s.tail, parts: s.tail.parts.map(p => ({ start: p.start, bytes: Buffer.from(p.bytes, "base64") })) } } : {}) });
		result.streams.stdout = decode(state.stdout); result.streams.stderr = decode(state.stderr); result.totalBytes = state.totalBytes;
		return result;
	}
}

/** Advancing the tail visits only newly discarded parts; clear references before compacting the deque. */
function trimTail(tail: Tail, limit: number): void {
	while (tail.bytes > limit) {
		const first = tail.parts[tail.start]!;
		const discard = tail.bytes - limit;
		if (first.bytes.length <= discard) {
			tail.bytes -= first.bytes.length;
			tail.parts[tail.start++] = undefined;
		} else {
			const kept = window([first], discard, first.bytes.length)[0];
			tail.bytes -= first.bytes.length - (kept?.bytes.length ?? 0);
			if (kept) tail.parts[tail.start] = kept;
			else tail.parts[tail.start++] = undefined;
		}
	}
	if (tail.start > 1024 && tail.start * 2 > tail.parts.length) {
		tail.parts = tail.parts.slice(tail.start);
		tail.start = 0;
	}
}

/** Windows refer to retained bytes; any already omitted middle stays omitted as the tail advances. */
function retain(parts: Part[], limit: number): Part[] {
	const size = parts.reduce((sum, part) => sum + part.bytes.length, 0);
	if (size <= limit) return parts;
	const head = Math.ceil(limit / 2), tail = Math.floor(limit / 2);
	return [...window(parts, 0, head), ...window(parts, size - tail, size)];
}

function window(parts: Part[], start: number, end: number): Part[] {
	const kept: Part[] = [];
	let offset = 0;
	for (const part of parts) {
		let from = Math.max(0, start - offset), to = Math.min(part.bytes.length, end - offset);
		offset += part.bytes.length;
		// A router chunk is decoded UTF-8. Never turn a clipped multibyte teammate into U+FFFD.
		while (from < to && (part.bytes[from] & 0xc0) === 0x80) from++;
		while (to > from && to < part.bytes.length && (part.bytes[to] & 0xc0) === 0x80) to--;
		if (from < to) kept.push({ start: part.start + from, bytes: Buffer.from(part.bytes.subarray(from, to)) });
		if (offset >= end) break;
	}
	return kept;
}
