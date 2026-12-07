import type { ModelCancellationToken } from "../adapter";
import { type ModelProviderFetch } from "../../../codexAccount";

export class ProviderRequestTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`Provider request timed out after ${timeoutMs} ms.`);
		this.name = "ProviderRequestTimeoutError";
	}
}

export class ProviderStreamProtocolError extends Error {}

/** One cancellation owner from fetch through the last response-body read. */
export class ProviderRequestLifetime {
	private readonly controller = new AbortController();
	private readonly unsubscribe: () => void;
	private response: Response | undefined;
	private disposed = false;
	readonly signal = this.controller.signal;

	constructor(cancellation: ModelCancellationToken | undefined, private readonly timeoutMs: number) {
		// A legacy void-returning token cannot remove its callback. Release the
		// captured controller anyway, so that callback becomes inert on disposal.
		let target: AbortController | undefined = this.controller;
		const remove = cancellation?.onAbort((reason) => target?.abort(reason));
		this.unsubscribe = () => { target = undefined; if (typeof remove === "function") remove(); };
		if (cancellation?.aborted) this.controller.abort(cancellation.reason ?? "cancelled");
	}

	async fetch(fetch: ModelProviderFetch, url: string, init: RequestInit): Promise<Response> {
		return this.wait(() => fetch(url, { ...init, signal: this.signal }).then((response) => {
			if (this.disposed || this.signal.aborted) cancelBody(response.body);
			else this.response = response;
			return response;
		}));
	}

	/** The configured timeout measures waiting for headers or the next body bytes. */
	async wait<T>(operation: () => Promise<T>): Promise<T> {
		if (this.signal.aborted) throw this.signal.reason;
		let rejectAbort: (reason: unknown) => void = () => {};
		const aborted = new Promise<never>((ignoredResolve, reject) => { rejectAbort = reject; });
		const abort = () => rejectAbort(this.signal.reason);
		this.signal.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(() => this.controller.abort(new ProviderRequestTimeoutError(this.timeoutMs)), this.timeoutMs);
		try {
			return await Promise.race([Promise.resolve().then(() => {
				if (this.signal.aborted) throw this.signal.reason;
				return operation();
			}), aborted]);
		} finally {
			clearTimeout(timer);
			this.signal.removeEventListener("abort", abort);
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribe();
		if (!this.response?.body?.locked) cancelBody(this.response?.body);
		this.response = undefined;
	}
}

/** Cancel without awaiting an uncooperative underlying stream's cleanup promise. */
function cancelBody(body: ReadableStream<Uint8Array> | null | undefined): void {
	try { void body?.cancel().catch(() => {}); } catch { /* Already released/closed. */ }
}

export async function* readResponseBytes(body: ReadableStream<Uint8Array> | null, lifetime: ProviderRequestLifetime): AsyncIterable<Uint8Array> {
	if (!body) return;
	const reader = body.getReader();
	try {
		while (true) {
			const { done, value } = await lifetime.wait(() => reader.read());
			if (done) return;
			yield value;
		}
	} finally {
		try { void reader.cancel().catch(() => {}); } catch { /* Already released/closed. */ }
		reader.releaseLock();
	}
}

export async function readProviderResponseText(response: Response, lifetime: ProviderRequestLifetime): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for await (const bytes of readResponseBytes(response.body, lifetime)) text += decoder.decode(bytes, { stream: true });
	return text + decoder.decode();
}
