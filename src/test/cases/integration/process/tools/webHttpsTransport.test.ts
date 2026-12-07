import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { normalizeDomainName } from "../../../../../core";
import {
	createNodeWebHttpsTransport,
	type NodeWebHttpsRequestOptions,
	type WebDnsAddress,
	type WebHttpsTransport,
} from "../../../../../tools";
import { testTime } from "../../../../support/common/testTime";

const PINNED_ADDRESS: WebDnsAddress = {
	address: "93.184.216.34",
	family: 4,
};
const EXAMPLE_HOST = normalizedExampleHost();

type LookupCall = Readonly<{
	options: Readonly<{ all: boolean }>;
	result: readonly unknown[];
}>;

describe("Node Web HTTPS transport", () => {
	it.each([
		{
			name: "Node one-address lookup",
			lookupAll: false,
			remoteAddress: "::ffff:93.184.216.34",
			expectedLookupResult: [null, PINNED_ADDRESS.address, 4],
			expectedPeerAddress: "::ffff:93.184.216.34",
		},
		{
			name: "Bun all-addresses lookup without a socket peer",
			lookupAll: true,
			remoteAddress: undefined,
			expectedLookupResult: [null, [PINNED_ADDRESS]],
			expectedPeerAddress: PINNED_ADDRESS.address,
		},
	])(
		"returns only the policy-pinned address for $name",
		async ({
			lookupAll,
			remoteAddress,
			expectedLookupResult,
			expectedPeerAddress,
		}) => {
			let requestOptions: NodeWebHttpsRequestOptions | undefined;
			let lookupCall: LookupCall | undefined;
			const request = new EventEmitter();
			const destroyRequest = vi.fn((error?: Error) => {
				if (error) request.emit("error", error);
			});
			Object.assign(request, {
				destroy: destroyRequest,
				end() {
					const lookup = requestOptions?.lookup as
						| ((
								hostname: string,
								options: Readonly<{ all: boolean }>,
								callback: (...args: unknown[]) => void,
							) => void)
						| undefined;
					if (!lookup) throw new Error("Expected a custom HTTPS lookup.");
					lookup(
						"example.com",
						{ all: lookupAll },
						(...result) => {
							lookupCall = {
								options: { all: lookupAll },
								result,
							};
							request.emit(
								"response",
								fakeResponse({ remoteAddress }),
							);
						},
					);
				},
			});

			const transport = createNodeWebHttpsTransport({
				request(options) {
					requestOptions = options;
					return request as ClientRequest;
				},
			});
			const response = await transport.request({
				url: new URL("https://example.com/article?q=test"),
				hostname: EXAMPLE_HOST,
				address: PINNED_ADDRESS,
				connectTimeoutMs: 1_000,
				headersTimeoutMs: 1_000,
				signal: new AbortController().signal,
			});

			expect(requestOptions).toMatchObject({
				protocol: "https:",
				hostname: "example.com",
				port: 443,
				method: "GET",
				path: "/article?q=test",
				servername: "example.com",
				agent: false,
				autoSelectFamily: false,
				headers: {
					Accept:
						"text/html, application/xhtml+xml, text/*;q=0.9, application/json;q=0.9, application/xml;q=0.8, */*;q=0.5",
					"Accept-Encoding": "gzip, br",
					"Cache-Control": "no-store",
					"User-Agent":
						"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Nimblings-Web-Fetch/1.0",
				},
			});
			expect(lookupCall).toEqual({
				options: { all: lookupAll },
				result: expectedLookupResult,
			});
			expect(response).toMatchObject({
				statusCode: 200,
				headers: { "content-type": ["text/plain"] },
				peerAddress: expectedPeerAddress,
			});
			expect(destroyRequest).not.toHaveBeenCalled();
			response.close();
		},
		);

	it.each([
		{
			name: "request construction",
			request() {
				throw new Error("synchronous request construction failure");
			},
		},
		{
			name: "request end",
			request() {
				return Object.assign(new EventEmitter(), {
					destroy: vi.fn(),
					end() {
						throw new Error("synchronous request end failure");
					},
				}) as unknown as ClientRequest;
			},
		},
	])("bounds a synchronous $name throw", async ({ request }) => {
		const transport = createNodeWebHttpsTransport({ request });

		await expect(transport.request(transportInput())).rejects.toMatchObject({
			code: "web_connect_failed",
			retryable: true,
		});
	});

	it("drains duplicate and late request errors after rejecting exactly once", async () => {
		const request = new EventEmitter();
		const destroy = vi.fn();
		Object.assign(request, {
			destroy,
			end() {
				queueMicrotask(() => {
					request.emit("error", new Error("first connection failure"));
					request.emit("error", new Error("late refused connection"));
				});
			},
		});
		const transport = createNodeWebHttpsTransport({
			request: () => request as unknown as ClientRequest,
		});

		await expect(transport.request(transportInput())).rejects.toMatchObject({
			code: "web_connect_failed",
		});
		await Promise.resolve();

		expect(destroy).toHaveBeenCalledTimes(1);
		expect(request.listenerCount("error")).toBe(1);
	});

	it("contains a lookup callback throw inside the transport boundary", async () => {
		let requestOptions: NodeWebHttpsRequestOptions | undefined;
		const request = Object.assign(new EventEmitter(), {
			destroy: vi.fn(),
			end() {
				const lookup = requestOptions?.lookup as
					| ((
							hostname: string,
							options: Readonly<{ all: boolean }>,
							callback: (...args: unknown[]) => void,
						) => void)
					| undefined;
				if (!lookup) throw new Error("Expected a custom HTTPS lookup.");
				lookup("example.com", { all: true }, () => {
					throw new Error("lookup callback failed");
				});
			},
		});
		const transport = createNodeWebHttpsTransport({
			request(options) {
				requestOptions = options;
				return request as unknown as ClientRequest;
			},
		});

		await expect(transport.request(transportInput())).rejects.toMatchObject({
			code: "web_connect_failed",
		});
		expect(request.destroy).toHaveBeenCalledTimes(1);
	});

	it("turns response errors into one normalized body rejection and drains duplicates", async () => {
		let requestOptions: NodeWebHttpsRequestOptions | undefined;
		let responseBody: IncomingMessage | undefined;
		const request = Object.assign(new EventEmitter(), {
			destroy: vi.fn(),
			end() {
				const lookup = requestOptions?.lookup as
					| ((
							hostname: string,
							options: Readonly<{ all: boolean }>,
							callback: (...args: unknown[]) => void,
						) => void)
					| undefined;
				if (!lookup) throw new Error("Expected a custom HTTPS lookup.");
				lookup("example.com", { all: true }, () => {
					responseBody = pendingResponse();
					request.emit("response", responseBody);
				});
			},
		});
		const transport = createNodeWebHttpsTransport({
			request(options) {
				requestOptions = options;
				return request as unknown as ClientRequest;
			},
		});
		const response = await transport.request(transportInput());
		const iterator = response.body[Symbol.asyncIterator]();
		const next = iterator.next();

		responseBody?.emit("error", new Error("response failed"));
		responseBody?.emit("error", new Error("late duplicate response failure"));

		await expect(next).rejects.toMatchObject({
			code: "web_response_failed",
		});
		expect(responseBody?.listenerCount("error")).toBeGreaterThan(0);
		await iterator.return?.();
		response.close();
	});

	it("settles directly on connect timeout even when destroy emits no error", async () => {
		vi.useFakeTimers();
		try {
			const request = Object.assign(new EventEmitter(), {
				destroy: vi.fn(),
				end: vi.fn(),
			});
			const transport = createNodeWebHttpsTransport({
				request: () => request as unknown as ClientRequest,
				connectEvents: true,
			});
			const result = transport.request(
				transportInput({ connectTimeoutMs: 25, headersTimeoutMs: 100 }),
			);
			const rejection = expect(result).rejects.toMatchObject({
				code: "web_connect_timeout",
				detail: { phase: "connect" },
			});

			await vi.advanceTimersByTimeAsync(25);
			await rejection;
			expect(request.destroy).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("applies only the headers deadline when the runtime reports no connection events (Bun)", async () => {
		vi.useFakeTimers();
		try {
			const request = Object.assign(new EventEmitter(), {
				destroy: vi.fn(),
				end: vi.fn(),
			});
			const transport = createNodeWebHttpsTransport({
				request: () => request as unknown as ClientRequest,
				connectEvents: false,
			});
			const result = transport.request(
				transportInput({ connectTimeoutMs: 10, headersTimeoutMs: 25 }),
			);
			const rejection = expect(result).rejects.toMatchObject({
				code: "web_headers_timeout",
			});
			await vi.advanceTimersByTimeAsync(25);
			await rejection;
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ cause: "ECONNREFUSED", code: "web_connect_failed", phase: "connect" },
		{ cause: "EHOSTUNREACH", code: "web_connect_failed", phase: "connect" },
		{ cause: "CERT_HAS_EXPIRED", code: "web_tls_failed", phase: undefined },
		{ cause: "ERR_TLS_CERT_ALTNAME_INVALID", code: "web_tls_failed", phase: undefined },
		{ cause: "ECONNRESET", code: "web_connect_failed", phase: undefined },
	])("classifies a $cause socket error as $code", async ({ cause, code, phase }) => {
		const request = Object.assign(new EventEmitter(), {
			destroy: vi.fn(),
			end: vi.fn(),
		});
		const transport = createNodeWebHttpsTransport({
			request: () => request as unknown as ClientRequest,
			connectEvents: false,
		});
		const result = transport.request(transportInput());
		request.emit("error", Object.assign(new Error(cause), { code: cause }));
		const error = await result.then(
			() => undefined,
			(failure: unknown) => failure as { code: string; detail?: { phase?: string; cause?: string } },
		);
		expect(error?.code).toBe(code);
		expect(error?.detail?.phase).toBe(phase);
		expect(error?.detail?.cause).toBe(cause);
	});

	it("settles directly on caller abort and drains later request errors", async () => {
		const controller = new AbortController();
		const request = Object.assign(new EventEmitter(), {
			destroy: vi.fn(),
			end: vi.fn(),
		});
		const transport = createNodeWebHttpsTransport({
			request: () => request as unknown as ClientRequest,
		});
		const result = transport.request(
			transportInput({ signal: controller.signal }),
		);

		controller.abort();
		request.emit("error", new Error("late abort error"));

		await expect(result).rejects.toMatchObject({
			code: "web_request_aborted",
		});
		expect(request.destroy).toHaveBeenCalledTimes(1);
		expect(request.listenerCount("error")).toBe(1);
	});

	it("settles the header deadline after a successful TLS connection", async () => {
		vi.useFakeTimers();
		try {
			const socket = new EventEmitter();
			const request = Object.assign(new EventEmitter(), {
				destroy: vi.fn(),
				end() {
					request.emit("socket", socket);
					socket.emit("secureConnect");
				},
			});
			const transport = createNodeWebHttpsTransport({
				request: () => request as unknown as ClientRequest,
				connectEvents: true,
			});
			const result = transport.request(
				transportInput({ connectTimeoutMs: 10, headersTimeoutMs: 25 }),
			);
			const rejection = expect(result).rejects.toMatchObject({
				code: "web_headers_timeout",
			});

			await vi.advanceTimersByTimeAsync(25);
			await rejection;
			expect(request.destroy).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("survives a real refused HTTPS connection under Bun and terminalizes once", () => {
		const fixturePath = fileURLToPath(
			new URL("../../../../support/fixtures/tools/fixtures/webHttpsRefusedProcess.ts", import.meta.url),
		);
		const child = spawnSync(process.execPath, [fixturePath], {
			encoding: "utf8",
			timeout: testTime(8_000),
		});
		const output = child.stdout.trim();
		expect(child.error).toBeUndefined();
		expect(child.signal).toBeNull();
		expect(child.status, child.stderr || output).toBe(0);
		expect(child.stderr).toBe("");
		const report = JSON.parse(output) as {
			runtime: string;
			process_pid: number;
			listener_pid: number;
			refused_port: number;
			listener_closed_before_request: boolean;
			listener_closed_after_request: boolean;
			duration_ms: number;
			result_ok: boolean;
			error_code: string;
			event_types: string[];
			terminal_count: number;
			uncaught_exception_count: number;
			unhandled_rejection_count: number;
		};
		console.info(`[web-refused-fixture] ${JSON.stringify(report)}`);

		expect(report).toMatchObject({
			runtime: expect.stringMatching(/^Bun /),
			listener_closed_before_request: true,
			listener_closed_after_request: true,
			result_ok: false,
			error_code: "web_connect_failed",
			event_types: [
				"tools.tool_invocation.started",
				"tools.tool_invocation.failed",
			],
			terminal_count: 1,
			uncaught_exception_count: 0,
			unhandled_rejection_count: 0,
		});
		expect(report.process_pid).toBe(report.listener_pid);
		expect(report.refused_port).toBeGreaterThan(0);
		expect(report.duration_ms).toBeLessThan(testTime(5_000));
	});

	it("waits for a slow but reachable site under Bun instead of trying another address", () => {
		const fixturePath = fileURLToPath(
			new URL("../../../../support/fixtures/tools/fixtures/webHttpsSlowProcess.ts", import.meta.url),
		);
		const child = spawnSync(process.execPath, [fixturePath], {
			encoding: "utf8",
			timeout: testTime(10_000),
		});
		const output = child.stdout.trim();
		expect(child.error).toBeUndefined();
		expect(child.status, child.stderr || output).toBe(0);
		const report = JSON.parse(output) as {
			runtime: string;
			connections: number;
			duration_ms: number;
			error_code: string;
			event_types: string[];
		};
		console.info(`[web-slow-fixture] ${JSON.stringify(report)}`);
		expect(report).toMatchObject({
			runtime: expect.stringMatching(/^Bun /),
			connections: 1,
			error_code: "web_headers_timeout",
			event_types: [
				"tools.tool_invocation.started",
				"tools.tool_invocation.failed",
			],
		});
	});
});

function transportInput(
	overrides: Partial<Parameters<WebHttpsTransport["request"]>[0]> = {},
): Parameters<WebHttpsTransport["request"]>[0] {
	return {
		url: new URL("https://example.com/article?q=test"),
		hostname: EXAMPLE_HOST,
		address: PINNED_ADDRESS,
		connectTimeoutMs: 1_000,
		headersTimeoutMs: 1_000,
		signal: new AbortController().signal,
		...overrides,
	};
}

function normalizedExampleHost() {
	const hostname = normalizeDomainName("example.com");
	if (!hostname) throw new Error("Expected a normalized test hostname.");
	return hostname;
}

function fakeResponse(input: {
	remoteAddress: string | undefined;
}): IncomingMessage {
	const body = Readable.from([Buffer.from("ok")]);
	Object.assign(body, {
		statusCode: 200,
		rawHeaders: ["Content-Type", "text/plain"],
		socket: { remoteAddress: input.remoteAddress },
	});
	return body as IncomingMessage;
}

function pendingResponse(): IncomingMessage {
	const body = new Readable({
		read() {
			// Keep the body pending until the test emits the transport error.
		},
	});
	Object.assign(body, {
		statusCode: 200,
		rawHeaders: ["Content-Type", "text/plain"],
		socket: { remoteAddress: PINNED_ADDRESS.address },
	});
	return body as IncomingMessage;
}
