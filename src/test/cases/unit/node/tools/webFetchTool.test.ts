import { randomBytes } from "node:crypto";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";


import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import {
	WEB_FETCH_MAX_DECODED_BYTES,
	WEB_FETCH_DNS_ATTEMPTS,
	WEB_FETCH_DNS_TIMEOUT_MS,
	WEB_FETCH_MAX_WIRE_BYTES,
	WEB_FETCH_TOTAL_TIMEOUT_MS,
	WEB_FETCH_TOOL_ID,
	WEB_MODEL_TEXT_MAX_BYTES,
	WebToolExecutionError,
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
	createWebFetchToolHandler,
	type ToolExecutionContext,
	type WebDnsAddress,
	type WebDnsResolver,
	type WebHttpsResponse,
	type WebHttpsTransport,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

const EXAMPLE_ADDRESS: WebDnsAddress = {
	address: "93.184.216.34",
	family: 4,
};
const OTHER_ADDRESS: WebDnsAddress = {
	address: "1.1.1.1",
	family: 4,
};

describe("tool:web.fetch", () => {
	afterEach(() => vi.useRealTimers());

	it("follows revalidated redirects, decodes bounded HTML, and reuses the durable terminal result", async () => {
		const dnsHosts: string[] = [];
		const requests: string[] = [];
		let closes = 0;
		let monotonicTime = 100;
		const html =
			"<html><head><title> Example article </title><style>secret css</style></head><body><h1>Hello</h1><script>secret js</script><p>World &amp; friends.</p></body></html>";
		const compressed = gzipSync(html);
		const handler = createWebFetchToolHandler({
			dnsResolver: {
				async resolve(hostname) {
					dnsHosts.push(hostname);
					return hostname === "example.com"
						? [EXAMPLE_ADDRESS]
						: [OTHER_ADDRESS];
				},
			},
			transport: {
				async request(input) {
					requests.push(input.url.toString());
					if (input.hostname === "example.com") {
						return response({
							statusCode: 302,
							peerAddress: EXAMPLE_ADDRESS.address,
							headers: {
								location: ["https://www.example.org/article#section"],
							},
							onClose: () => {
								closes += 1;
							},
						});
					}
					return response({
						statusCode: 200,
						peerAddress: OTHER_ADDRESS.address,
						headers: {
							"content-type": ["text/html; charset=utf-8"],
							"content-encoding": ["gzip"],
							"content-length": [String(compressed.byteLength)],
						},
						body: compressed,
						beforeBody: () => {
							monotonicTime = 148;
						},
						onClose: () => {
							closes += 1;
						},
					});
				},
			},
			monotonicNow: () => monotonicTime,
		});
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([handler]),
			persistence,
			now: () => "2026-08-26T01:02:03.000Z",
		});
		const invocation = {
			tool_id: WEB_FETCH_TOOL_ID,
			input: { url: "https://example.com/start?token=secret#ignored" },
			surface: "ai_node_tool_call" as const,
			tool_invocation_id: "tool_invocation_web_fetch",
			operation_id: "operation_web_fetch",
			provenance: { actor_id: "actor_web", model_call_id: "model_web" },
			effectivePolicy: createCaptainEffectivePolicy(),
		};

		const first = await service.execute(invocation);
		const second = await service.execute(invocation);

		expect(first.result).toMatchObject({
			ok: true,
			summary: expect.stringContaining("www.example.org"),
			modelText: "Hello\nWorld & friends.",
			structured: {
				kind: "web.fetch",
				source_id: "source_1",
				requested_url: "https://example.com/start?token=secret",
				final_url: "https://www.example.org/article",
				status_code: 200,
				media_type: "text/html",
				title: "Example article",
				decoded_bytes: Buffer.byteLength(html),
				duration_ms: 48,
				redirects: [
					{
						status_code: 302,
						from_url: "https://example.com/start?token=secret",
						to_url: "https://www.example.org/article",
					},
				],
				fetched_at: "2026-08-26T01:02:03.000Z",
			},
		});
		expect(second.result).toEqual(first.result);
		expect(dnsHosts).toEqual(["example.com", "www.example.org"]);
		expect(requests).toEqual([
			"https://example.com/start?token=secret",
			"https://www.example.org/article",
		]);
		expect(closes).toBe(2);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]?.payload).toMatchObject({
			policy_evidence: {
				action: {
					kind: "web",
					operation: "fetch",
					url_host: "example.com",
					url_path: "/start",
				},
			},
		});
		const startedPayload = persistence.events[0]?.payload;
		if (!startedPayload || typeof startedPayload !== "object") {
			throw new Error("Expected durable Web fetch start payload.");
		}
		expect(
			JSON.stringify(
				(startedPayload as Record<string, unknown>).policy_evidence,
			),
		).not.toContain("token=secret");
	});

	it.each([
		"10.0.0.1",
		"127.0.0.1",
		"169.254.169.254",
		"192.168.1.1",
		"::1",
		"fc00::1",
		"fe80::1",
	])("rejects DNS answer %s before opening a transport", async (address) => {
		let transportCalls = 0;
		const handler = createWebFetchToolHandler({
			dnsResolver: staticResolver([
				{ address, family: address.includes(":") ? 6 : 4 },
			]),
			transport: {
				async request() {
					transportCalls += 1;
					throw new Error("transport must not run");
				},
			},
		});
		const result = await invokeDirect(handler, "https://example.com/");
		expect(result).toMatchObject({
			ok: false,
			error: { code: "web_private_address_denied" },
		});
		expect(transportCalls).toBe(0);
	});

	it("rejects a mixed public/private DNS answer and a mismatched connected peer", async () => {
		let transportCalls = 0;
		const mixed = createWebFetchToolHandler({
			dnsResolver: staticResolver([
				EXAMPLE_ADDRESS,
				{ address: "127.0.0.1", family: 4 },
			]),
			transport: {
				async request() {
					transportCalls += 1;
					throw new Error("transport must not run");
				},
			},
		});
		expect(await invokeDirect(mixed, "https://example.com/")).toMatchObject({
			ok: false,
			error: { code: "web_private_address_denied" },
		});
		expect(transportCalls).toBe(0);

		const specialPurposeMixed = createWebFetchToolHandler({
			dnsResolver: staticResolver([
				EXAMPLE_ADDRESS,
				{ address: "5f00::1", family: 6 },
			]),
			transport: {
				async request() {
					transportCalls += 1;
					throw new Error("transport must not run");
				},
			},
		});
		expect(
			await invokeDirect(specialPurposeMixed, "https://example.com/"),
		).toMatchObject(
			{
				ok: false,
				error: { code: "web_private_address_denied" },
			},
		);
		expect(transportCalls).toBe(0);

		const localTranslationMixed = createWebFetchToolHandler({
			dnsResolver: staticResolver([
				EXAMPLE_ADDRESS,
				{ address: "64:ff9b:1::1", family: 6 },
			]),
			transport: {
				async request() {
					transportCalls += 1;
					throw new Error("transport must not run");
				},
			},
		});
		expect(
			await invokeDirect(localTranslationMixed, "https://example.com/"),
		).toMatchObject({
			ok: false,
			error: { code: "web_private_address_denied" },
		});
		expect(transportCalls).toBe(0);

		const mismatch = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: staticTransport(
				response({
					statusCode: 200,
					peerAddress: OTHER_ADDRESS.address,
					headers: { "content-type": ["text/plain"] },
					body: "must not be read",
				}),
			),
		});
		expect(await invokeDirect(mismatch, "https://example.com/")).toMatchObject({
			ok: false,
			error: { code: "web_peer_address_mismatch" },
		});
	});

	it("revalidates Web policy and scheme at every redirect hop", async () => {
		const requestedHosts: string[] = [];
		const handler = createWebFetchToolHandler({
			dnsResolver: {
				async resolve(hostname) {
					requestedHosts.push(hostname);
					return [EXAMPLE_ADDRESS];
				},
			},
			transport: staticTransport(
				response({
					statusCode: 302,
					peerAddress: EXAMPLE_ADDRESS.address,
					headers: { location: ["https://other.test/private"] },
				}),
			),
		});
		const policy = createCaptainEffectivePolicy({
			id: "policy_web_example_only",
			web: { fetch: "allow", domains: { allow: ["example.com"] } },
		});
		const denied = await invokeDirect(handler, "https://example.com/", policy);
		expect(denied).toMatchObject({
			ok: false,
			error: { code: "web_domain_denied" },
		});
		expect(requestedHosts).toEqual(["example.com"]);

		const downgrade = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: staticTransport(
				response({
					statusCode: 302,
					peerAddress: EXAMPLE_ADDRESS.address,
					headers: { location: ["http://example.com/plain"] },
				}),
			),
		});
		expect(await invokeDirect(downgrade, "https://example.com/")).toMatchObject(
			{
				ok: false,
				error: { code: "web_url_scheme_denied" },
			},
		);
	});

	it("cuts an oversized body at the wire and decoded limits and says how to read all of it", async () => {
		const oversizedWire = await invokeDirect(
			textHandler(
				{ "content-type": ["text/plain"] },
				Buffer.alloc(WEB_FETCH_MAX_WIRE_BYTES + 1, "a"),
			),
			"https://example.com/",
		);
		expect(oversizedWire).toMatchObject({
			ok: true,
			summary: expect.stringContaining("truncated"),
			modelText: expect.stringContaining(
				"download it into the workspace with shell.exec",
			),
			structured: {
				body_truncated: true,
				model_text_truncated: true,
				wire_bytes: WEB_FETCH_MAX_WIRE_BYTES,
			},
		});
		expect(Buffer.byteLength(oversizedWire.modelText ?? "")).toBeLessThanOrEqual(
			WEB_MODEL_TEXT_MAX_BYTES,
		);

		const decodedBomb = await invokeDirect(
			textHandler(
				{ "content-type": ["text/plain"], "content-encoding": ["gzip"] },
				gzipSync("a".repeat(WEB_FETCH_MAX_DECODED_BYTES * 4)),
			),
			"https://example.com/",
		);
		expect(decodedBomb).toMatchObject({
			ok: true,
			structured: {
				body_truncated: true,
				decoded_bytes: WEB_FETCH_MAX_DECODED_BYTES,
			},
		});

		// Incompressible text whose gzip is longer than the wire limit: the cut stream still decodes.
		const noisy = randomBytes(WEB_FETCH_MAX_WIRE_BYTES).toString("hex");
		const cutGzip = await invokeDirect(
			textHandler(
				{ "content-type": ["text/plain"], "content-encoding": ["gzip"] },
				gzipSync(noisy),
			),
			"https://example.com/",
		);
		expect(cutGzip).toMatchObject({
			ok: true,
			structured: { body_truncated: true, wire_bytes: WEB_FETCH_MAX_WIRE_BYTES },
		});
		expect(cutGzip.modelText?.startsWith(noisy.slice(0, 1000))).toBe(true);

		expect(decodedBomb.modelText).toContain(
			`longer than ${WEB_FETCH_MAX_DECODED_BYTES} bytes uncompressed`,
		);

		const cutBrotli = await invokeDirect(
			textHandler(
				{ "content-type": ["text/plain"], "content-encoding": ["br"] },
				brotliCompressSync(noisy),
			),
			"https://example.com/",
		);
		expect(cutBrotli).toMatchObject({
			ok: true,
			structured: { body_truncated: true, wire_bytes: WEB_FETCH_MAX_WIRE_BYTES },
		});
		expect(cutBrotli.modelText?.startsWith(noisy.slice(0, 1000))).toBe(true);
		expect(cutBrotli.modelText).toContain(
			`The download stopped after ${WEB_FETCH_MAX_WIRE_BYTES} bytes`,
		);

		// A complete-looking response whose gzip stream ends early is kept as far as it decodes.
		const fullGzip = gzipSync("x".repeat(100_000) + noisy.slice(0, 200_000));
		const earlyEnd = await invokeDirect(
			textHandler(
				{ "content-type": ["text/plain"], "content-encoding": ["gzip"] },
				fullGzip.subarray(0, Math.floor(fullGzip.byteLength / 2)),
			),
			"https://example.com/",
		);
		expect(earlyEnd).toMatchObject({
			ok: true,
			structured: { body_truncated: true },
		});
		expect(earlyEnd.modelText).toContain("compressed data ended early");

		const shortPage = await invokeDirect(
			textHandler({ "content-type": ["text/plain"] }, "short page"),
			"https://example.com/",
		);
		expect(shortPage).toMatchObject({
			ok: true,
			modelText: "short page",
			structured: { body_truncated: false, model_text_truncated: false },
		});
	});

	it("reads every text type and declared or legacy character sets", async () => {
		const header = await invokeDirect(
			textHandler(
				{ "content-type": ["text/x-c; charset=us-ascii"] },
				"static const int Default_Cdf[2] = { 1, 2 };",
			),
			"https://example.com/all_tables.h",
		);
		expect(header).toMatchObject({
			ok: true,
			modelText: "static const int Default_Cdf[2] = { 1, 2 };",
			structured: { media_type: "text/x-c" },
		});

		const xml = await invokeDirect(
			textHandler({ "content-type": ["application/atom+xml"] }, "<feed/>"),
			"https://example.com/feed",
		);
		expect(xml).toMatchObject({ ok: true, modelText: "<feed/>" });

		const latin1 = await invokeDirect(
			textHandler(
				{ "content-type": ["text/plain; charset=ISO-8859-1"] },
				Uint8Array.from([0x63, 0x61, 0x66, 0xe9]),
			),
			"https://example.com/",
		);
		expect(latin1).toMatchObject({
			ok: true,
			modelText: "café",
			structured: { charset: "windows-1252" },
		});

		const metaDeclared = await invokeDirect(
			textHandler(
				{ "content-type": ["text/html"] },
				Buffer.concat([
					Buffer.from('<html><head><meta charset="gbk"></head><body>'),
					Buffer.from([0xa4, 0xa2, 0xa4, 0xa4]),
					Buffer.from("</body></html>"),
				]),
			),
			"https://example.com/",
		);
		expect(metaDeclared).toMatchObject({
			ok: true,
			modelText: "あい",
			structured: { charset: "gbk" },
		});

		const undeclared = await invokeDirect(
			textHandler(
				{ "content-type": ["text/plain"] },
				Uint8Array.from([0x6e, 0x61, 0xef, 0x76, 0x65]),
			),
			"https://example.com/",
		);
		expect(undeclared).toMatchObject({
			ok: true,
			modelText: "naïve",
			structured: { charset: "windows-1252" },
		});

		const utf16 = await invokeDirect(
			textHandler(
				{ "content-type": ["text/plain"] },
				Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("wide text", "utf16le")]),
			),
			"https://example.com/",
		);
		expect(utf16).toMatchObject({
			ok: true,
			modelText: "wide text",
			structured: { charset: "utf-16le" },
		});

		const controls = await invokeDirect(
			textHandler({ "content-type": ["text/plain"] }, Buffer.alloc(20_000, 0)),
			"https://example.com/",
		);
		expect(controls).toMatchObject({ ok: true, modelText: "" });

		const unknownCharset = await invokeDirect(
			textHandler({ "content-type": ["text/plain; charset=x-unknown"] }, "x"),
			"https://example.com/",
		);
		expect(unknownCharset).toMatchObject({
			ok: false,
			error: { code: "web_charset_denied" },
		});
	});

	it("refuses binary types and HTTP errors with the next step in the message", async () => {
		const pdf = await invokeDirect(
			textHandler({ "content-type": ["application/pdf"] }, "%PDF-1.7"),
			"https://example.com/spec.pdf",
		);
		expect(pdf).toMatchObject({
			ok: false,
			error: {
				code: "web_media_type_denied",
				message: expect.stringContaining("curl -L -o <path> <url>"),
			},
		});

		const missing = await invokeDirect(
			createWebFetchToolHandler({
				dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
				transport: staticTransport(
					response({
						statusCode: 404,
						peerAddress: EXAMPLE_ADDRESS.address,
						headers: { "content-type": ["text/html"] },
					}),
				),
			}),
			"https://example.com/old",
		);
		expect(missing).toMatchObject({
			ok: false,
			error: {
				code: "web_http_status",
				message: expect.stringContaining("search for its current URL"),
			},
		});
	});

	it("connects to IPv4 first and moves to the next address when one cannot be reached", async () => {
		const ipv6: WebDnsAddress = { address: "2606:2800:220:1::1", family: 6 };
		const attempted: string[] = [];
		const handler = createWebFetchToolHandler({
			dnsResolver: staticResolver([ipv6, OTHER_ADDRESS, EXAMPLE_ADDRESS]),
			transport: {
				async request(input) {
					attempted.push(input.address.address);
					if (input.address.address === OTHER_ADDRESS.address) {
						throw unreachable("web_connect_failed");
					}
					return response({
						statusCode: 200,
						peerAddress: input.address.address,
						headers: { "content-type": ["text/plain"] },
						body: "reached",
					});
				},
			},
		});
		expect(await invokeDirect(handler, "https://example.com/")).toMatchObject({
			ok: true,
			modelText: "reached",
		});
		expect(attempted).toEqual([OTHER_ADDRESS.address, EXAMPLE_ADDRESS.address]);

		let singleAttempts = 0;
		const single = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: {
				async request(input) {
					singleAttempts += 1;
					if (singleAttempts === 1) {
						throw unreachable("web_connect_timeout");
					}
					return response({
						statusCode: 200,
						peerAddress: input.address.address,
						headers: { "content-type": ["text/plain"] },
						body: "second try",
					});
				},
			},
		});
		expect(await invokeDirect(single, "https://example.com/")).toMatchObject({
			ok: true,
			modelText: "second try",
		});
		expect(singleAttempts).toBe(2);

		let refusedAttempts = 0;
		const httpError = createWebFetchToolHandler({
			dnsResolver: staticResolver([OTHER_ADDRESS, EXAMPLE_ADDRESS]),
			transport: {
				async request(input) {
					refusedAttempts += 1;
					return response({
						statusCode: 503,
						peerAddress: input.address.address,
						headers: { "content-type": ["text/plain"] },
					});
				},
			},
		});
		expect(await invokeDirect(httpError, "https://example.com/")).toMatchObject({
			ok: false,
			error: { code: "web_http_status" },
		});
		expect(refusedAttempts).toBe(1);

		// Four IPv4 addresses and one IPv6, all refusing: the first three IPv4 addresses are tried.
		const everyAttempt: string[] = [];
		const allDown = createWebFetchToolHandler({
			dnsResolver: staticResolver([
				ipv6,
				{ address: "8.8.4.4", family: 4 },
				{ address: "9.9.9.9", family: 4 },
				{ address: "1.0.0.1", family: 4 },
				{ address: "208.67.222.222", family: 4 },
			]),
			transport: {
				async request(input) {
					everyAttempt.push(input.address.address);
					throw unreachable("web_connect_failed");
				},
			},
		});
		expect(await invokeDirect(allDown, "https://example.com/")).toMatchObject({
			ok: false,
			error: {
				code: "web_connect_failed",
				message: expect.stringContaining("could not be reached now"),
			},
		});
		expect(everyAttempt).toEqual(["8.8.4.4", "9.9.9.9", "1.0.0.1"]);

		// An IPv6-only host is tried twice; a failure that is not about reaching the address is not retried.
		const ipv6Attempts: string[] = [];
		const ipv6Only = createWebFetchToolHandler({
			dnsResolver: staticResolver([ipv6]),
			transport: {
				async request(input) {
					ipv6Attempts.push(input.address.address);
					throw unreachable("web_connect_failed");
				},
			},
		});
		expect(await invokeDirect(ipv6Only, "https://example.com/")).toMatchObject({
			ok: false,
		});
		expect(ipv6Attempts).toEqual([ipv6.address, ipv6.address]);

		let slowAttempts = 0;
		const slow = createWebFetchToolHandler({
			dnsResolver: staticResolver([OTHER_ADDRESS, EXAMPLE_ADDRESS]),
			transport: {
				async request() {
					slowAttempts += 1;
					throw new WebToolExecutionError({
						code: "web_headers_timeout",
						message: "Web fetch response headers timed out.",
						retryable: true,
					});
				},
			},
		});
		expect(await invokeDirect(slow, "https://example.com/")).toMatchObject({
			ok: false,
			error: {
				code: "web_headers_timeout",
				message: expect.stringContaining("did not answer within the time limit"),
			},
		});
		expect(slowAttempts).toBe(1);
	});

	it("rejects attachments and invalid UTF-8 before durable normalization", async () => {
		const attachment = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: staticTransport(
				response({
					statusCode: 200,
					peerAddress: EXAMPLE_ADDRESS.address,
					headers: {
						"content-type": ["text/plain"],
						"content-disposition": ["attachment; filename=secret.txt"],
					},
					body: "not accepted",
				}),
			),
		});
		expect(
			await invokeDirect(attachment, "https://example.com/"),
		).toMatchObject({
			ok: false,
			error: { code: "web_attachment_denied" },
		});

		const invalidUtf8 = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: staticTransport(
				response({
					statusCode: 200,
					peerAddress: EXAMPLE_ADDRESS.address,
					headers: { "content-type": ["text/plain; charset=utf-8"] },
					body: Uint8Array.from([0xc3, 0x28]),
				}),
			),
		});
		expect(
			await invokeDirect(invalidUtf8, "https://example.com/"),
		).toMatchObject({
			ok: false,
			error: { code: "web_text_invalid" },
		});
	});

	it("closes blocked work and returns the normalized cancellation outcome", async () => {
		const cancellation = createToolCancellationController();
		let entered: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const handler = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: {
				request() {
					entered?.();
					return new Promise(() => undefined);
				},
			},
		});
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([handler]),
			persistence,
		});
		const execution = service.execute({
			tool_id: WEB_FETCH_TOOL_ID,
			input: { url: "https://example.com/" },
			surface: "test",
			tool_invocation_id: "tool_invocation_web_fetch_cancel",
			operation_id: "operation_web_fetch_cancel",
			provenance: {},
			cancellation,
		});
		await started;
		cancellation.abort("cancelled");

		expect((await execution).result).toMatchObject({
			ok: false,
			error: { code: "cancelled" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.cancelled",
		]);
	});

	it("enforces the DNS and total fetch deadlines", async () => {
		vi.useFakeTimers();
		let dnsAbortObserved = false;
		let dnsEntered: (() => void) | undefined;
		const dnsStarted = new Promise<void>((resolve) => {
			dnsEntered = resolve;
		});
		const dnsBlocked = createWebFetchToolHandler({
			dnsResolver: {
				resolve(ignoredHostname, context) {
					dnsEntered?.();
					return new Promise((_, reject) => {
						context.signal.addEventListener(
							"abort",
							() => {
								dnsAbortObserved = true;
								reject(new Error("fake DNS timeout"));
							},
							{ once: true },
						);
					});
				},
			},
			transport: {
				async request() {
					throw new Error("transport must not run");
				},
			},
		});
		const dnsExecution = invokeDirect(dnsBlocked, "https://example.com/");
		await dnsStarted;
		await vi.advanceTimersByTimeAsync(
			WEB_FETCH_DNS_TIMEOUT_MS * WEB_FETCH_DNS_ATTEMPTS,
		);
		expect(await dnsExecution).toMatchObject({
			ok: false,
			error: { code: "web_dns_timeout" },
		});
		expect(dnsAbortObserved).toBe(true);

		let dnsCalls = 0;
		const dnsSlowOnce = createWebFetchToolHandler({
			dnsResolver: {
				resolve() {
					dnsCalls += 1;
					return dnsCalls === 1
						? new Promise(() => undefined)
						: Promise.resolve([EXAMPLE_ADDRESS]);
				},
			},
			transport: staticTransport(
				response({
					statusCode: 200,
					peerAddress: EXAMPLE_ADDRESS.address,
					headers: { "content-type": ["text/plain"] },
					body: "resolved on the second lookup",
				}),
			),
		});
		const retried = invokeDirect(dnsSlowOnce, "https://example.com/");
		await vi.advanceTimersByTimeAsync(WEB_FETCH_DNS_TIMEOUT_MS);
		expect(await retried).toMatchObject({
			ok: true,
			modelText: "resolved on the second lookup",
		});
		expect(dnsCalls).toBe(2);

		let requestEntered: (() => void) | undefined;
		const requestStarted = new Promise<void>((resolve) => {
			requestEntered = resolve;
		});
		const requestBlocked = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: {
				request(input) {
					requestEntered?.();
					return new Promise(() => {
						input.signal.addEventListener(
							"abort",
							() => undefined,
							{ once: true },
						);
					});
				},
			},
		});
		const requestExecution = invokeDirect(
			requestBlocked,
			"https://example.com/",
		);
		await requestStarted;
		await vi.advanceTimersByTimeAsync(WEB_FETCH_TOTAL_TIMEOUT_MS);
		expect(await requestExecution).toMatchObject({
			ok: false,
			error: { code: "web_timeout" },
		});
	});

	it("hard-bounds a response body iterator that ignores abort", async () => {
		vi.useFakeTimers();
		let bodyEntered: (() => void) | undefined;
		const bodyStarted = new Promise<void>((resolve) => {
			bodyEntered = resolve;
		});
		let iteratorReturnCalls = 0;
		let responseCloseCalls = 0;
		const body: AsyncIterable<Uint8Array> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						bodyEntered?.();
						return new Promise<IteratorResult<Uint8Array>>(() => undefined);
					},
					return() {
						iteratorReturnCalls += 1;
						return Promise.resolve({ done: true, value: undefined });
					},
				};
			},
		};
		const handler = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: staticTransport({
				statusCode: 200,
				peerAddress: EXAMPLE_ADDRESS.address,
				headers: { "content-type": ["text/plain; charset=utf-8"] },
				body,
				close: () => {
					responseCloseCalls += 1;
				},
			}),
		});
		const execution = invokeDirect(handler, "https://example.com/");
		await bodyStarted;
		await vi.advanceTimersByTimeAsync(WEB_FETCH_TOTAL_TIMEOUT_MS);

		expect(await execution).toMatchObject({
			ok: false,
			error: { code: "web_timeout" },
		});
		expect(iteratorReturnCalls).toBe(1);
		expect(responseCloseCalls).toBe(1);
	});
});

function unreachable(code: "web_connect_failed" | "web_connect_timeout") {
	return new WebToolExecutionError({
		code,
		message: "Web fetch connection failed.",
		retryable: true,
		detail: { phase: "connect", cause: "ECONNREFUSED" },
	});
}

function textHandler(
	headers: Record<string, readonly string[]>,
	body: string | Uint8Array,
) {
	return createWebFetchToolHandler({
		dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
		transport: staticTransport(
			response({
				statusCode: 200,
				peerAddress: EXAMPLE_ADDRESS.address,
				headers,
				body,
			}),
		),
	});
}

function staticResolver(addresses: readonly WebDnsAddress[]): WebDnsResolver {
	return {
		async resolve() {
			return addresses;
		},
	};
}

function staticTransport(value: WebHttpsResponse): WebHttpsTransport {
	return {
		async request() {
			return value;
		},
	};
}

function response(input: {
	statusCode: number;
	peerAddress: string;
	headers: Record<string, readonly string[]>;
	body?: string | Uint8Array;
	beforeBody?: () => void;
	onClose?: () => void;
}): WebHttpsResponse {
	const bytes =
		typeof input.body === "string"
			? Buffer.from(input.body)
			: (input.body ?? new Uint8Array());
	return {
		statusCode: input.statusCode,
		peerAddress: input.peerAddress,
		headers: input.headers,
		body: (async function* () {
			input.beforeBody?.();
			yield bytes;
		})(),
		close: input.onClose ?? (() => {}),
	};
}

async function invokeDirect(
	handler: ReturnType<typeof createWebFetchToolHandler>,
	url: string,
	effectivePolicy?: ReturnType<typeof createCaptainEffectivePolicy>,
	cancellation?: ToolExecutionContext["cancellation"],
) {
	const context: ToolExecutionContext = {
		tool_invocation_id: "tool_invocation_web_fetch_direct",
		operation_id: "operation_web_fetch_direct",
		surface: "test",
		provenance: {},
		effectivePolicy,
		cancellation,
	};
	const validated = await handler.validate?.({ url }, context);
	if (!validated) throw new Error("Expected validated fetch input.");
	return handler.execute(validated, context);
}

describe("Web fetch abort compatibility pins", () => {
	const reasons = ["cancelled", "interrupted"] as const;
	const causes = [...reasons, "total-timeout"] as const;
	type Cause = typeof causes[number];
	const end = { done: true, value: undefined } as const;
	afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

	function deferred<T>() {
		let resolve!: (value: T) => void;
		let reject!: (error: unknown) => void;
		const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
		return { promise, resolve, reject };
	}
	function expected(cause: Cause) {
		if (cause === "total-timeout") {
			const message = "Web fetch exceeded its bounded execution time. The site did not answer within the time limit; try once more, otherwise use another source or download the page with shell.exec (curl -L -o <path> <url>).";
			return { ok: false, summary: message, error: { code: "web_timeout", message, retryable: true, detail_json: { operation: "fetch" } } };
		}
		const message = cause === "cancelled" ? "Web fetch was cancelled." : "Web fetch was interrupted.";
		return { ok: false, summary: message, error: { code: cause, message, retryable: false } };
	}
	function rig(input: Parameters<typeof createWebFetchToolHandler>[0] = {}) {
		const cancellation = createToolCancellationController();
		const persistence = createInMemoryToolInvocationPersistence();
		const handler = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS, OTHER_ADDRESS]),
			transport: staticTransport(response({ statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: { "content-type": ["text/plain"] }, body: "ok" })),
			monotonicNow: () => 100,
			...input,
		});
		const service = createToolInvocationService({ registry: createToolRegistry([handler]), persistence, now: () => "2026-11-13T00:00:00.000Z" });
		return {
			cancellation, persistence, handler,
			execute: () => service.execute({
				tool_id: WEB_FETCH_TOOL_ID, input: { url: "https://example.com/" },
				surface: "test", provenance: {}, cancellation,
				tool_invocation_id: "fetch_abort_pin", operation_id: "fetch_abort_pin",
			}),
		};
	}
	async function settled<T>(promise: T | Promise<T>): Promise<T> {
		let complete = false;
		let value!: T;
		let failure: unknown;
		Promise.resolve(promise).then(v => { complete = true; value = v; }, e => { complete = true; failure = e; });
		await vi.advanceTimersByTimeAsync(0);
		expect(complete, "hard abort boundary must settle without cooperative work").toBe(true);
		if (failure) throw failure;
		return value;
	}
	function terminal(test: ReturnType<typeof rig>, result: unknown, target: unknown) {
		expect(result).toStrictEqual(target);
		const events = test.persistence.events.filter(event => event.event_type !== "tools.tool_invocation.started");
		expect(events).toHaveLength(1);
		expect(events[0]?.result).toStrictEqual(target);
	}
	async function abort(test: ReturnType<typeof rig>, cause: Cause) {
		if (cause === "total-timeout") await vi.advanceTimersByTimeAsync(30_000);
		else test.cancellation.abort(cause);
	}

	it.each(reasons)("pins fetch pre-admission cancellation without starting DNS (%s)", async reason => {
		vi.useFakeTimers();
		const resolve = vi.fn(async () => [EXAMPLE_ADDRESS]);
		const request = vi.fn(async () => response({ statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: {} }));
		const test = rig({ dnsResolver: { resolve }, transport: { request } });
		try {
			test.cancellation.abort(reason);
			const execution = await settled(test.execute());
			const message = reason === "cancelled" ? "Tool invocation cancelled before execution." : "Tool invocation interrupted before execution.";
			terminal(test, execution.result, { ok: false, summary: message, error: { code: reason, message, retryable: false } });
			expect(resolve).not.toHaveBeenCalled();
			expect(request).not.toHaveBeenCalled();
		} finally { vi.clearAllTimers(); }
	});

	it.each(reasons)("pins fetch handler pre-abort without starting DNS (%s)", async reason => {
		vi.useFakeTimers();
		const resolve = vi.fn(async () => [EXAMPLE_ADDRESS]);
		const request = vi.fn(async () => response({ statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: {} }));
		const test = rig({ dnsResolver: { resolve }, transport: { request } });
		try {
			test.cancellation.abort(reason);
			const target = expected(reason);
			expect(await settled(invokeDirect(test.handler, "https://example.com/", undefined, test.cancellation))).toStrictEqual({
				...target, error: { ...target.error, detail_json: undefined },
			});
			expect(resolve).not.toHaveBeenCalled();
			expect(request).not.toHaveBeenCalled();
		} finally { vi.clearAllTimers(); }
	});

	it.each(reasons)("pins fetch cancellation during DNS (%s)", async reason => {
		vi.useFakeTimers();
		const entered = deferred<void>();
		const work = deferred<readonly WebDnsAddress[]>();
		let signal!: AbortSignal;
		const resolve = vi.fn<WebDnsResolver["resolve"]>((ignoredHost, context) => { signal = context.signal; entered.resolve(); return work.promise; });
		const request = vi.fn();
		const test = rig({ dnsResolver: { resolve }, transport: { request } });
		try {
			const execution = test.execute();
			await entered.promise;
			test.cancellation.abort(reason);
			const result = await settled(execution);
			terminal(test, result.result, expected(reason));
			expect(signal.aborted).toBe(true);
			expect(resolve).toHaveBeenCalledTimes(1);
			expect(request).not.toHaveBeenCalled();
			work.resolve([EXAMPLE_ADDRESS]);
			await vi.advanceTimersByTimeAsync(0);
			terminal(test, result.result, expected(reason));
			expect(request).not.toHaveBeenCalled();
		} finally { work.resolve([EXAMPLE_ADDRESS]); vi.clearAllTimers(); }
	});

	it("pins exhausted DNS deadlines as a complete tool result", async () => {
		vi.useFakeTimers();
		const entered = [deferred<void>(), deferred<void>()];
		const work = [deferred<readonly WebDnsAddress[]>(), deferred<readonly WebDnsAddress[]>()];
		const signals: AbortSignal[] = [];
		const resolve = vi.fn<WebDnsResolver["resolve"]>((ignoredHost, context) => {
			const index = signals.length;
			signals.push(context.signal);
			entered[index]!.resolve();
			return work[index]!.promise;
		});
		const request = vi.fn();
		const test = rig({ dnsResolver: { resolve }, transport: { request } });
		try {
			const execution = test.execute();
			await entered[0]!.promise;
			await vi.advanceTimersByTimeAsync(5_000);
			await entered[1]!.promise;
			await vi.advanceTimersByTimeAsync(5_000);
			const result = await settled(execution);
			const message = "Web fetch DNS lookup timed out. The site could not be reached now; try again later or use another source.";
			const target = { ok: false, summary: message, error: { code: "web_dns_timeout", message, retryable: true } };
			terminal(test, result.result, target);
			expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
			expect(resolve).toHaveBeenCalledTimes(2);
			for (const late of work) late.resolve([EXAMPLE_ADDRESS]);
			await vi.advanceTimersByTimeAsync(0);
			expect(request).not.toHaveBeenCalled();
			terminal(test, result.result, target);
		} finally { for (const late of work) late.resolve([EXAMPLE_ADDRESS]); vi.clearAllTimers(); }
	});

	it.each(reasons)("pins fetch cancellation between DNS and request (%s)", async reason => {
		vi.useFakeTimers();
		const request = vi.fn();
		const resolve = vi.fn(async () => { test.cancellation.abort(reason); return [EXAMPLE_ADDRESS]; });
		const test = rig({ dnsResolver: { resolve }, transport: { request } });
		try {
			terminal(test, (await settled(test.execute())).result, expected(reason));
			expect(resolve).toHaveBeenCalledTimes(1);
			expect(request).not.toHaveBeenCalled();
		} finally { vi.clearAllTimers(); }
	});

	for (const phase of ["connection", "headers"] as const) {
		it.each(reasons)("pins fetch cancellation during " + phase + " (%s)", async reason => {
			vi.useFakeTimers();
			const entered = deferred<void>();
			const work = deferred<WebHttpsResponse>();
			const phases: string[] = [];
			let signal!: AbortSignal;
			const request = vi.fn<WebHttpsTransport["request"]>(input => {
				signal = input.signal;
				phases.push(phase === "connection" ? "connecting" : "connected", phase);
				entered.resolve();
				return work.promise;
			});
			const test = rig({ transport: { request } });
			try {
				const execution = test.execute();
				await entered.promise;
				test.cancellation.abort(reason);
				terminal(test, (await settled(execution)).result, expected(reason));
				expect(signal.aborted).toBe(true);
				expect(request).toHaveBeenCalledTimes(1);
				expect(phases).toEqual([phase === "connection" ? "connecting" : "connected", phase]);
			} finally {
				work.resolve(response({ statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: {} }));
				vi.clearAllTimers();
			}
		});

		it.each(causes)("closes a late " + phase + " response after abort (%s)", async cause => {
			vi.useFakeTimers();
			const entered = deferred<void>();
			const work = deferred<WebHttpsResponse>();
			let signal!: AbortSignal;
			const request = vi.fn<WebHttpsTransport["request"]>(input => { signal = input.signal; entered.resolve(); return work.promise; });
			const next = vi.fn(async () => end);
			const iteratorReturn = vi.fn(async () => end);
			const iterator = vi.fn(() => ({ next, return: iteratorReturn }));
			const close = vi.fn();
			const test = rig({ transport: { request } });
			try {
				const execution = test.execute();
				await entered.promise;
				await abort(test, cause);
				const result = await settled(execution);
				terminal(test, result.result, expected(cause));
				expect(signal.aborted).toBe(true);
				expect(close).not.toHaveBeenCalled();
				work.resolve({
					statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address,
					headers: { "content-type": ["text/plain"] },
					body: { [Symbol.asyncIterator]: iterator }, close,
				});
				// A single fake-clock turn is a bounded cleanup observation, not a polling loop.
				await vi.advanceTimersByTimeAsync(0);
				expect(close).toHaveBeenCalledTimes(1);
				expect(iterator).not.toHaveBeenCalled();
				expect(next).not.toHaveBeenCalled();
				expect(iteratorReturn).not.toHaveBeenCalled();
				expect(request).toHaveBeenCalledTimes(1);
				terminal(test, result.result, expected(cause));
			} finally {
				work.resolve(response({ statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: {} }));
				vi.clearAllTimers();
			}
		});
	}

	it.each(reasons)("pins fetch cancellation at the headers phase boundary (%s)", async reason => {
		vi.useFakeTimers();
		const work = deferred<WebHttpsResponse>();
		const stages: string[] = [];
		let signal!: AbortSignal;
		const request = vi.fn<WebHttpsTransport["request"]>(input => {
			signal = input.signal;
			stages.push("connected");
			test.cancellation.abort(reason);
			return work.promise;
		});
		const test = rig({ transport: { request } });
		try {
			terminal(test, (await settled(test.execute())).result, expected(reason));
			expect(stages).toEqual(["connected"]);
			expect(signal.aborted).toBe(true);
			expect(request).toHaveBeenCalledTimes(1);
		} finally {
			work.resolve(response({ statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: {} }));
			vi.clearAllTimers();
		}
	});

	it.each(["connect", "headers"] as const)("pins exhausted %s deadlines as a complete tool result", async phase => {
		vi.useFakeTimers();
		const entered = [deferred<void>(), deferred<void>()];
		let calls = 0;
		const pending: Array<ReturnType<typeof deferred<WebHttpsResponse>>> = [];
		const request = vi.fn<WebHttpsTransport["request"]>(input => {
			const current = calls++;
			entered[current]!.resolve();
			const work = deferred<WebHttpsResponse>();
			pending.push(work);
			const delay = phase === "connect" ? input.connectTimeoutMs : input.headersTimeoutMs;
			expect(delay).toBe(phase === "connect" ? 8_000 : 15_000);
			setTimeout(() => work.reject(new WebToolExecutionError({
				code: phase === "connect" ? "web_connect_timeout" : "web_headers_timeout",
				message: phase === "connect" ? "Web fetch connection timed out." : "Web fetch response headers timed out.",
				retryable: true,
				...(phase === "connect" ? { detail: { phase: "connect" } } : {}),
			})), delay);
			return work.promise;
		});
		const test = rig({
			dnsResolver: staticResolver(phase === "connect" ? [EXAMPLE_ADDRESS] : [EXAMPLE_ADDRESS, OTHER_ADDRESS]),
			transport: { request },
		});
		try {
			const execution = test.execute();
			await entered[0]!.promise;
			await vi.advanceTimersByTimeAsync(phase === "connect" ? 8_000 : 15_000);
			if (phase === "connect") {
				await entered[1]!.promise;
				await vi.advanceTimersByTimeAsync(8_000);
			}
			const message = phase === "connect"
				? "Web fetch connection timed out. The site could not be reached now; try again later or use another source."
				: "Web fetch response headers timed out. The site did not answer within the time limit; try once more, otherwise use another source or download the page with shell.exec (curl -L -o <path> <url>).";
			terminal(test, (await settled(execution)).result, {
				ok: false, summary: message, error: {
					code: phase === "connect" ? "web_connect_timeout" : "web_headers_timeout", message, retryable: true,
					...(phase === "connect" ? { detail_json: { phase: "connect" } } : {}),
				},
			});
			expect(request).toHaveBeenCalledTimes(phase === "connect" ? 2 : 1);
		} finally {
			for (const work of pending) work.resolve(response({ statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: {} }));
			vi.clearAllTimers();
		}
	});

	for (const beforeNext of [true, false]) {
		const variants = beforeNext ? reasons : causes;
		it.each(variants)("pins fetch " + (beforeNext ? "pre-abort at body iteration" : "abort during pending body read") + " (%s)", async cause => {
			vi.useFakeTimers();
			const entered = deferred<void>();
			const work = deferred<IteratorResult<Uint8Array>>();
			let signal!: AbortSignal;
			const next = vi.fn(() => { entered.resolve(); return work.promise; });
			const iteratorReturn = vi.fn(async () => end);
			const iterator = vi.fn(() => {
				if (beforeNext && cause !== "total-timeout") test.cancellation.abort(cause);
				return { next, return: iteratorReturn };
			});
			const close = vi.fn();
			const request = vi.fn<WebHttpsTransport["request"]>(async input => {
				signal = input.signal;
				return { statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: { "content-type": ["text/plain"] }, body: { [Symbol.asyncIterator]: iterator }, close };
			});
			const test = rig({ transport: { request } });
			try {
				const execution = test.execute();
				if (!beforeNext) { await entered.promise; await abort(test, cause); }
				terminal(test, (await settled(execution)).result, expected(cause));
				expect(iterator).toHaveBeenCalledTimes(1);
				expect(next).toHaveBeenCalledTimes(beforeNext ? 0 : 1);
				expect(iteratorReturn).toHaveBeenCalledTimes(1);
				expect(close).toHaveBeenCalledTimes(1);
				expect(signal.aborted).toBe(true);
			} finally { work.resolve(end); vi.clearAllTimers(); }
		});
	}

	for (const completion of ["resolve", "reject"] as const) {
		it.each(causes)("ignores late body " + completion + " after abort (%s)", async cause => {
			vi.useFakeTimers();
			const entered = deferred<void>();
			const work = deferred<IteratorResult<Uint8Array>>();
			const next = vi.fn(() => { entered.resolve(); return work.promise; });
			const iteratorReturn = vi.fn(async () => end);
			const close = vi.fn();
			const test = rig({ transport: staticTransport({
				statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: { "content-type": ["text/plain"] },
				body: { [Symbol.asyncIterator]: () => ({ next, return: iteratorReturn }) }, close,
			}) });
			try {
				const execution = test.execute();
				await entered.promise;
				await abort(test, cause);
				const result = await settled(execution);
				terminal(test, result.result, expected(cause));
				if (completion === "resolve") work.resolve({ done: false, value: Buffer.from("late text") });
				else work.reject(new Error("late body failure"));
				await vi.advanceTimersByTimeAsync(0);
				expect(next).toHaveBeenCalledTimes(1);
				expect(iteratorReturn).toHaveBeenCalledTimes(1);
				expect(close).toHaveBeenCalledTimes(1);
				terminal(test, result.result, expected(cause));
			} finally { work.resolve(end); vi.clearAllTimers(); }
		});
	}

	for (const cleanup of ["fulfilled", "pending", "rejected", "throwing"] as const) {
		it.each(causes)("does not wait for " + cleanup + " iterator return after abort (%s)", async cause => {
			vi.useFakeTimers();
			const entered = deferred<void>();
			const work = deferred<IteratorResult<Uint8Array>>();
			const returning = deferred<IteratorResult<Uint8Array>>();
			const iteratorReturn = vi.fn(() => {
				if (cleanup === "throwing") throw new Error("return threw");
				if (cleanup === "rejected") return Promise.reject(new Error("return rejected"));
				return cleanup === "pending" ? returning.promise : Promise.resolve(end);
			});
			const next = vi.fn(() => { entered.resolve(); return work.promise; });
			const close = vi.fn();
			const test = rig({ transport: staticTransport({
				statusCode: 200, peerAddress: EXAMPLE_ADDRESS.address, headers: { "content-type": ["text/plain"] },
				body: { [Symbol.asyncIterator]: () => ({ next, return: iteratorReturn }) }, close,
			}) });
			try {
				const execution = test.execute();
				await entered.promise;
				await abort(test, cause);
				terminal(test, (await settled(execution)).result, expected(cause));
				expect(next).toHaveBeenCalledTimes(1);
				expect(iteratorReturn).toHaveBeenCalledTimes(1);
				expect(close).toHaveBeenCalledTimes(1);
			} finally { work.resolve(end); returning.resolve(end); vi.clearAllTimers(); }
		});
	}
});

describe("Web fetch truncation compatibility", () => {
	it.each([
		{ name: "ASCII", raw: "a".repeat(16_001), normalized: "a".repeat(16_001), prefix: "a".repeat(16_000) },
		{ name: "three-byte Unicode", raw: "あ".repeat(5_334), normalized: "あ".repeat(5_334), prefix: "あ".repeat(5_333) },
		{ name: "emoji", raw: "😀".repeat(4_001), normalized: "😀".repeat(4_001), prefix: "😀".repeat(4_000) },
		{ name: "CRLF", raw: "x\r\ny".repeat(5_334), normalized: "x\ny".repeat(5_334), prefix: "x\ny".repeat(5_333) + "x" },
		{ name: "lone high surrogate", raw: "a".repeat(15_998) + "&#55296;aaa", normalized: "a".repeat(15_998) + "\ud800aaa", prefix: "a".repeat(15_998) },
		{ name: "lone low surrogate", raw: "a".repeat(15_999) + "&#56320;aaa", normalized: "a".repeat(15_999) + "\udc00aaa", prefix: "a".repeat(15_999) },
		{ name: "adjacent surrogate pair", raw: "a".repeat(15_999) + "&#55296;&#56320;a", normalized: "a".repeat(15_999) + "\ud800\udc00a", prefix: "a".repeat(15_999) },
	])("pins structured text at the byte boundary: $name", async ({ raw, normalized, prefix }) => {
		const handler = createWebFetchToolHandler({
			dnsResolver: staticResolver([EXAMPLE_ADDRESS]),
			transport: staticTransport(response({
				statusCode: 200,
				peerAddress: EXAMPLE_ADDRESS.address,
				headers: { "content-type": ["text/html; charset=utf-8"] },
				body: "<p>" + raw + "</p>",
			})),
			monotonicNow: () => 123,
		});
		const result = await handler.execute({ url: "https://example.com/" }, {
			tool_invocation_id: "fetch_truncation",
			operation_id: "fetch_truncation",
			surface: "test",
			provenance: {},
			now: () => "2026-11-13T00:00:00.000Z",
		});
		expect(result.ok).toBe(true);
		expect(result.modelText).toBe(normalized);
		expect(result.structured).toMatchObject({
			text: prefix,
			text_truncated: true,
			model_text_truncated: false,
			body_truncated: false,
			duration_ms: 0,
			fetched_at: "2026-11-13T00:00:00.000Z",
		});
	});
});
