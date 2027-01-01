import { headUpload, patchUploadChunk, UploadError, UploadTimeoutError } from "./uploadClient";
import { sourceChunks, type UploadSource } from "./folderUploadSource";
import { uploadHash } from "./uploadHash";

const waiting = new Set<() => boolean>();
const scopes = new Map<string, number>();
let active = 0;
export type OutsideUpload = <T>(wait: () => Promise<T>) => Promise<T>;

export function scheduleUpload<T>(scope: string, signal: AbortSignal, work: (outside: OutsideUpload) => Promise<T>, queued?: () => void) {
	let held = false;
	function release() {
		if (!held) return;
		held = false;
		active--;
		const count = scopes.get(scope)! - 1;
		if (count) scopes.set(scope, count);
		else scopes.delete(scope);
		for (const start of waiting) if (start()) break;
	}
	function acquire(run: () => void, reject: (err: unknown) => void, onQueued?: () => void) {
		function cancel() { waiting.delete(start); reject(signal.reason); }
		function start() {
			const count = scopes.get(scope) ?? 0;
			if (active >= 4 || count >= 3) return false;
			waiting.delete(start);
			signal.removeEventListener("abort", cancel);
			active++;
			scopes.set(scope, count + 1);
			held = true;
			run();
			return true;
		}
		if (signal.aborted) return cancel();
		if (start()) return;
		waiting.add(start);
		signal.addEventListener("abort", cancel, { once: true });
		onQueued?.();
	}
	const outside: OutsideUpload = async wait => {
		release();
		try { return await wait(); }
		finally { await new Promise<void>((resolve,reject) => acquire(resolve,reject)); }
	};
	return new Promise<T>((resolve, reject) => acquire(async () => {
		try { resolve(await work(outside)); }
		catch (error) { reject(error); }
		finally { release(); }
	}, reject, queued));
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export async function sampleFileFingerprint(file: UploadSource, signal: AbortSignal) {
	signal.throwIfAborted();
	if ("kind" in file) return "folder-zip:v1:" + hex(await file.fingerprint());
	const n = 65536;
	const starts = file.size <= 3 * n ? [0] : [0, Math.floor((file.size - n) / 2), file.size - n];
	const data = new Blob([
		JSON.stringify([file.size, file.lastModified]),
		...starts.map((start) => file.slice(start, starts.length === 1 ? file.size : start + n)),
	]);
	const bytes = new Uint8Array(await data.arrayBuffer());
	signal.throwIfAborted();
	return hex(await uploadHash(bytes));
}

export async function filePrefixDigest(file: UploadSource, length: number, chunkSize: number, signal: AbortSignal) {
	if (
		!Number.isSafeInteger(length) ||
		length < 0 ||
		length > file.size ||
		!Number.isSafeInteger(chunkSize) ||
		chunkSize <= 0
	)
		throw new Error("Invalid prefix bounds.");
	let previous = new Uint8Array(0);
	for await (const chunk of sourceChunks(file, 0, length, chunkSize, signal)) {
		previous = await uploadHash(new Uint8Array(await new Blob([previous, chunk]).arrayBuffer()));
	}
	signal.throwIfAborted();
	return hex(previous);
}

function wait(ms: number, signal: AbortSignal) {
	return new Promise<void>(resolve => {
		function finish() {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		}
		const timer = setTimeout(finish, ms);
		signal.addEventListener("abort", finish, { once: true });
	});
}

function transient(error: unknown) {
	return error instanceof TypeError || error instanceof UploadTimeoutError ||
		(error instanceof UploadError && error.status >= 500 && error.status !== 507);
}

type Transfer = {
	file: UploadSource;
	offset: number;
	chunkSize: number;
	signal: AbortSignal;
	progress?(offset: number): void;
	outside?: OutsideUpload;
	onRetry?(attempt: number): void;
};

export function transferProjectChunks(options: Transfer & {
	id: string;
	outside: OutsideUpload;
	onPatch?(): void;
	onMismatch?(): void;
}) {
	const { file, id, signal, chunkSize } = options;
	return transferChunks({
		...options,
		patch(start, chunk, progress) {
			options.onPatch?.();
			return patchUploadChunk(id,start,chunk,signal,progress);
		},
		async recover(error,start) {
			if (start === 0 && error instanceof UploadError && error.status === 409 && error.details.offset === start) return start;
			const head = await headUpload(id,signal,{digest:true});
			if ((head.kind ?? "file") !== ("rootName" in file ? file.kind : "file") ||
				head.length !== file.size || head.state !== "uploading") throw new Error("Server upload does not match this file.");
			if (head.offset && (!head.digest || head.digest !== await filePrefixDigest(file,head.offset,chunkSize,signal))) {
				options.onMismatch?.();
				throw new Error("Uploaded prefix differs from this file. Cancel and start a new upload.");
			}
			return head.offset;
		},
	});
}

export async function transferChunks(options: Transfer & {
	patch(start: number, chunk: Blob, progress: (loaded:number) => void): Promise<number>;
	recover?(error: unknown, start: number): Promise<number>;
}) {
	const { file, chunkSize: maxChunkSize, signal, outside } = options;
	const validate = (n: number) => {
		if (!Number.isSafeInteger(n) || n < 0 || n > file.size) throw new Error("Invalid upload offset.");
		return n;
	};
	if (!Number.isSafeInteger(maxChunkSize) || maxChunkSize <= 0) throw new Error("Invalid upload chunk size.");
	const unit = 256 * 1024;
	const minimum = Math.min(maxChunkSize, 2 * unit);
	let sendChunkSize = maxChunkSize;
	let offset = validate(options.offset);
	let retries = 0, mismatches = 0;

	async function recover(error: unknown) {
		if (!options.recover || signal.aborted) throw error;
		if (!outside) return options.recover(error,offset);
		const conflict = error instanceof UploadError && error.status === 409 &&
			["offset_mismatch","input_upload_offset_mismatch"].includes(error.details.code ?? "");
		if (conflict && mismatches++ >= 3) throw error;
		let immediate = conflict;
		for (;;) {
			if (!immediate) {
				if (signal.aborted || !transient(error) || retries >= 3) throw error;
				retries++;
				options.onRetry?.(retries);
				await outside(() => wait(250 * 2 ** (retries - 1),signal));
			}
			signal.throwIfAborted();
			try { return await options.recover(error,offset); }
			catch (failure) { error = failure; immediate = false; }
		}
	}

	replay: while (offset < file.size) {
		for await (const chunk of sourceChunks(file, offset, file.size, maxChunkSize, signal)) {
			const base = offset, end = base + chunk.size;
			while (offset < end) {
				signal.throwIfAborted();
				const start = offset;
				const piece = start === base && chunk.size <= sendChunkSize ? chunk : chunk.slice(start-base,start-base+sendChunkSize);
				const began = performance.now();
				try {
					const next = await options.patch(start,piece,loaded => {
						if (!signal.aborted) options.progress?.(start + Math.min(loaded,piece.size));
					});
					if (next !== start + piece.size) throw new Error("Unexpected chunk offset.");
					offset = next;
					retries = mismatches = 0;
					if (piece.size === sendChunkSize) {
						const elapsed = Math.max(1,performance.now()-began);
						const target = Math.round(piece.size * 6000 / elapsed / unit) * unit;
						sendChunkSize = Math.min(maxChunkSize,sendChunkSize * 2,Math.max(minimum,target));
					}
				} catch (error) {
					if (transient(error)) sendChunkSize = minimum;
					offset = validate(await recover(error));
					signal.throwIfAborted();
					if (offset < base || offset > end || ("slice" in file && offset !== start && offset < end)) {
						options.progress?.(offset);
						continue replay;
					}
				}
				signal.throwIfAborted();
				options.progress?.(offset);
			}
		}
	}
	signal.throwIfAborted();
}
