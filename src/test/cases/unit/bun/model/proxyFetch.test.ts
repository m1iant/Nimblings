import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedModelProxyConfig } from "../../../../../config";
import {
	closeModelProxyBridge,
	createModelProxyFetch,
	describeEffectiveModelProxy,
	HttpModelProviderAdapter,
	ModelProxyError,
	type ModelRequest,
} from "../../../../../model";
import {
	providerHttpErrorMessage,
	providerNetworkErrorMessage,
} from "../../../../../model/providers/http/providerErrors";
import type { ModelStreamEvent } from "../../../../../model/response";

async function startHttpTargetServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Failed to bind target HTTP server");
	}
	return {
		server,
		port: address.port,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

type MockHttpProxyRecord = {
	method: string;
	url: string;
	proxyAuthorization?: string;
};

async function startMockHttpProxy(options?: {
	expectedAuth?: { username: string; password: string };
	overrideTarget?: { host: string; port: number };
}): Promise<{
	port: number;
	requests: MockHttpProxyRecord[];
	close: () => Promise<void>;
}> {
	const requests: MockHttpProxyRecord[] = [];
	const expectedHeader = options?.expectedAuth
		? `Basic ${Buffer.from(`${options.expectedAuth.username}:${options.expectedAuth.password}`, "utf8").toString("base64")}`
		: undefined;

	const server = http.createServer((req, res) => {
		const auth = typeof req.headers["proxy-authorization"] === "string"
			? req.headers["proxy-authorization"]
			: undefined;
		requests.push({
			method: req.method ?? "GET",
			url: req.url ?? "",
			proxyAuthorization: auth,
		});
		if (expectedHeader && auth !== expectedHeader) {
			res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test"' });
			res.end("Proxy auth required");
			return;
		}
		const target = new URL(req.url ?? "");
		const forwardHeaders = { ...req.headers };
		delete forwardHeaders["proxy-authorization"];
		delete forwardHeaders["proxy-connection"];
		const upstream = http.request(
			{
				hostname: options?.overrideTarget?.host ?? target.hostname,
				port: options?.overrideTarget?.port ?? (target.port || 80),
				path: `${target.pathname}${target.search}`,
				method: req.method,
				headers: forwardHeaders,
			},
			(upstreamRes) => {
				res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
				upstreamRes.pipe(res);
			},
		);
		upstream.on("error", (err) => {
			res.writeHead(502);
			res.end(String(err));
		});
		req.pipe(upstream);
	});

	server.on("connect", (req, clientSocket, head) => {
		const auth = typeof req.headers["proxy-authorization"] === "string"
			? req.headers["proxy-authorization"]
			: undefined;
		requests.push({
			method: "CONNECT",
			url: req.url ?? "",
			proxyAuthorization: auth,
		});
		if (expectedHeader && auth !== expectedHeader) {
			clientSocket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
			return;
		}
		const [host, portStr] = (req.url ?? "").split(":");
		const connectHost = options?.overrideTarget?.host ?? host;
		const connectPort = options?.overrideTarget?.port ?? Number(portStr);
		const upstream = net.connect(connectPort, connectHost, () => {
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) upstream.write(head);
			clientSocket.pipe(upstream);
			upstream.pipe(clientSocket);
		});
		upstream.on("error", () => clientSocket.destroy());
		clientSocket.on("error", () => upstream.destroy());
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Failed to bind mock HTTP proxy");
	}
	return {
		port: address.port,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

type MockSocks5Record = {
	atyp: number;
	host: string;
	port: number;
	authUsername?: string;
	authPassword?: string;
	authAccepted: boolean;
};

async function startMockSocks5Proxy(options?: {
	expectedAuth?: { username: string; password: string };
	overrideTarget?: { host: string; port: number };
}): Promise<{
	port: number;
	connections: MockSocks5Record[];
	close: () => Promise<void>;
}> {
	const connections: MockSocks5Record[] = [];
	const server = net.createServer((client) => {
		let buffer = Buffer.alloc(0);
		let stage: "greeting" | "auth" | "request" | "tunnel" = "greeting";
		let authUsername: string | undefined;
		let authPassword: string | undefined;
		let upstream: net.Socket | undefined;

		const tryProcess = () => {
			if (stage === "greeting") {
				const nMethods = buffer[1];
				if (buffer.length < 2 || nMethods === undefined) return;
				if (buffer.length < 2 + nMethods) return;
				const methods = Array.from(buffer.subarray(2, 2 + nMethods));
				buffer = buffer.subarray(2 + nMethods);
				if (options?.expectedAuth) {
					if (!methods.includes(0x02)) {
						client.end(Buffer.from([0x05, 0xff]));
						return;
					}
					client.write(Buffer.from([0x05, 0x02]));
					stage = "auth";
				} else {
					client.write(Buffer.from([0x05, 0x00]));
					stage = "request";
				}
			}

			if (stage === "auth") {
				const uLen = buffer[1];
				if (buffer.length < 2 || uLen === undefined) return;
				const pLen = buffer[2 + uLen];
				if (buffer.length < 2 + uLen + 1 || pLen === undefined) return;
				if (buffer.length < 3 + uLen + pLen) return;
				authUsername = buffer.subarray(2, 2 + uLen).toString("utf8");
				authPassword = buffer.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
				buffer = buffer.subarray(3 + uLen + pLen);
				const ok =
					authUsername === options?.expectedAuth?.username &&
					authPassword === options?.expectedAuth?.password;
				if (!ok) {
					connections.push({
						atyp: 0,
						host: "",
						port: 0,
						authUsername,
						authPassword,
						authAccepted: false,
					});
					client.end(Buffer.from([0x01, 0x01]));
					return;
				}
				client.write(Buffer.from([0x01, 0x00]));
				stage = "request";
			}

			if (stage === "request") {
				const atyp = buffer[3];
				if (buffer.length < 4 || atyp === undefined) return;
				let host = "";
				let offset = 4;
				if (atyp === 0x01) {
					if (buffer.length < 4 + 4 + 2) return;
					host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
					offset = 8;
				} else if (atyp === 0x03) {
					const len = buffer[4];
					if (buffer.length < 5 || len === undefined) return;
					if (buffer.length < 5 + len + 2) return;
					host = buffer.subarray(5, 5 + len).toString("utf8");
					offset = 5 + len;
				} else if (atyp === 0x04) {
					if (buffer.length < 4 + 16 + 2) return;
					host = "::1";
					offset = 20;
				} else {
					client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
					return;
				}
				const port = buffer.readUInt16BE(offset);
				const leftover = buffer.subarray(offset + 2);
				buffer = Buffer.alloc(0);
				stage = "tunnel";

				connections.push({
					atyp,
					host,
					port,
					authUsername,
					authPassword,
					authAccepted: true,
				});

				const dialHost = options?.overrideTarget?.host ?? host;
				const dialPort = options?.overrideTarget?.port ?? port;
				const connectedUpstream = net.connect(dialPort, dialHost, () => {
					client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
					if (leftover.length > 0) connectedUpstream.write(leftover);
					client.pipe(connectedUpstream);
					connectedUpstream.pipe(client);
				});
				upstream = connectedUpstream;
				connectedUpstream.on("error", () => {
					client.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
				});
			}
		};

		client.on("data", (chunk) => {
			if (stage === "tunnel") return;
			buffer = Buffer.concat([buffer, chunk]);
			tryProcess();
		});
		client.on("error", () => upstream?.destroy());
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Failed to bind mock SOCKS5 proxy");
	}
	return {
		port: address.port,
		connections,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function makeProxyConfig(
	protocol: ResolvedModelProxyConfig["protocol"],
	port: number,
	auth?: { username?: string; password?: string },
): ResolvedModelProxyConfig {
	return {
		id: `test-${protocol}`,
		label: `Test ${protocol}`,
		protocol,
		url: `${protocol}://127.0.0.1:${port}`,
		host: "127.0.0.1",
		port,
		...(auth?.username !== undefined ? { username: auth.username } : {}),
		...(auth?.password !== undefined ? { password: auth.password } : {}),
	};
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
	await closeModelProxyBridge();
});

describe("createModelProxyFetch transport", () => {
	it("routes requests through HTTP proxy with Basic Proxy-Authorization and streams SSE intact", async () => {
		const target = await startHttpTargetServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("data: chunk-1\n\n");
			setTimeout(() => {
				res.end("data: chunk-2\n\n");
			}, 20);
		});
		cleanups.push(target.close);

		const httpProxy = await startMockHttpProxy({
			expectedAuth: { username: "proxy-user", password: "proxy-secret-password" },
			overrideTarget: { host: "127.0.0.1", port: target.port },
		});
		cleanups.push(httpProxy.close);

		const fetchImpl = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("http", httpProxy.port, {
				username: "proxy-user",
				password: "proxy-secret-password",
			}),
		});

		const res = await fetchImpl("http://model-api.test.invalid/v1/stream");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("data: chunk-1\n\ndata: chunk-2\n\n");
		expect(httpProxy.requests.length).toBe(1);
		expect(httpProxy.requests[0]?.url).toContain("model-api.test.invalid");
		expect(httpProxy.requests[0]?.url).toContain("/v1/stream");
		expect(httpProxy.requests[0]?.proxyAuthorization).toBe(
			`Basic ${Buffer.from("proxy-user:proxy-secret-password").toString("base64")}`,
		);
	});

	it("routes requests through SOCKS5H (remote DNS ATYP=0x03) with RFC 1929 auth and supports streaming", async () => {
		const target = await startHttpTargetServer((req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, path: req.url, via: "socks5h" }));
		});
		cleanups.push(target.close);

		const socksProxy = await startMockSocks5Proxy({
			expectedAuth: { username: "alice", password: "socks5-password" },
			overrideTarget: { host: "127.0.0.1", port: target.port },
		});
		cleanups.push(socksProxy.close);

		const fetchImpl = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", socksProxy.port, {
				username: "alice",
				password: "socks5-password",
			}),
		});

		const res = await fetchImpl("http://remote-model-host.invalid:8443/v1/models");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, path: "/v1/models", via: "socks5h" });
		expect(socksProxy.connections.length).toBe(1);
		expect(socksProxy.connections[0]).toMatchObject({
			atyp: 0x03,
			host: "remote-model-host.invalid",
			port: 8443,
			authUsername: "alice",
			authPassword: "socks5-password",
			authAccepted: true,
		});
	});

	it("resolves hostnames locally (ATYP=0x01/0x04) when using socks5:// (non-h)", async () => {
		const target = await startHttpTargetServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("local-dns-ok");
		});
		cleanups.push(target.close);

		const socksProxy = await startMockSocks5Proxy();
		cleanups.push(socksProxy.close);

		const lookedUp: string[] = [];
		const fetchImpl = createModelProxyFetch(
			{
				mode: "proxy",
				proxy: makeProxyConfig("socks5", socksProxy.port),
			},
			{
				lookupHost: async (hostname) => {
					lookedUp.push(hostname);
					return { address: "127.0.0.1" };
				},
			},
		);

		const res = await fetchImpl(`http://local-dns-target.invalid:${target.port}/ping`);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("local-dns-ok");
		expect(lookedUp).toEqual(["local-dns-target.invalid"]);
		expect(socksProxy.connections.length).toBe(1);
		expect(socksProxy.connections[0]).toMatchObject({
			atyp: 0x01,
			host: "127.0.0.1",
			port: target.port,
		});
	});

	it("surfaces 407 Proxy Authentication Required when SOCKS5 rejects credentials", async () => {
		const socksProxy = await startMockSocks5Proxy({
			expectedAuth: { username: "alice", password: "correct-password" },
		});
		cleanups.push(socksProxy.close);

		const fetchImpl = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", socksProxy.port, {
				username: "alice",
				password: "wrong-password",
			}),
		});

		const res = await fetchImpl("http://example.invalid/v1/models");
		expect(res.status).toBe(407);
		expect(socksProxy.connections[0]?.authAccepted).toBe(false);
	});

	it("bypasses process HTTP_PROXY when effectiveProxy mode is direct", async () => {
		const target = await startHttpTargetServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("direct-hit");
		});
		cleanups.push(target.close);

		const trapProxy = await startMockHttpProxy();
		cleanups.push(trapProxy.close);

		const prevHttpProxy = process.env.HTTP_PROXY;
		const prevNoProxy = process.env.NO_PROXY;
		process.env.HTTP_PROXY = `http://127.0.0.1:${trapProxy.port}`;
		delete process.env.NO_PROXY;
		try {
			const directFetch = createModelProxyFetch({ mode: "direct" });
			const res = await directFetch(`http://127.0.0.1:${target.port}/direct-check`);
			expect(res.status).toBe(200);
			expect(await res.text()).toBe("direct-hit");
			expect(trapProxy.requests.length).toBe(0);
		} finally {
			if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
			else process.env.HTTP_PROXY = prevHttpProxy;
			if (prevNoProxy === undefined) delete process.env.NO_PROXY;
			else process.env.NO_PROXY = prevNoProxy;
		}
	});

	it("routes HttpModelProviderAdapter streaming responses end-to-end through a SOCKS5H proxy", async () => {
		const message = { id: "msg_socks5", type: "message", role: "assistant" };
		const target = await startHttpTargetServer((req, res) => {
			expect(req.url).toBe("/v1/responses");
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({
					type: "response.output_item.added",
					item: { ...message, phase: "final_answer", content: [] },
				})}\n\n`,
			);
			res.write(
				`data: ${JSON.stringify({
					type: "response.output_text.delta",
					item_id: message.id,
					delta: "Hello via SOCKS5!",
				})}\n\n`,
			);
			res.end(
				`data: ${JSON.stringify({
					type: "response.completed",
					response: {
						id: "resp_socks5_1",
						status: "completed",
						output: [
							{
								...message,
								phase: "final_answer",
								content: [{ type: "output_text", text: "Hello via SOCKS5!" }],
							},
						],
						usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
					},
				})}\n\n`,
			);
		});
		cleanups.push(target.close);

		const socksProxy = await startMockSocks5Proxy({
			overrideTarget: { host: "127.0.0.1", port: target.port },
		});
		cleanups.push(socksProxy.close);

		const effectiveProxy = {
			mode: "proxy" as const,
			proxy: makeProxyConfig("socks5h", socksProxy.port),
		};
		const adapter = new HttpModelProviderAdapter({
			provider_id: "litellm-proxy",
			protocol: "openai_responses",
			baseUrl: "http://litellm.internal.invalid/v1",
			authSource: { type: "api_key", api_key: "sk-test-proxy" },
			liveProviderCalls: true,
			readEnv: () => undefined,
			effectiveProxy,
		});

		const request: ModelRequest = {
			model: { provider_id: "litellm-proxy", model_id: "gpt-4.1" },
			input: [
				{
					kind: "history",
					role_hint: "user",
					layer: "owning_actor_history",
					text: "hi",
					priority: 5,
				},
			],
			provenance: { conversation_id: "conv_socks5", turn_id: "turn_socks5" },
		};
		const events: ModelStreamEvent[] = [];
		const prevVitest = process.env.VITEST;
		const prevNodeEnv = process.env.NODE_ENV;
		const prevArgv = [...process.argv];
		delete process.env.VITEST;
		process.env.NODE_ENV = "production";
		process.argv = ["bun", "nimblings"];
		try {
			for await (const event of adapter.stream({ request })) {
				events.push(event);
			}
		} finally {
			if (prevVitest === undefined) delete process.env.VITEST;
			else process.env.VITEST = prevVitest;
			if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = prevNodeEnv;
			process.argv = prevArgv;
		}

		expect(socksProxy.connections.length).toBe(1);
		expect(socksProxy.connections[0]?.host).toBe("litellm.internal.invalid");
		expect(
			events.some(
				(e) => e.kind === "text_delta" && e.text === "Hello via SOCKS5!",
			),
		).toBe(true);
		expect(events.some((e) => e.kind === "completed")).toBe(true);
	});

	it("preserves large POST bodies and strips Connection-nominated hop headers over SOCKS5H", async () => {
		let receivedBody = "";
		let sawHopHeader: string | undefined;
		const target = await startHttpTargetServer((req, res) => {
			sawHopHeader = req.headers["x-custom-hop"] as string | undefined;
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				receivedBody = Buffer.concat(chunks).toString("utf8");
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ bytes: receivedBody.length }));
			});
		});
		cleanups.push(target.close);

		const socksProxy = await startMockSocks5Proxy({
			overrideTarget: { host: "127.0.0.1", port: target.port },
		});
		cleanups.push(socksProxy.close);

		const fetchImpl = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", socksProxy.port),
		});

		const payload = JSON.stringify({ prompt: "x".repeat(96 * 1024) });
		const res = await fetchImpl("http://post-body.invalid:8443/v1/responses", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				connection: "x-custom-hop",
				"x-custom-hop": "should-not-forward",
			},
			body: payload,
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ bytes: payload.length });
		expect(receivedBody).toBe(payload);
		expect(sawHopHeader).toBeUndefined();
	});

	it("returns clear 407 proxy auth error and never leaks proxy passwords on SOCKS5 auth or network failures", async () => {
		const target = await startHttpTargetServer((_req, res) => {
			res.writeHead(200);
			res.end("never");
		});
		cleanups.push(target.close);

		const socksProxy = await startMockSocks5Proxy({
			expectedAuth: { username: "alice", password: "expected-secret-password" },
			overrideTarget: { host: "127.0.0.1", port: target.port },
		});
		cleanups.push(socksProxy.close);

		const wrongPassword = "wrong-secret-password-999";
		const fetchWrongAuth = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", socksProxy.port, {
				username: "alice",
				password: wrongPassword,
			}),
		});

		const authRes = await fetchWrongAuth("http://auth-fail.invalid:8443/v1/models");
		expect(authRes.status).toBe(407);
		const authBody = await authRes.text();
		expect(authBody).not.toContain(wrongPassword);

		// Also verify HTTP proxy failure scrubs credentials from thrown errors
		const closedPort = target.port;
		await target.close();
		const httpProxySecret = "http-secret-p@ss:word!";
		const fetchBrokenHttp = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("http", closedPort, {
				username: "bob",
				password: httpProxySecret,
			}),
		});
		let caughtMessage = "";
		try {
			await fetchBrokenHttp("http://unreachable.invalid/v1/models");
		} catch (error) {
			caughtMessage = error instanceof Error ? error.message : String(error);
		}
		expect(caughtMessage.length).toBeGreaterThan(0);
		expect(caughtMessage).not.toContain(httpProxySecret);
		expect(caughtMessage).not.toContain(encodeURIComponent(httpProxySecret));
	});

	it("cancels a hanging SOCKS5 handshake promptly via AbortSignal and closes the upstream proxy socket", async () => {
		const hangingSockets: net.Socket[] = [];
		let socketClosedResolve!: () => void;
		const socketClosed = new Promise<void>((resolve) => {
			socketClosedResolve = resolve;
		});
		const hangingServer = net.createServer((socket) => {
			hangingSockets.push(socket);
			socket.once("close", () => socketClosedResolve());
			// Intentionally never replies to SOCKS5 greeting
		});
		await new Promise<void>((resolve) =>
			hangingServer.listen(0, "127.0.0.1", resolve),
		);
		const addr = hangingServer.address();
		if (!addr || typeof addr === "string") throw new Error("no addr");
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					for (const s of hangingSockets) s.destroy();
					hangingServer.close(() => resolve());
				}),
		);

		const fetchImpl = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", addr.port),
		});
		const ac = new AbortController();
		const startedAt = Date.now();
		setTimeout(() => ac.abort(new Error("user cancelled")), 120);
		await expect(
			fetchImpl("http://hanging.invalid:8443/v1/models", { signal: ac.signal }),
		).rejects.toThrow();
		expect(Date.now() - startedAt).toBeLessThan(3_000);
		// Verify the mock SOCKS5 server's socket was actually torn down before cleanup runs
		await Promise.race([
			socketClosed,
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("Upstream SOCKS5 socket was not closed on abort")), 2_000),
			),
		]);
	});

	it("handles aborted streaming uploads without unhandled rejections and preserves early upstream 413 responses", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			// 1. Abort mid-upload: zero unhandled rejections
			const slowTarget = await startHttpTargetServer((req, res) => {
				req.on("data", () => undefined);
				req.on("end", () => {
					res.writeHead(200);
					res.end("ok");
				});
			});
			cleanups.push(slowTarget.close);

			const socksProxy = await startMockSocks5Proxy({
				overrideTarget: { host: "127.0.0.1", port: slowTarget.port },
			});
			cleanups.push(socksProxy.close);

			const fetchImpl = createModelProxyFetch({
				mode: "proxy",
				proxy: makeProxyConfig("socks5h", socksProxy.port),
			});

			const ac = new AbortController();
			const slowBody = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array(16 * 1024).fill(65));
					setTimeout(() => ac.abort(new Error("abort upload")), 60);
				},
			});
			await expect(
				fetchImpl("http://upload-abort.invalid:8443/v1/responses", {
					method: "POST",
					body: slowBody,
					signal: ac.signal,
				}),
			).rejects.toThrow();

			// 2. Early upstream 413 response while body is still arriving
			const rejectTarget = await startHttpTargetServer((_req, res) => {
				res.writeHead(413, { "content-type": "text/plain" });
				res.end("payload too large");
			});
			cleanups.push(rejectTarget.close);

			const socksEarly = await startMockSocks5Proxy({
				overrideTarget: { host: "127.0.0.1", port: rejectTarget.port },
			});
			cleanups.push(socksEarly.close);

			const fetchEarly = createModelProxyFetch({
				mode: "proxy",
				proxy: makeProxyConfig("socks5h", socksEarly.port),
			});
			const earlyRes = await fetchEarly("http://early-413.invalid:8443/v1/responses", {
				method: "POST",
				body: "x".repeat(128 * 1024),
			});
			expect(earlyRes.status).toBe(413);
			expect(await earlyRes.text()).toBe("payload too large");

			// Flush microtasks/timers to verify no unhandledRejection fires asynchronously
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("returns 502 promptly without hanging when upstream disconnects during an incomplete streaming upload", async () => {
		const dropSockets = new Set<net.Socket>();
		const dropServer = net.createServer((socket) => {
			dropSockets.add(socket);
			socket.once("close", () => dropSockets.delete(socket));
			// Wait for the first upload fragment, then drop upstream before sending any HTTP headers
			socket.once("data", () => {
				setTimeout(() => socket.destroy(), 30);
			});
		});
		await new Promise<void>((resolve) => dropServer.listen(0, "127.0.0.1", resolve));
		const dropAddr = dropServer.address();
		if (!dropAddr || typeof dropAddr === "string") throw new Error("no drop addr");
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					for (const s of dropSockets) s.destroy();
					dropServer.close(() => resolve());
				}),
		);

		const socksProxy = await startMockSocks5Proxy({
			overrideTarget: { host: "127.0.0.1", port: dropAddr.port },
		});
		cleanups.push(socksProxy.close);

		const fetchImpl = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", socksProxy.port),
		});

		// Deliberately send one chunk and NEVER close the upload stream
		const stalledBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("first-fragment"));
			},
		});
		const startedAt = Date.now();
		const res = await fetchImpl("http://upstream-drop.invalid:8443/v1/responses", {
			method: "POST",
			body: stalledBody,
		});
		expect(res.status).toBe(502);
		expect(Date.now() - startedAt).toBeLessThan(3_000);
	});

	it("skips 100 Continue, streams chunked responses with trailers, rejects truncated Content-Length, rejects Connection: Content-Length, and rejects malformed Transfer-Encoding", async () => {
		const rawSockets = new Set<net.Socket>();
		const rawServer = net.createServer((socket) => {
			rawSockets.add(socket);
			socket.once("close", () => rawSockets.delete(socket));
			let reqText = "";
			socket.on("data", (chunk) => {
				reqText += chunk.toString("latin1");
				if (!reqText.includes("\r\n\r\n")) return;
				const firstLine = reqText.split("\r\n")[0] ?? "";
				if (firstLine.includes("/continue-chunked")) {
					socket.write(
						"HTTP/1.1 100 Continue\r\n\r\n" +
							"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n" +
							"5\r\nhello\r\n" +
							"6\r\n world\r\n" +
							"0\r\nX-Trailer: done\r\n\r\n",
					);
					socket.end();
				} else if (firstLine.includes("/truncated")) {
					socket.write(
						"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nContent-Type: text/plain\r\n\r\nshort",
					);
					socket.end();
				} else if (firstLine.includes("/bad-te-order")) {
					socket.write(
						"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked, gzip\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
					);
					socket.end();
				} else if (firstLine.includes("/bad-te-name")) {
					socket.write(
						"HTTP/1.1 200 OK\r\nTransfer-Encoding: x-chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
					);
					socket.end();
				} else if (firstLine.includes("/te-and-cl")) {
					socket.write(
						"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
					);
					socket.end();
				}
			});
		});
		await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
		const rawAddr = rawServer.address();
		if (!rawAddr || typeof rawAddr === "string") throw new Error("no raw addr");
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					for (const s of rawSockets) s.destroy();
					rawServer.close(() => resolve());
				}),
		);

		const socksProxy = await startMockSocks5Proxy({
			overrideTarget: { host: "127.0.0.1", port: rawAddr.port },
		});
		cleanups.push(socksProxy.close);

		const fetchImpl = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", socksProxy.port),
		});

		// 100 Continue + chunked response with trailers
		const okRes = await fetchImpl("http://framing.invalid:8443/continue-chunked");
		expect(okRes.status).toBe(200);
		expect(await okRes.text()).toBe("hello world");

		// Truncated fixed-length body MUST reject rather than returning truncated body cleanly
		let truncatedFailed = false;
		try {
			const truncRes = await fetchImpl("http://framing.invalid:8443/truncated");
			await truncRes.text();
		} catch {
			truncatedFailed = true;
		}
		expect(truncatedFailed).toBe(true);

		// Malformed/unsupported Transfer-Encoding combinations MUST be rejected with 502
		for (const badPath of ["/bad-te-order", "/bad-te-name", "/te-and-cl"]) {
			const badTeRes = await fetchImpl(`http://framing.invalid:8443${badPath}`);
			expect(badTeRes.status).toBe(502);
		}

		// Connection header nominating Content-Length MUST be rejected (400) instead of smuggling unframed body
		const badConnRes = await fetchImpl("http://framing.invalid:8443/continue-chunked", {
			method: "POST",
			headers: { connection: "content-length" },
			body: "abc",
		});
		expect(badConnRes.status).toBe(400);
	});

	it("scrubs plaintext, JSON-escaped, Unicode-escaped, Basic auth, and fails closed on oversized non-407 responses in linear time", async () => {
		const secretPass = 'p@ss"word\\super-secret';
		const basicToken = Buffer.from(`bob:${secretPass}`, "utf8").toString("base64");
		// Single-pass Unicode escaping: verify JSON.parse recovers the exact secretPass
		const unicodeEscaped = secretPass.replace(/["\\]/g, (ch) =>
			ch === '"' ? "\\u0022" : "\\u005c",
		);
		const rawUnicodeJson = `{"error":{"message":"unicode=${unicodeEscaped}"}}`;
		expect(
			(JSON.parse(rawUnicodeJson) as { error: { message: string } }).error.message,
		).toBe(`unicode=${secretPass}`);

		const leakyProxy = await startHttpTargetServer((req, res) => {
			if (req.url?.includes("/json-escaped")) {
				res.writeHead(502, {
					"content-type": "application/json",
					"x-proxy-debug": `failed for ${basicToken} url=http://bob:${secretPass}@proxy.invalid`,
				});
				res.end(
					JSON.stringify({
						error: {
							message: `Proxy failed: http://bob:${secretPass}@proxy.invalid token=${basicToken}`,
						},
					}),
				);
			} else if (req.url?.includes("/json-unicode")) {
				res.writeHead(502, { "content-type": "application/json" });
				res.end(rawUnicodeJson);
			} else if (req.url?.includes("/raw-url-with-at")) {
				res.writeHead(502, {
					"content-type": "text/plain",
					"x-upstream-url": `http://bob:p@dummySecret@proxy.invalid/path`,
				});
				res.end(
					`failed via http://bob:${secretPass}@proxy.invalid/v1 and http://other:a@hiddenSuffix@proxy.invalid/v2`,
				);
			} else if (req.url?.includes("/large-ascii-linear")) {
				// 60 KiB of ASCII letters with no `://` — verifies linear O(n) runtime (no regex backtracking)
				res.writeHead(502, { "content-type": "text/plain" });
				res.end(`${"a".repeat(60 * 1024)} ${secretPass}`);
			} else if (req.url?.includes("/oversized-multibyte")) {
				// Multibyte padding + earlier replacement + password straddling > 64 KiB boundary
				res.writeHead(502, { "content-type": "text/plain" });
				res.end(`${secretPass}${"é".repeat(33_000)}${secretPass}`);
			} else {
				res.writeHead(502, { "content-type": "text/plain" });
				res.end(`${"a".repeat(64 * 1024 - 6)}${secretPass}${"z".repeat(4096)}`);
			}
		});
		cleanups.push(leakyProxy.close);

		const fetchImpl = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("http", leakyProxy.port, {
				username: "bob",
				password: secretPass,
			}),
		});

		// 1. JSON response with quotes, backslashes, and `@` inside raw URL leaks nothing after JSON.parse()
		const jsonRes = await fetchImpl("http://upstream.invalid/json-escaped");
		expect(jsonRes.status).toBe(502);
		const jsonParsed = (await jsonRes.json()) as { error: { message: string } };
		expect(jsonParsed.error.message).not.toContain(secretPass);
		expect(jsonParsed.error.message).not.toContain("super-secret");
		expect(jsonParsed.error.message).not.toContain(basicToken);
		const debugHeader = jsonRes.headers.get("x-proxy-debug") ?? "";
		expect(debugHeader).not.toContain(basicToken);
		expect(debugHeader).not.toContain("super-secret");

		// 2. Correctly single-pass \uXXXX Unicode-escaped JSON leaks nothing after JSON.parse()
		const uniRes = await fetchImpl("http://upstream.invalid/json-unicode");
		expect(uniRes.status).toBe(502);
		const uniParsed = (await uniRes.json()) as { error: { message: string } };
		expect(uniParsed.error.message).not.toContain(secretPass);

		// 2b. Raw credentialed URLs containing `@` in passwords leak no suffix in body or headers
		const atRes = await fetchImpl("http://upstream.invalid/raw-url-with-at");
		expect(atRes.status).toBe(502);
		const atText = await atRes.text();
		expect(atText).not.toContain("super-secret");
		expect(atText).not.toContain("hiddenSuffix");
		expect(atText).toContain("http://***@proxy.invalid/v2");
		expect(atRes.headers.get("x-upstream-url") ?? "").toBe("http://***@proxy.invalid/path");

		// 2c. Thrown connection errors with `@` in proxy password scrub the password completely
		const deadPort = await (async () => {
			const probe = net.createServer();
			await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
			const addr = probe.address();
			const port = typeof addr === "object" && addr ? addr.port : 1;
			await new Promise<void>((resolve) => probe.close(() => resolve()));
			return port;
		})();
		const failingFetch = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("http", deadPort, {
				username: "bob",
				password: "p@thrownSecretSuffix",
			}),
		});
		let thrownMessage = "";
		try {
			await failingFetch("http://upstream.invalid/fail");
		} catch (err) {
			thrownMessage = err instanceof Error ? err.message : String(err);
		}
		expect(thrownMessage.length).toBeGreaterThan(0);
		expect(thrownMessage).not.toContain("thrownSecretSuffix");

		// 3. Large ASCII body completes in well under 500ms (no quadratic regex backtracking) and scrubs password
		const startedAt = Date.now();
		const linearRes = await fetchImpl("http://upstream.invalid/large-ascii-linear");
		expect(linearRes.status).toBe(502);
		const linearText = await linearRes.text();
		expect(Date.now() - startedAt).toBeLessThan(500);
		expect(linearText).not.toContain(secretPass);

		// 4. Oversized error bodies (ASCII or multibyte + earlier replacements) fail closed with zero prefix leaks
		for (const path of ["/boundary", "/oversized-multibyte"]) {
			const overRes = await fetchImpl(`http://upstream.invalid${path}`);
			expect(overRes.status).toBe(502);
			const overText = await overRes.text();
			expect(overText).toContain("redacted for safety");
			expect(overText).not.toContain(secretPass);
			expect(overText).not.toContain('p@ss"w');
		}
	});

	it("tunnels real HTTPS TLS requests via CONNECT through HTTP, HTTPS (TLS proxy), and SOCKS5H proxies with CA verification and NO_PROXY override", async () => {
		const certDir = mkdtempSync(join(tmpdir(), "nimblings-tls-test-"));
		cleanups.push(async () => rmSync(certDir, { recursive: true, force: true }));
		const makeCert = (name: string, cn: string, san: string) => {
			const keyPath = join(certDir, `${name}-key.pem`);
			const certPath = join(certDir, `${name}-cert.pem`);
			execFileSync("openssl", [
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-keyout",
				keyPath,
				"-out",
				certPath,
				"-days",
				"1",
				"-nodes",
				"-subj",
				`/CN=${cn}`,
				"-addext",
				`subjectAltName=${san}`,
			]);
			return { key: readFileSync(keyPath), cert: readFileSync(certPath, "utf8") };
		};
		const targetTls = makeCert(
			"target",
			"tls-target.invalid",
			"DNS:tls-target.invalid,IP:127.0.0.1",
		);
		const proxyTls = makeCert(
			"proxy",
			"127.0.0.1",
			"IP:127.0.0.1,DNS:localhost",
		);

		const httpsServer = https.createServer(
			{ key: targetTls.key, cert: targetTls.cert },
			(req, res) => {
				res.writeHead(200, { "content-type": "application/json", connection: "close" });
				res.end(JSON.stringify({ tls: true, path: req.url }));
			},
		);
		await new Promise<void>((resolve) =>
			httpsServer.listen(0, "127.0.0.1", resolve),
		);
		const httpsAddr = httpsServer.address();
		if (!httpsAddr || typeof httpsAddr === "string") throw new Error("no https addr");
		cleanups.push(
			() => new Promise<void>((resolve) => httpsServer.close(() => resolve())),
		);

		const targetTlsInit = { tls: { ca: targetTls.cert } } as unknown as RequestInit;

		// 1. HTTPS destination through HTTP CONNECT proxy with Basic Proxy-Authorization
		const httpConnectProxy = await startMockHttpProxy({
			expectedAuth: { username: "tls-user", password: "tls-proxy-pass" },
			overrideTarget: { host: "127.0.0.1", port: httpsAddr.port },
		});
		cleanups.push(httpConnectProxy.close);

		const httpsViaHttp = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("http", httpConnectProxy.port, {
				username: "tls-user",
				password: "tls-proxy-pass",
			}),
		});
		const resHttp = await httpsViaHttp("https://tls-target.invalid:8443/v1/tls-http", targetTlsInit);
		expect(resHttp.status).toBe(200);
		expect(await resHttp.json()).toEqual({ tls: true, path: "/v1/tls-http" });
		expect(
			httpConnectProxy.requests.some(
				(r) => r.method === "CONNECT" && r.url === "tls-target.invalid:8443",
			),
		).toBe(true);

		// 2. Real HTTPS TLS proxy server (https://127.0.0.1:port) tunneling HTTPS destination
		const httpsProxyConnects: string[] = [];
		const expectedHttpsProxyAuth = `Basic ${Buffer.from("https-user:https-proxy-secret", "utf8").toString("base64")}`;
		const httpsProxyServer = https.createServer({
			key: proxyTls.key,
			cert: proxyTls.cert,
		});
		httpsProxyServer.on("connect", (req, clientSocket, head) => {
			httpsProxyConnects.push(req.url ?? "");
			const auth =
				typeof req.headers["proxy-authorization"] === "string"
					? req.headers["proxy-authorization"]
					: undefined;
			if (auth !== expectedHttpsProxyAuth) {
				clientSocket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
				return;
			}
			const upstream = net.connect(httpsAddr.port, "127.0.0.1", () => {
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length > 0) upstream.write(head);
				clientSocket.pipe(upstream);
				upstream.pipe(clientSocket);
			});
			upstream.on("error", () => clientSocket.destroy());
			clientSocket.on("error", () => upstream.destroy());
		});
		await new Promise<void>((resolve) =>
			httpsProxyServer.listen(0, "127.0.0.1", resolve),
		);
		const httpsProxyAddr = httpsProxyServer.address();
		if (!httpsProxyAddr || typeof httpsProxyAddr === "string") throw new Error("no https proxy addr");
		cleanups.push(
			() => new Promise<void>((resolve) => httpsProxyServer.close(() => resolve())),
		);

		const bothCaInit = {
			tls: { ca: [proxyTls.cert, targetTls.cert] },
		} as unknown as RequestInit;
		const httpsViaHttpsProxy = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("https", httpsProxyAddr.port, {
				username: "https-user",
				password: "https-proxy-secret",
			}),
		});

		// 2a. Explicit HTTPS proxy overrides NO_PROXY=* and verifies BOTH proxy cert and destination cert
		const prevNoProxy = process.env.NO_PROXY;
		process.env.NO_PROXY = "*";
		try {
			const resHttpsProxy = await httpsViaHttpsProxy(
				"https://tls-target.invalid:8443/v1/tls-https-proxy",
				bothCaInit,
			);
			expect(resHttpsProxy.status).toBe(200);
			expect(await resHttpsProxy.json()).toEqual({
				tls: true,
				path: "/v1/tls-https-proxy",
			});
			expect(httpsProxyConnects).toContain("tls-target.invalid:8443");
		} finally {
			if (prevNoProxy === undefined) delete process.env.NO_PROXY;
			else process.env.NO_PROXY = prevNoProxy;
		}

		// 2b. Untrusted HTTPS proxy certificate (omitting proxyTls.cert) MUST be rejected
		await expect(
			httpsViaHttpsProxy(
				"https://tls-target.invalid:8443/v1/untrusted-proxy",
				targetTlsInit,
			),
		).rejects.toThrow();

		// 2c. Changing credentials for the same HTTPS origin enforces fresh auth (wrong password -> 407)
		const wrongCredsHttpsProxy = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("https", httpsProxyAddr.port, {
				username: "https-user",
				password: "wrong-https-proxy-secret",
			}),
		});
		const resWrongCreds = await wrongCredsHttpsProxy(
			"https://tls-target.invalid:8443/v1/tls-https-proxy",
			bothCaInit,
		);
		expect(resWrongCreds.status).toBe(407);

		// 3. HTTPS destination through SOCKS5H (CONNECT on loopback bridge -> SOCKS5 ATYP=0x03 -> TLS)
		const socksProxy = await startMockSocks5Proxy({
			expectedAuth: { username: "alice", password: "socks-tls-pass" },
			overrideTarget: { host: "127.0.0.1", port: httpsAddr.port },
		});
		cleanups.push(socksProxy.close);

		const httpsViaSocks = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", socksProxy.port, {
				username: "alice",
				password: "socks-tls-pass",
			}),
		});
		const resSocks = await httpsViaSocks("https://tls-target.invalid:8443/v1/tls-socks", targetTlsInit);
		expect(resSocks.status).toBe(200);
		expect(await resSocks.json()).toEqual({ tls: true, path: "/v1/tls-socks" });
		expect(socksProxy.connections[0]).toMatchObject({
			atyp: 0x03,
			host: "tls-target.invalid",
			port: 8443,
			authAccepted: true,
		});
	});

	it("reports specific, actionable ModelProxyError diagnostics for closed ports, wrong protocol, and unreachable targets without allowing upstream spoofing", async () => {
		const allocClosedPort = async (): Promise<number> => {
			const probe = net.createServer();
			await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
			const addr = probe.address();
			const port = typeof addr === "object" && addr ? addr.port : 1;
			await new Promise<void>((resolve) => probe.close(() => resolve()));
			return port;
		};
		const closedSocksPort = await allocClosedPort();
		const closedHttpPort = await allocClosedPort();

		// 1. Closed SOCKS5 port -> clear "port is closed or not listening"
		const deadSocksFetch = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", closedSocksPort),
		});
		let err1: unknown;
		try {
			await deadSocksFetch("https://api.example.invalid/v1/responses");
		} catch (e) {
			err1 = e;
		}
		expect(err1).toBeInstanceOf(ModelProxyError);
		expect((err1 as Error).message).toContain(`socks5h://127.0.0.1:${closedSocksPort}`);
		expect((err1 as Error).message).toContain(`port ${closedSocksPort} is closed or not listening`);
		expect(providerNetworkErrorMessage("OpenAI", err1)).toContain("Proxy error while connecting to OpenAI:");

		// 2. Closed HTTP proxy port -> clear "port is closed or not listening"
		const deadHttpFetch = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("http", closedHttpPort),
		});
		let err2: unknown;
		try {
			await deadHttpFetch("https://api.example.invalid/v1/responses");
		} catch (e) {
			err2 = e;
		}
		expect(err2).toBeInstanceOf(ModelProxyError);
		expect((err2 as Error).message).toContain(`http://127.0.0.1:${closedHttpPort}`);
		expect((err2 as Error).message).toContain(`port ${closedHttpPort} is closed or not listening`);

		// 3. SOCKS5 client pointed at an HTTP proxy port -> clear protocol mismatch
		const httpServer = await startHttpTargetServer((_req, res) => {
			res.writeHead(400);
			res.end("Bad Request");
		});
		cleanups.push(httpServer.close);
		const wrongSocksFetch = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", httpServer.port),
		});
		let err3: unknown;
		try {
			await wrongSocksFetch("https://api.example.invalid/v1/responses");
		} catch (e) {
			err3 = e;
		}
		expect(err3).toBeInstanceOf(ModelProxyError);
		expect((err3 as Error).message).toContain("accepted the TCP connection, but did not speak SOCKS5");

		// 4. Reachable SOCKS5 proxy whose upstream target refuses connection -> proxy reachable, target refused
		const closedTargetPort = await allocClosedPort();
		const reachableSocks = await startMockSocks5Proxy({
			overrideTarget: { host: "127.0.0.1", port: closedTargetPort },
		});
		cleanups.push(reachableSocks.close);
		const socksTargetDownFetch = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", reachableSocks.port),
		});
		let err4: unknown;
		try {
			await socksTargetDownFetch("https://down-target.invalid:443/v1/responses");
		} catch (e) {
			err4 = e;
		}
		expect(err4).toBeInstanceOf(ModelProxyError);
		expect((err4 as Error).message).toContain("is reachable, but failed to reach down-target.invalid:443");
		expect((err4 as Error).message).toContain("connection refused");

		// 5. Upstream HTTP 502 trying to spoof internal bridge error headers MUST NOT trigger ModelProxyError
		const spoofTarget = await startHttpTargetServer((_req, res) => {
			res.writeHead(502, {
				"x-nimblings-bridge-token": "forged-token",
				"x-nimblings-bridge-error": Buffer.from("forged proxy error", "utf8").toString("base64url"),
			});
			res.end("upstream 502 body");
		});
		cleanups.push(spoofTarget.close);
		const goodSocks = await startMockSocks5Proxy({
			overrideTarget: { host: "127.0.0.1", port: spoofTarget.port },
		});
		cleanups.push(goodSocks.close);
		const spoofFetch = createModelProxyFetch({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", goodSocks.port),
		});
		const spoofRes = await spoofFetch("http://spoof-upstream.invalid/test");
		expect(spoofRes.status).toBe(502);
		expect(spoofRes.headers.get("x-nimblings-bridge-token")).toBeNull();
		expect(spoofRes.headers.get("x-nimblings-bridge-error")).toBeNull();
		expect(await spoofRes.text()).toBe("upstream 502 body");

		// 6. Custom non-Error AbortSignal cancellation reason stays AbortError (never ModelProxyError)
		let abortErr: unknown;
		try {
			await deadHttpFetch("https://api.example.invalid/v1/responses", {
				signal: AbortSignal.abort("cancelled"),
			});
		} catch (e) {
			abortErr = e;
		}
		expect(abortErr).toBeInstanceOf(Error);
		expect(abortErr).not.toBeInstanceOf(ModelProxyError);
		expect((abortErr as Error).name).toBe("AbortError");

		// 7. providerHttpErrorMessage never echoes arbitrary 407 response bodies
		const fake407 = new Response(
			"Proxy authentication required: leaked-secret-token",
			{ status: 407 },
		);
		const formatted407 = providerHttpErrorMessage(
			"OpenAI",
			fake407,
			"Proxy authentication required: leaked-secret-token",
			false,
		);
		expect(formatted407).not.toContain("leaked-secret-token");
		expect(formatted407).toContain("HTTP 407");
	});

	it("describes effective proxy without leaking passwords and changes hash when credentials change", () => {
		const desc1 = describeEffectiveModelProxy({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", 1080, {
				username: "alice",
				password: "super-secret-password-1",
			}),
		});
		const desc2 = describeEffectiveModelProxy({
			mode: "proxy",
			proxy: makeProxyConfig("socks5h", 1080, {
				username: "alice",
				password: "super-secret-password-2",
			}),
		});
		expect(desc1).not.toContain("super-secret-password");
		expect(desc2).not.toContain("super-secret-password");
		expect(desc1).not.toBe(desc2);
		expect(describeEffectiveModelProxy({ mode: "direct" })).toBe("direct");
		expect(describeEffectiveModelProxy({ mode: "system" })).toBe("system");
	});
});
