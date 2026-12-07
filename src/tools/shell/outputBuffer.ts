import type { ShellOutputSnapshot } from "./types";

export class ShellOutputBuffer {
	private readonly maxBytes: number;
	private readonly headBytesLimit: number;
	private readonly tailBytesLimit: number;
	private fullChunks: Buffer[] = [];
	private fullBytes = 0;
	private headChunks: Buffer[] = [];
	private headBytes = 0;
	private tailChunks: Buffer[] = [];
	private tailBytes = 0;
	private totalBytes = 0;
	private truncated = false;

	constructor(maxBytes: number) {
		this.maxBytes = Math.max(0, Math.floor(maxBytes));
		this.headBytesLimit = Math.ceil(this.maxBytes / 2);
		this.tailBytesLimit = this.maxBytes - this.headBytesLimit;
	}

	push(chunk: Buffer | string): void {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
		if (buffer.byteLength === 0) return;

		this.totalBytes += buffer.byteLength;
		if (this.maxBytes === 0) {
			this.truncated = true;
			return;
		}

		if (!this.truncated) {
			if (this.fullBytes + buffer.byteLength <= this.maxBytes) {
				this.fullChunks.push(buffer);
				this.fullBytes += buffer.byteLength;
				return;
			}

			this.transitionToHeadTail(buffer);
			return;
		}

		this.appendTail(buffer);
	}

	/** Explicit test-checkpoint state; never emits the retained bytes to an output sink. */
	checkpoint() {
		return { maxBytes: this.maxBytes, headBytesLimit: this.headBytesLimit, tailBytesLimit: this.tailBytesLimit,
			fullChunks: this.fullChunks.map(b => b.toString("base64")), fullBytes: this.fullBytes,
			headChunks: this.headChunks.map(b => b.toString("base64")), headBytes: this.headBytes,
			tailChunks: this.tailChunks.map(b => b.toString("base64")), tailBytes: this.tailBytes,
			totalBytes: this.totalBytes, truncated: this.truncated };
	}

	static fromCheckpoint(state: ReturnType<ShellOutputBuffer["checkpoint"]>): ShellOutputBuffer {
		const result = new ShellOutputBuffer(state.maxBytes);
		Object.assign(result, state, { fullChunks: state.fullChunks.map(b => Buffer.from(b, "base64")),
			headChunks: state.headChunks.map(b => Buffer.from(b, "base64")), tailChunks: state.tailChunks.map(b => Buffer.from(b, "base64")) });
		return result;
	}

	snapshot(): ShellOutputSnapshot {
		if (!this.truncated) {
			return {
				text: Buffer.concat(this.fullChunks, this.fullBytes).toString("utf8"),
				bytes: this.totalBytes,
				truncated: false,
			};
		}

		const head = Buffer.concat(this.headChunks, this.headBytes).toString(
			"utf8",
		);
		const tail = Buffer.concat(this.tailChunks, this.tailBytes).toString(
			"utf8",
		);
		const omittedBytes = Math.max(
			0,
			this.totalBytes - this.headBytes - this.tailBytes,
		);
		const marker =
			omittedBytes > 0 ? `\n...[truncated ${omittedBytes} byte(s)]...\n` : "";

		return {
			text: `${head}${marker}${tail}`,
			bytes: this.totalBytes,
			truncated: true,
		};
	}

	private transitionToHeadTail(nextChunk: Buffer): void {
		const combined = Buffer.concat(
			[...this.fullChunks, nextChunk],
			this.fullBytes + nextChunk.byteLength,
		);
		this.fullChunks = [];
		this.fullBytes = 0;
		this.truncated = true;

		const head = combined.subarray(0, this.headBytesLimit);
		if (head.byteLength > 0) {
			this.headChunks = [head];
			this.headBytes = head.byteLength;
		}

		if (this.tailBytesLimit > 0) {
			const tail = combined.subarray(
				Math.max(0, combined.byteLength - this.tailBytesLimit),
			);
			this.tailChunks = [tail];
			this.tailBytes = tail.byteLength;
		}
	}

	private appendTail(buffer: Buffer): void {
		if (this.tailBytesLimit === 0) return;

		this.tailChunks.push(buffer);
		this.tailBytes += buffer.byteLength;
		while (this.tailBytes > this.tailBytesLimit && this.tailChunks.length > 0) {
			const first = this.tailChunks[0];
			const excess = this.tailBytes - this.tailBytesLimit;
			if (first.byteLength <= excess) {
				this.tailChunks.shift();
				this.tailBytes -= first.byteLength;
				continue;
			}

			this.tailChunks[0] = first.subarray(excess);
			this.tailBytes -= excess;
			break;
		}
	}
}
