import { afterEach, describe, expect, it, vi } from "vitest";


import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import {
	WEB_SEARCH_TOOL_ID,
	WEB_SEARCH_TOTAL_TIMEOUT_MS,
	createOpenAiResponsesWebSearchBackend,
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
	createWebSearchToolHandler,
	type WebSearchBackend,
	type WebSearchBackendRequest,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

describe("tool:web.search", () => {
	afterEach(() => vi.useRealTimers());

	it("normalizes, deduplicates, policy-filters, bounds, and durably reuses search results", async () => {
		const requests: WebSearchBackendRequest[] = [];
		let backendCalls = 0;
		const backend: WebSearchBackend = {
			async search(request) {
				backendCalls += 1;
				requests.push(request);
				return {
					backend: "fake.search.backend.with.a.name.that.is.safe",
					results: [
						{
							url: "https://news.example.com/article#fragment",
							title: "  Example   headline ",
							snippet: "Useful\nsummary",
							publishedAt: "2026-08-25",
						},
						{
							url: "https://news.example.com/article",
							title: "duplicate",
						},
						{
							url: "https://blocked.example.com/private",
							title: "blocked",
						},
						{ url: "http://news.example.com/plain", title: "downgrade" },
						{ url: "https://127.0.0.1/private", title: "IP literal" },
					],
				};
			},
		};
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([createWebSearchToolHandler({ backend })]),
			persistence,
			now: () => "2026-08-26T02:03:04.000Z",
		});
		const effectivePolicy = createCaptainEffectivePolicy({
			id: "policy_search_example",
			web: {
				search: "allow",
				domains: {
					allow: ["*.example.com"],
					deny: ["blocked.example.com"],
				},
			},
		});
		const invocation = {
			tool_id: WEB_SEARCH_TOOL_ID,
			input: {
				query: "  current example topic  ",
				domains: ["news.example.com"],
				recency_days: 30,
				max_results: 3,
			},
			surface: "ai_node_tool_call" as const,
			tool_invocation_id: "tool_invocation_web_search",
			operation_id: "operation_web_search",
			provenance: { actor_id: "actor_web", model_call_id: "model_web" },
			effectivePolicy,
		};

		const first = await service.execute(invocation);
		const second = await service.execute(invocation);

		expect(first.result).toMatchObject({
			ok: true,
			modelText:
				"[source_1] Example headline\nhttps://news.example.com/article\nUseful summary\n2026-08-25",
			structured: {
				kind: "web.search",
				query: "current example topic",
				domains: ["news.example.com"],
				recency_days: 30,
				max_results: 3,
				result_count: 1,
				omitted_result_count: 4,
				duration_ms: expect.any(Number),
				results: [
					{
						source_id: "source_1",
						ordinal: 1,
						url: "https://news.example.com/article",
						domain: "news.example.com",
						title: "Example headline",
						snippet: "Useful summary",
						published_at: "2026-08-25",
					},
				],
				searched_at: "2026-08-26T02:03:04.000Z",
			},
		});
		expect(second.result).toEqual(first.result);
		expect(backendCalls).toBe(1);
		expect(requests[0]).toMatchObject({
			query: "current example topic",
			domains: ["news.example.com"],
			recencyDays: 30,
			maxResults: 3,
			domainPolicy: {
				allow: ["*.example.com"],
				deny: ["blocked.example.com"],
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});

	it("records an argument-level policy denial before calling the backend", async () => {
		let backendCalls = 0;
		const handler = createWebSearchToolHandler({
			backend: {
				async search() {
					backendCalls += 1;
					return { backend: "unreachable", results: [] };
				},
			},
		});
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([handler]),
			persistence,
		});
		const result = await service.execute({
			tool_id: WEB_SEARCH_TOOL_ID,
			input: { query: "policy test", domains: ["other.test"] },
			surface: "ai_node_tool_call",
			provenance: {},
			effectivePolicy: createCaptainEffectivePolicy({
				id: "policy_example_only",
				web: {
					search: "allow",
					domains: { allow: ["example.com"] },
				},
			}),
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "web_domain_denied", retryable: false },
		});
		expect(backendCalls).toBe(0);
		expect(persistence.events.at(-1)).toMatchObject({
			payload: { outcome: "denied" },
		});
	});

	it("propagates cancellation into the backend and durable result", async () => {
		const cancellation = createToolCancellationController();
		let entered: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const backend: WebSearchBackend = {
			search(ignoredRequest, context) {
				entered?.();
				return new Promise(() => {
					context.signal.addEventListener(
						"abort",
						() => undefined,
						{ once: true },
					);
				});
			},
		};
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([createWebSearchToolHandler({ backend })]),
			persistence,
		});
		const execution = service.execute({
			tool_id: WEB_SEARCH_TOOL_ID,
			input: { query: "cancel me" },
			surface: "test",
			provenance: {},
			cancellation,
		});
		await started;
		cancellation.abort("interrupted");

		expect((await execution).result).toMatchObject({
			ok: false,
			error: { code: "interrupted" },
		});
		expect(persistence.events.at(-1)).toMatchObject({
			payload: { operation_status: "crashed", outcome: "interrupted" },
		});
	});

	it("enforces the total search deadline and aborts the backend", async () => {
		vi.useFakeTimers();
		let entered: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let observedAbort = false;
		const backend: WebSearchBackend = {
			search(ignoredRequest, context) {
				entered?.();
				return new Promise(() => {
					context.signal.addEventListener(
						"abort",
						() => {
							observedAbort = true;
						},
						{ once: true },
					);
				});
			},
		};
		const handler = createWebSearchToolHandler({ backend });
		const context = {
			tool_invocation_id: "tool_invocation_web_search_timeout",
			operation_id: "operation_web_search_timeout",
			surface: "test" as const,
			provenance: {},
		};
		const validated = await handler.validate?.({ query: "timeout" }, context);
		if (!validated) throw new Error("Expected validated search input.");
		const execution = handler.execute(validated, context);
		await started;
		await vi.advanceTimersByTimeAsync(WEB_SEARCH_TOTAL_TIMEOUT_MS);

		expect(await execution).toMatchObject({
			ok: false,
			error: { code: "web_timeout" },
		});
		expect(observedAbort).toBe(true);
	});

	it("keeps the backend's own model tokens with the result, out of the model text", async () => {
		const backend: WebSearchBackend = {
			async search() {
				return {
					backend: "model_hosted_web_search",
					results: [{ url: "https://example.com/a", title: "A", snippet: "first" }],
					usage: { provider_id: "openai", model_id: "gpt-test", input_tokens: 900, cached_input_tokens: 600, output_tokens: 120, reasoning_tokens: 40 },
				};
			},
		};
		const handler = createWebSearchToolHandler({ backend });
		const context = { tool_invocation_id: "tool_invocation_web_search_usage", operation_id: "operation_web_search_usage", surface: "test" as const, provenance: {} };
		const validated = await handler.validate?.({ query: "usage" }, context);
		if (!validated) throw new Error("Expected validated search input.");
		const result = await handler.execute(validated, context);
		if (!result.ok) throw new Error("Expected a successful search.");
		expect(result.structured).toMatchObject({
			backend_usage: { provider_id: "openai", model_id: "gpt-test", input_tokens: 900, cached_input_tokens: 600, output_tokens: 120, reasoning_tokens: 40 },
		});
		expect(result.modelText).not.toContain("900");
		expect(result.modelText).not.toContain("backend_usage");
	});

	it("records no backend usage when the backend reports none", async () => {
		const backend: WebSearchBackend = { async search() { return { backend: "configured", results: [{ url: "https://example.com/b" }] }; } };
		const handler = createWebSearchToolHandler({ backend });
		const context = { tool_invocation_id: "tool_invocation_web_search_no_usage", operation_id: "operation_web_search_no_usage", surface: "test" as const, provenance: {} };
		const validated = await handler.validate?.({ query: "none" }, context);
		if (!validated) throw new Error("Expected validated search input.");
		const result = await handler.execute(validated, context);
		if (!result.ok) throw new Error("Expected a successful search.");
		expect(result.structured).not.toHaveProperty("backend_usage");
	});

	it("uses only the documented OpenAI Responses endpoint and extracts bounded sources offline", async () => {
		let requestedUrl = "";
		let requestedInit: RequestInit | undefined;
		const backend = createOpenAiResponsesWebSearchBackend({
			apiKey: "test-secret-api-key",
			model: "gpt-5",
			fetch: (async (url, init) => {
				requestedUrl = String(url);
				requestedInit = init;
				return new Response(
					JSON.stringify({
						output: [
							{
								type: "web_search_call",
								action: {
									sources: [
										{
											url: "https://example.com/source",
										},
									],
								},
							},
							{
								type: "message",
								content: [
									{
										annotations: [
											{
												type: "url_citation",
												url: "https://example.com/source",
												title: "Example source",
											},
										],
									},
								],
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}) as typeof fetch,
		});
		const result = await backend.search(
			{
				query: "documented endpoint",
				domains: ["example.com" as never],
				recencyDays: 7,
				maxResults: 2,
				domainPolicy: { deny: ["blocked.example.com"] },
			},
			{ signal: new AbortController().signal },
		);

		expect(requestedUrl).toBe("https://api.openai.com/v1/responses");
		expect(requestedInit?.method).toBe("POST");
		expect(requestedInit?.redirect).toBe("error");
		expect(requestedInit?.headers).toMatchObject({
			Authorization: "Bearer test-secret-api-key",
			"Content-Type": "application/json",
		});
		const body = JSON.parse(String(requestedInit?.body));
		expect(body).toMatchObject({
			model: "gpt-5",
			tools: [
				{
					type: "web_search",
					filters: {
						allowed_domains: ["example.com"],
						blocked_domains: ["blocked.example.com"],
					},
				},
			],
			include: ["web_search_call.action.sources"],
			store: false,
		});
		expect(requestedUrl).not.toContain("alpha/search");
		expect(result).toEqual({
			backend: "openai.responses.web_search",
			results: [
				{
					url: "https://example.com/source",
					title: "Example source",
					snippet: undefined,
					publishedAt: undefined,
				},
			],
		});
		expect(JSON.stringify(result)).not.toContain("test-secret-api-key");
	});
});

describe("Web search abort compatibility pins", () => {
	const reasons = ["cancelled", "interrupted"] as const;
	const causes = [...reasons, "total-timeout"] as const;
	type Cause = typeof causes[number];
	afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
	function deferred<T>() {
		let resolve!: (value: T) => void;
		let reject!: (error: unknown) => void;
		const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
		return { promise, resolve, reject };
	}
	function expected(cause: Cause) {
		if (cause === "total-timeout") {
			const message = "Web search exceeded its bounded execution time. The site did not answer within the time limit; try once more, otherwise use another source or download the page with shell.exec (curl -L -o <path> <url>).";
			return { ok: false, summary: message, error: { code: "web_timeout", message, retryable: true, detail_json: { operation: "search" } } };
		}
		const message = cause === "cancelled" ? "Web search was cancelled." : "Web search was interrupted.";
		return { ok: false, summary: message, error: { code: cause, message, retryable: false } };
	}
	function rig(backend: WebSearchBackend) {
		const cancellation = createToolCancellationController();
		const persistence = createInMemoryToolInvocationPersistence();
		const handler = createWebSearchToolHandler({ backend, monotonicNow: () => 100 });
		const service = createToolInvocationService({ registry: createToolRegistry([handler]), persistence, now: () => "2026-11-13T00:00:00.000Z" });
		return {
			cancellation, persistence, handler,
			execute: () => service.execute({
				tool_id: WEB_SEARCH_TOOL_ID, input: { query: "abort pin" }, surface: "test", provenance: {}, cancellation,
				tool_invocation_id: "search_abort_pin", operation_id: "search_abort_pin",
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
		if (cause === "total-timeout") await vi.advanceTimersByTimeAsync(15_000);
		else test.cancellation.abort(cause);
	}

	it.each(reasons)("pins search pre-admission cancellation without invoking backend (%s)", async reason => {
		vi.useFakeTimers();
		const search = vi.fn(async () => ({ backend: "fixture", results: [] }));
		const test = rig({ search });
		try {
			test.cancellation.abort(reason);
			const message = reason === "cancelled" ? "Tool invocation cancelled before execution." : "Tool invocation interrupted before execution.";
			terminal(test, (await settled(test.execute())).result, { ok: false, summary: message, error: { code: reason, message, retryable: false } });
			expect(search).not.toHaveBeenCalled();
		} finally { vi.clearAllTimers(); }
	});

	it.each(reasons)("pins search handler pre-abort without invoking backend (%s)", async reason => {
		vi.useFakeTimers();
		const search = vi.fn(async () => ({ backend: "fixture", results: [] }));
		const test = rig({ search });
		try {
			test.cancellation.abort(reason);
			const target = expected(reason);
			expect(await settled(test.handler.execute({ query: "abort pin", domains: [], maxResults: 1 }, {
				tool_invocation_id: "search_direct_pin", operation_id: "search_direct_pin", surface: "test",
				provenance: {}, cancellation: test.cancellation,
			}))).toStrictEqual({ ...target, error: { ...target.error, detail_json: undefined } });
			expect(search).not.toHaveBeenCalled();
		} finally { vi.clearAllTimers(); }
	});

	for (const completion of ["resolve", "reject"] as const) {
		it.each(causes)("pins non-cooperative search and ignores late " + completion + " (%s)", async cause => {
			vi.useFakeTimers();
			const entered = deferred<void>();
			const work = deferred<Awaited<ReturnType<WebSearchBackend["search"]>>>();
			let signal!: AbortSignal;
			const search = vi.fn<WebSearchBackend["search"]>((ignoredRequest, context) => { signal = context.signal; entered.resolve(); return work.promise; });
			const test = rig({ search });
			try {
				const execution = test.execute();
				await entered.promise;
				await abort(test, cause);
				const result = await settled(execution);
				terminal(test, result.result, expected(cause));
				expect(signal.aborted).toBe(true);
				expect(search).toHaveBeenCalledTimes(1);
				if (completion === "resolve") work.resolve({
					backend: "fixture", results: [{ url: "https://example.com/", title: "late" }],
					usage: { provider_id: "late", model_id: "late", input_tokens: 999 },
				});
				else work.reject(new Error("late search failure"));
				await vi.advanceTimersByTimeAsync(0);
				expect(search).toHaveBeenCalledTimes(1);
				terminal(test, result.result, expected(cause));
			} finally { work.resolve({ backend: "fixture", results: [] }); vi.clearAllTimers(); }
		});
	}
});

describe("Web search truncation compatibility", () => {
	it.each([
		{ name: "ASCII", raw: "a".repeat(301), title: "a".repeat(300) },
		{ name: "three-byte Unicode", raw: "あ".repeat(101), title: "あ".repeat(100) },
		{ name: "emoji", raw: "😀".repeat(76), title: "😀".repeat(75) },
		{ name: "CRLF", raw: "x\r\ny".repeat(101), title: "x y".repeat(100) },
		{ name: "lone high surrogate", raw: "a".repeat(298) + "\ud800aaa", title: "a".repeat(298) },
		{ name: "lone low surrogate", raw: "a".repeat(299) + "\udc00aaa", title: "a".repeat(299) },
		{ name: "adjacent surrogate pair", raw: "a".repeat(299) + "\ud800\udc00a", title: "a".repeat(299) },
	])("pins normalized result title at the byte boundary: $name", async ({ raw, title }) => {
		const handler = createWebSearchToolHandler({
			backend: { async search() { return {
				backend: "fixture",
				results: [{ url: "https://example.com/", title: raw }],
			}; } },
			monotonicNow: () => 123,
		});
		const result = await handler.execute({ query: "truncate", domains: [], maxResults: 1 }, {
			tool_invocation_id: "search_truncation",
			operation_id: "search_truncation",
			surface: "test",
			provenance: {},
			now: () => "2026-11-13T00:00:00.000Z",
		});
		expect(result).toStrictEqual({
			ok: true,
			summary: "Web search returned 1 bounded public result.",
			modelText: "[source_1] " + title + "\nhttps://example.com/",
			uiText: "Search: truncate",
			structured: {
				kind: "web.search",
				query: "truncate",
				domains: [],
				recency_days: null,
				max_results: 1,
				backend: "fixture",
				result_count: 1,
				omitted_result_count: 0,
				duration_ms: 0,
				results: [{
					source_id: "source_1", ordinal: 1, url: "https://example.com/",
					domain: "example.com", title, snippet: null, published_at: null,
				}],
				searched_at: "2026-11-13T00:00:00.000Z",
			},
		});
	});
});
