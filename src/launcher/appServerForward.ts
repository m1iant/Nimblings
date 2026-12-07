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
 * Ordinary responses are buffered into one write; SSE retains streaming behavior.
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

async function forward(
	target: string,
	keepHost: boolean,
	request: IncomingMessage,
	response: ServerResponse,
	onUpstream?: (event: AppServerForwardEvent) => void,
) {
	const upstreamAbort = new AbortController();
	// A browser that leaves (a closed live stream, a navigation) stops the upstream read too.
	response.on("close", () => upstreamAbort.abort());
	try {
		const headers = new Headers();
		for (const [name, value] of Object.entries(request.headers)) {
			if (HOP_BY_HOP.has(name) || value === undefined) continue;
			for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
		}
		if (keepHost && request.headers.host) headers.set("host", request.headers.host);
		const method = request.method ?? "GET";
		const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request);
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
		// Relay live streams piece by piece; send ordinary bodies once with an explicit length.
		if (!upstream.headers.get("content-type")?.startsWith("text/event-stream")) {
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
			if (!response.write(value)) await new Promise<void>(resolve => {
				const done = () => {
					response.off("drain", done);
					response.off("close", done);
					resolve();
				};
				response.once("drain", done);
				response.once("close", done);
			});
			if (response.destroyed) return;
		}
		onUpstream?.("end");
		response.end();
	} catch (error) {
		onUpstream?.("error");
		if (upstreamAbort.signal.aborted && response.destroyed) return;
		if (!response.headersSent) {
			response.statusCode = 502;
			response.end();
		} else response.destroy(error instanceof Error ? error : undefined);
	}
}

function readBody(request: IncomingMessage): Promise<ArrayBuffer> {
	return new Promise((resolve, reject) => {
		const parts: Buffer[] = [];
		request.on("data", (chunk: Buffer) => parts.push(chunk));
		request.on("end", () => {
			const bytes = Buffer.concat(parts);
			resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
		});
		request.on("error", reject);
	});
}
