import type net from "node:net";

const READER_HIGH_WATER_MARK = 256 * 1024;
const READER_LOW_WATER_MARK = 64 * 1024;

export function createAbortError(message = "Proxy connection aborted."): Error {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

export function raceWithDeadlineAndSignal<T>(
	promise: Promise<T>,
	deadline: number,
	signal: AbortSignal,
	timeoutMessage: string,
): Promise<T> {
	if (signal.aborted) {
		return Promise.reject(createAbortError());
	}
	const remaining = deadline - Date.now();
	if (remaining <= 0) {
		return Promise.reject(new Error(timeoutMessage));
	}
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => finish(() => reject(createAbortError()));
		const timer = setTimeout(() => {
			finish(() => reject(new Error(timeoutMessage)));
		}, remaining);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => finish(() => resolve(value)),
			(error) => finish(() => reject(error)),
		);
	});
}

export class SocketByteReader {
	private chunks: Buffer[] = [];
	private totalBytes = 0;
	private ended = false;
	private pausedForBackpressure = false;
	private failure: Error | undefined;
	private waiter: (() => void) | undefined;
	private readonly onData: (chunk: Buffer) => void;
	private readonly onEnd: () => void;
	private readonly onError: (error: Error) => void;

	constructor(private readonly socket: net.Socket) {
		this.onData = (chunk: Buffer) => {
			this.chunks.push(chunk);
			this.totalBytes += chunk.length;
			if (this.totalBytes >= READER_HIGH_WATER_MARK && !this.pausedForBackpressure) {
				this.pausedForBackpressure = true;
				this.socket.pause();
			}
			this.wake();
		};
		this.onEnd = () => {
			this.ended = true;
			this.wake();
		};
		this.onError = (error: Error) => {
			this.failure = error;
			this.wake();
		};
		socket.on("data", this.onData);
		socket.on("end", this.onEnd);
		socket.on("close", this.onEnd);
		socket.on("error", this.onError);
	}

	private maybeResume(): void {
		if (
			this.pausedForBackpressure &&
			this.totalBytes < READER_LOW_WATER_MARK &&
			!this.ended &&
			!this.socket.destroyed
		) {
			this.pausedForBackpressure = false;
			this.socket.resume();
		}
	}

	private wake() {
		const cb = this.waiter;
		this.waiter = undefined;
		cb?.();
	}

	private waitForMore(deadline: number | undefined, signal: AbortSignal): Promise<void> {
		if (signal.aborted) return Promise.reject(createAbortError());
		if (this.failure) return Promise.reject(this.failure);
		if (this.ended) return Promise.reject(new Error("Connection closed unexpectedly."));
		const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
		if (remaining !== undefined && remaining <= 0) {
			return Promise.reject(new Error("Proxy handshake timed out."));
		}
		return new Promise((resolve, reject) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const cleanup = () => {
				if (timer !== undefined) clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				if (settled) return;
				settled = true;
				this.waiter = undefined;
				cleanup();
				reject(createAbortError());
			};
			if (remaining !== undefined) {
				timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					this.waiter = undefined;
					cleanup();
					reject(new Error("Proxy handshake timed out."));
				}, remaining);
			}
			signal.addEventListener("abort", onAbort, { once: true });
			this.waiter = () => {
				if (settled) return;
				settled = true;
				cleanup();
				if (this.failure) reject(this.failure);
				else resolve();
			};
		});
	}

	async readExact(
		count: number,
		deadline: number | undefined,
		signal: AbortSignal,
	): Promise<Buffer> {
		while (this.totalBytes < count) {
			await this.waitForMore(deadline, signal);
			if (this.totalBytes < count && this.ended) {
				throw new Error("Connection closed during proxy handshake.");
			}
		}
		const first = this.chunks[0];
		const merged =
			this.chunks.length === 1 && first
				? first
				: Buffer.concat(this.chunks, this.totalBytes);
		const out = merged.subarray(0, count);
		const rest = merged.subarray(count);
		this.chunks = rest.length > 0 ? [rest] : [];
		this.totalBytes = rest.length;
		this.maybeResume();
		return out;
	}

	async readUpTo(
		maxBytes: number,
		deadline: number | undefined,
		signal: AbortSignal,
	): Promise<Buffer> {
		while (this.totalBytes === 0) {
			await this.waitForMore(deadline, signal);
			if (this.totalBytes === 0 && this.ended) {
				throw new Error("Connection closed unexpectedly during body read.");
			}
		}
		const first = this.chunks[0];
		if (!first) return Buffer.alloc(0);
		if (first.length <= maxBytes) {
			this.chunks.shift();
			this.totalBytes -= first.length;
			this.maybeResume();
			return first;
		}
		const out = first.subarray(0, maxBytes);
		this.chunks[0] = first.subarray(maxBytes);
		this.totalBytes -= maxBytes;
		this.maybeResume();
		return out;
	}

	async readUntilDelimiter(
		delimiter: Buffer,
		maxBytes: number,
		deadline: number | undefined,
		signal: AbortSignal,
	): Promise<{ head: Buffer; leftover: Buffer }> {
		for (;;) {
			if (this.totalBytes > 0) {
				const first = this.chunks[0];
				const merged =
					this.chunks.length === 1 && first
						? first
						: Buffer.concat(this.chunks, this.totalBytes);
				this.chunks = [merged];
				const idx = merged.indexOf(delimiter);
				if (idx !== -1) {
					const endOfHead = idx + delimiter.length;
					if (endOfHead > maxBytes) {
						throw new Error("Proxy HTTP headers exceed size limit.");
					}
					const head = merged.subarray(0, idx);
					const leftover = merged.subarray(endOfHead);
					this.chunks = [];
					this.totalBytes = 0;
					return { head, leftover };
				}
				if (this.totalBytes > maxBytes) {
					throw new Error("Proxy HTTP headers exceed size limit.");
				}
			}
			await this.waitForMore(deadline, signal);
			if (this.ended && this.totalBytes === 0) {
				throw new Error("Connection closed before HTTP headers completed.");
			}
		}
	}

	async readLine(
		maxBytes: number,
		deadline: number | undefined,
		signal: AbortSignal,
	): Promise<string> {
		const { head, leftover } = await this.readUntilDelimiter(
			Buffer.from("\r\n", "latin1"),
			maxBytes,
			deadline,
			signal,
		);
		if (leftover.length > 0) {
			this.chunks = [leftover];
			this.totalBytes = leftover.length;
		}
		return head.toString("latin1");
	}

	prepend(data: Buffer): void {
		if (data.length === 0) return;
		this.chunks.unshift(data);
		this.totalBytes += data.length;
	}

	isEnded(): boolean {
		return this.ended || this.failure !== undefined;
	}

	detach(): Buffer {
		this.socket.pause();
		this.socket.off("data", this.onData);
		this.socket.off("end", this.onEnd);
		this.socket.off("close", this.onEnd);
		this.socket.off("error", this.onError);
		const first = this.chunks[0];
		const leftover =
			this.totalBytes === 0
				? Buffer.alloc(0)
				: this.chunks.length === 1 && first
					? first
					: Buffer.concat(this.chunks, this.totalBytes);
		this.chunks = [];
		this.totalBytes = 0;
		return leftover;
	}
}
