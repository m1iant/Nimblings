import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type ReadSnapshot = () => unknown;

/** Read only at the timeout boundary, before a case's cleanup changes the facts. */
function appendTimeoutSnapshot(error: Error, label: string, readSnapshot: ReadSnapshot): void {
	try {
		const json = JSON.stringify(readSnapshot());
		if (Buffer.byteLength(json, "utf8") <= 16_384) {
			error.message += `\nWait snapshot (${label}): ${json}`;
		} else {
			const directory = mkdtempSync(join(tmpdir(), "nimblings-wait-timeout-"));
			const path = join(directory, "snapshot.json");
			writeFileSync(path, json);
			error.message += `\nWait snapshot (${label}): ${path}`;
		}
	} catch (failure) {
		// A closed DB or failed evidence write must not hide the original timeout.
		error.message += `\nWait snapshot (${label}) unavailable: ${String(failure)}`;
	}
}

/** The caller supplies its existing deadline, already scaled once at its owner. */
export async function waitWithTimeoutSnapshot<T>(
	work: Promise<T>, label: string, timeoutMs: number, readSnapshot: ReadSnapshot,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([work, new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				const error = new Error(`Timed out waiting for ${label}`);
				appendTimeoutSnapshot(error, label, readSnapshot);
				reject(error);
			}, timeoutMs);
		})]);
	} finally { if (timer !== undefined) clearTimeout(timer); }
}

/** Observe Vitest's existing deadline; no second timer or changed wait duration. */
export async function observeTestTimeoutSnapshot<T>(
	work: Promise<T>, label: string, readSnapshot: ReadSnapshot, signal?: AbortSignal,
): Promise<T> {
	if (!signal) return work;
	let onAbort!: () => void;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => {
			const error = signal.reason;
			// A cancelled run also aborts the context; it is not a timeout sample.
			if (error instanceof Error && /^Test timed out in \d+ms\./.test(error.message))
				appendTimeoutSnapshot(error, label, readSnapshot);
			reject(error);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
	});
	try { return await Promise.race([work, aborted]); }
	finally { signal.removeEventListener("abort", onAbort); }
}
