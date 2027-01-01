import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

/** Headers that describe one hop of a connection, not the message; never forwarded. */
const HOP_BY_HOP = new Set([
	"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
	"transfer-encoding", "upgrade", "host",
]);

export type AppServerForwardEvent = "end" | "error";

/**
 * Forwards the AppServer routes of the Vite dev server with fetch, streaming each response body.
 *
 * Uses fetch to avoid stalled response forwarding through the dev server's node:http proxy.
 * Ordinary responses are buffered into one write; files and SSE retain streaming behavior.
 */
export function appServerForwardPlugin(input: {
	target: string;
	prefixes: readonly string[];
	/**
	 * Prefixes whose requests keep the browser's Host header: settings changes compare Origin
	 * with Host (http-proxy's changeOrigin: false).
	 */
	keepHost?: readonly string[];
	/** Test hook: how each upstream response body finished. */
	onUpstream?: (event: AppServerForwardEvent) => void;
}): Plugin {
	const target = input.target.replace(/\/$/, "");
	const keepHost = input.keepHost ?? [];
	const prefixOf = (url: string) => input.prefixes.find(prefix =>
		url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`));
	// Only Bun stalls http-proxy bodies, and Node's fetch drops a caller-set Host header,
	// so a Vite run by Node (the dev:web script) keeps http-proxy.
	const underBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
	return {
		name: "nimblingsServerForward",
		api: { target, prefixes: [...input.prefixes], keepHost: [...keepHost] },
		config() {
			if (underBun) return;
			const proxy = Object.fromEntries(input.prefixes.map(prefix => [prefix, { target, changeOrigin: !keepHost.includes(prefix) }]));
			return { server: { proxy } };
		},
		configureServer(server) {
			if (!underBun) return;
			server.middlewares.use((request, response, next) => {
				const prefix = request.url ? prefixOf(request.url) : undefined;
				if (!prefix) return next();
				void forward(target, keepHost.includes(prefix), request, response, input.onUpstream);
			});
		},
	};
}

export async function forward(
	target: string,
	keepHost: boolean,
	request: IncomingMessage,
	response: ServerResponse,
	onUpstream?: (event: AppServerForwardEvent) => void,
) {
	const upstreamAbort = new AbortController();
	// A browser that leaves (a closed live stream, a navigation) stops the upstream read too.
	response.on("close", () => upstreamAbort.abort());
	request.on("aborted", () => upstreamAbort.abort());
	try {
		const headers = new Headers();
		for (const [name, value] of Object.entries(request.headers)) {
			if (HOP_BY_HOP.has(name) || value === undefined) continue;
			for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
		}
		if (keepHost && request.headers.host) headers.set("host", request.headers.host);
		const method = request.method ?? "GET";
		const [raw = "/"] = (request.url ?? "/").split("?", 1);
		let path = raw;
		try {
			path = "/" + new URL(raw,"http://server.local").pathname.split("/").filter(Boolean).map(decodeURIComponent).join("/");
		} catch { /* Let the upstream router reject malformed escapes. */ }
		const file = path === "/workspace/explorer/archive" ||
			/^\/sessions\/[^/]+\/messages\/[^/]+\/attachments\.zip\/?$/.test(path) ||
			/^\/workspace\/(?:explorer\/)?files\//.test(path) ||
			/^\/sessions\/[^/]+\/artifacts\/[^/]+\/content\/?$/.test(path);
		if (file) headers.set("accept-encoding", "identity");
		let body: Buffer<ArrayBuffer> | undefined;
		if (method !== "GET" && method !== "HEAD") {
			const limit = requestBodyLimit(method, path);
			body = await readBody(request, limit);
			if (!body) {
				response.writeHead(413, { "content-type": "application/json", connection: "close" });
				response.end(
					JSON.stringify({ status: "error", code: "payload_too_large", message: `Request body exceeds ${limit} bytes.` }),
					() => { request.socket?.destroy(); },
				);
				return;
			}
		}
		// A fresh connection per request, as http-proxy made: Bun's fetch otherwise reuses an idle
		// connection, and a closed AppServer listener keeps serving requests on it (it does not
		// drop idle connections on close), so a restarted Session could be answered by the old one.
		const upstream = await fetch(`${target}${request.url}`, {
			method, headers, body, redirect: "manual",
			signal: upstreamAbort.signal, keepalive: false,
		});
		const outgoing: Record<string, string | string[]> = {};
		upstream.headers.forEach((value, name) => {
			// fetch already decoded the body, so its encoding and length no longer apply.
			if (HOP_BY_HOP.has(name) || name === "content-encoding" || name === "content-length" || name === "set-cookie") return;
			outgoing[name] = value;
		});
		const cookies = upstream.headers.getSetCookie();
		if (cookies.length) outgoing["set-cookie"] = cookies;
		const length = upstream.headers.get("content-length");
		const streaming = file || upstream.headers.get("content-type")?.toLowerCase().includes("application/zip");
		if ((streaming || method === "HEAD") && length !== null && !upstream.headers.has("content-encoding")) {
			outgoing["content-length"] = length;
		}
		if (method === "HEAD") {
			await upstream.body?.cancel();
			response.writeHead(upstream.status, outgoing);
			onUpstream?.("end");
			response.end();
			return;
		}
		if (!streaming && !upstream.headers.get("content-type")?.startsWith("text/event-stream")) {
			const bytes = new Uint8Array(await upstream.arrayBuffer());
			if (bytes.byteLength) outgoing["content-length"] = String(bytes.byteLength);
			response.writeHead(upstream.status, outgoing);
			onUpstream?.("end");
			response.end(bytes);
			return;
		}
		response.writeHead(upstream.status, outgoing);
		response.flushHeaders();
		const reader = upstream.body?.getReader();
		while (reader) {
			const { done, value } = await reader.read();
			if (done) break;
			// A browser that leaves while the buffer is full never drains; its close ends the wait.
			if (!response.write(value) && !upstreamAbort.signal.aborted) await new Promise<void>(resolve => {
				const done = () => {
					response.off("drain", done);
					response.off("close", done);
					request.off("aborted", done);
					resolve();
				};
				response.once("drain", done);
				response.once("close", done);
				request.once("aborted", done);
			});
			if (upstreamAbort.signal.aborted || response.destroyed || request.aborted) {
				await reader.cancel();
				return;
			}
		}
		onUpstream?.("end");
		response.end();
	} catch (error) {
		onUpstream?.("error");
		if (upstreamAbort.signal.aborted && (response.destroyed || request.aborted)) return;
		if (!response.headersSent) {
			response.statusCode = 502;
			response.end();
		} else response.destroy(error instanceof Error ? error : undefined);
	}
}

export function requestBodyLimit(method: string, path: string): number {
	const mib = 1024 * 1024;
	if (method === "PATCH" && (path.startsWith("/workspace/explorer/uploads/") || /^\/sessions\/[^/]+\/input-uploads\/[^/]+\/?$/.test(path))) return 5 * mib;
	if (method === "POST" && /^\/sessions\/[^/]+\/input-images$/.test(path)) return 24 * mib;
	return 16 * mib;
}

function readBody(request: IncomingMessage, limit: number): Promise<Buffer<ArrayBuffer> | undefined> {
	if (Number(request.headers["content-length"]) > limit) return Promise.resolve(undefined);
	return new Promise((resolve, reject) => {
		const parts: Buffer[] = [];
		let size = 0;
		function cleanup() {
			request.off("data", receive);
			request.off("end", finish);
			request.off("error", fail);
			request.off("aborted", abort);
			request.off("close", close);
		}
		function fail(error: Error) { cleanup(); reject(error); }
		function abort() { fail(new Error("Request aborted")); }
		function close() { if (!request.complete) abort(); }
		const receive = (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) {
				request.pause();
				cleanup();
				resolve(undefined);
				return;
			}
			parts.push(chunk);
		};
		const finish = () => {
			cleanup();
			resolve(Buffer.concat(parts, size));
		};
		request.on("data", receive);
		request.once("end", finish);
		request.once("aborted", abort);
		request.once("close", close);
		request.once("error", fail);
	});
}
