export class UploadTimeoutError extends Error {
	constructor() { super("Upload request timed out."); }
}

export async function uploadFetch(url: string, options: RequestInit, ms = 30_000) {
	const timeout = AbortSignal.timeout(ms);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	try { return await fetch(url, { ...options, signal }); }
	catch (error) {
		if (timeout.aborted && signal.reason === timeout.reason) throw new UploadTimeoutError();
		throw error;
	}
}

export function sendPatch(url: string, headers: Record<string,string>, chunk: Blob, signal: AbortSignal,
	progress: (loaded: number) => void) {
	if (typeof window === "undefined" || typeof XMLHttpRequest === "undefined" ||
		!/\[native code\]/.test(Function.prototype.toString.call(globalThis.fetch))) {
		return uploadFetch(url, { method:"PATCH", headers, body:chunk, signal }, 60_000);
	}
	return new Promise<Response>((resolve,reject) => {
		signal.throwIfAborted();
		const xhr = new XMLHttpRequest();
		let timer: ReturnType<typeof setTimeout>;
		let sent = 0;
		function cleanup() {
			clearTimeout(timer);
			signal.removeEventListener("abort", cancel);
			xhr.upload.onprogress = xhr.onload = xhr.onerror = xhr.onabort = null;
		}
		function stop(reason: unknown) {
			cleanup();
			xhr.abort();
			reject(reason);
		}
		function cancel() { stop(signal.reason); }
		function reset() {
			clearTimeout(timer);
			timer = setTimeout(() => stop(new UploadTimeoutError()),60_000);
		}
		xhr.open("PATCH",url);
		for (const [name,value] of Object.entries(headers)) xhr.setRequestHeader(name,value);
		xhr.upload.onprogress = event => {
			const loaded = Math.min(event.loaded,chunk.size);
			if (loaded <= sent) return;
			sent = loaded;
			reset();
			progress(loaded);
		};
		xhr.onerror = xhr.onabort = () => {
			cleanup();
			reject(new TypeError("Failed to fetch"));
		};
		xhr.onload = () => {
			cleanup();
			try { resolve(new Response(xhr.responseText || null, {status:xhr.status})); }
			catch (error) { reject(error); }
		};
		signal.addEventListener("abort",cancel,{once:true});
		reset();
		try { xhr.send(chunk); }
		catch (error) { cleanup(); reject(error); }
	});
}
