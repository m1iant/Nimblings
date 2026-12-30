import { describe, expect, it } from "vitest";
import {
	HttpModelProviderAdapter,
	createModelCancellationController,
	type ModelProviderFetch,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";

type Provider = "openai" | "anthropic";
type LogEntry = ModelStreamEvent | "debug.request" | "debug.response" | "debug.error"
	| "diagnostics.request" | "diagnostics.response" | "fetch";
const now = Date.UTC(2026, 10, 13);
const authenticating: ModelStreamEvent = { kind: "request_progress", progress: { phase: "authenticating", evidence: "auth_resolution_started" } };
const requesting: ModelStreamEvent = { kind: "request_progress", progress: { phase: "requesting", evidence: "model_fetch_started" } };
const headersReceived: ModelStreamEvent = { kind: "request_progress", progress: { phase: "awaiting_output", evidence: "http_success_headers" } };
const acknowledged: ModelStreamEvent = { kind: "request_progress", progress: { phase: "awaiting_output", evidence: "provider_acknowledgement" } };
const models = { openai: "gpt-5.5", anthropic: "claude-fixture" };
const names = { openai: "OpenAI", anthropic: "Anthropic" };

function request(provider: Provider): ModelRequest {
	return {
		model: { provider_id: provider, model_id: models[provider] },
		input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: "Fixed exchange task.", priority: 5 }],
		provenance: { session_id: "session_exchange", conversation_id: "conversation_exchange", turn_id: "turn_exchange" },
	};
}

async function collect(provider: Provider, fetch: ModelProviderFetch, options: { timeoutMs?: number; cancelled?: boolean } = {}) {
	const events: ModelStreamEvent[] = [], log: LogEntry[] = [];
	const cancellation = createModelCancellationController();
	if (options.cancelled) cancellation.abort("cancelled");
	const adapter = new HttpModelProviderAdapter({
		provider_id: provider, api_key_env: "EXCHANGE_FIXTURE_KEY", liveProviderCalls: true,
		readEnv: () => "fixture-key", now: () => now, requestTimeoutMs: options.timeoutMs ?? 60_000,
		fetch: async (url, init) => { log.push("fetch"); return fetch(url, init); },
	});
	for await (const event of adapter.stream({
		request: request(provider), cancellation,
		debug: {
			onProviderRequest: () => { log.push("debug.request"); return "debug_request"; },
			onProviderResponse: () => { log.push("debug.response"); return "debug_response"; },
			onProviderError: () => { log.push("debug.error"); return "debug_error"; },
		},
		onRequestDiagnostics: (diagnostics) => { log.push(diagnostics.phase === "request" ? "diagnostics.request" : "diagnostics.response"); },
	})) { events.push(event); log.push(event); }
	return { events, log };
}

function failed(provider: Provider, code: Extract<ModelStreamEvent, { kind: "failed" }>["error"]["code"], message: string,
	options: { retryable?: boolean; provider_status?: number; retry_after_ms?: number } = {}): ModelStreamEvent {
	return { kind: "failed", error: { code, message, retryable: options.retryable ?? true,
		provider_id: provider, model_id: models[provider], provider_error_code: undefined,
		provider_status: options.provider_status, retry_after_ms: options.retry_after_ms } };
}

function fetchLog(provider: Provider): LogEntry[] {
	return [authenticating, "debug.request", ...(provider === "openai" ? ["diagnostics.request" as const] : []), requesting, "fetch"];
}
function responseDiagnostics(provider: Provider): LogEntry[] {
	return provider === "openai" ? ["diagnostics.response"] : [];
}
function partialText(provider: Provider): ModelStreamEvent {
	return { kind: "text_delta", text: "Partial answer.", ...(provider === "openai" ? { message_id: "message_exchange" } : {}) };
}

function unfinishedStream(provider: Provider, ending: "protocol-error" | "network-error" | "eof"): Response {
	const wireEvents = provider === "openai"
		? [{ type: "response.created", response: { id: "response_exchange" } },
			{ type: "response.output_text.delta", item_id: "message_exchange", delta: "Partial answer." }]
		: [{ type: "message_start", message: { id: "message_exchange" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial answer." } }];
	let index = 0;
	return new Response(new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < wireEvents.length) {
				controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(wireEvents[index++])}\n\n`));
				return;
			}
			if (ending === "network-error") { controller.error(new TypeError("Stream connection closed.")); return; }
			if (ending === "protocol-error") controller.enqueue(new TextEncoder().encode("data: {invalid-json}\n\n"));
			controller.close();
		},
	}, { highWaterMark: 0 }), { status: 200, statusText: "OK", headers: { "content-type": "text/event-stream" } });
}

for (const provider of ["openai", "anthropic"] as const) describe(`${names[provider]} provider exchange event contract`, () => {
	// Guards responses-stream.ts / messages-stream.ts: completion precedes finishProviderStream's response debug, with no later events.
	it("finishes a normal text stream before response debug and emits no later events", async () => {
		const text = "Complete answer.";
		const wireEvents = provider === "openai"
			? [{ type: "response.created", response: { id: "response_exchange" } },
				{ type: "response.output_item.added", item: { id: "message_exchange", type: "message", role: "assistant", content: [] } },
				{ type: "response.output_text.delta", item_id: "message_exchange", delta: text },
				{ type: "response.completed", response: { id: "response_exchange", status: "completed", output: [
					{ id: "message_exchange", type: "message", role: "assistant", content: [{ type: "output_text", text }] },
				] } }]
			: [{ type: "message_start", message: { id: "message_exchange" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
				{ type: "message_stop" }];
		const trace = await collect(provider, async () => new Response(
			wireEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
			{ status: 200, statusText: "OK", headers: { "content-type": "text/event-stream" } },
		));
		const completed: ModelStreamEvent = { kind: "completed", response: {
			status: "completed", stop_reason: "stop", usage: { latency_ms: 0 },
			...(provider === "openai"
				? { assistant_text: text, provider_metadata: { provider_response_id: "response_exchange", provider_status: "completed" } }
				: { provider_metadata: { provider_message_id: "message_exchange" } }),
		} };
		const streamed: ModelStreamEvent[] = [headersReceived, acknowledged,
			{ kind: "text_delta", text, ...(provider === "openai" ? { message_id: "message_exchange" } : {}) },
			...(provider === "openai" ? [{ kind: "message_completed" as const, message_id: "message_exchange", output_index: 0, text }] : []),
		];
		expect(trace.events).toEqual([authenticating, requesting, ...streamed, completed]);
		expect(trace.log).toEqual([...fetchLog(provider), ...responseDiagnostics(provider), ...streamed, completed, "debug.response"]);
	});

	// Guards responses-stream.ts / messages-stream.ts: request debug, diagnostics (OpenAI only), and the fetch catch.
	it("keeps the complete event and callback order when fetch throws a network error", async () => {
		const trace = await collect(provider, async () => { throw new Error("Network unavailable."); });
		const error = failed(provider, "provider_unavailable", `Could not reach ${names[provider]}. Check the network connection and configured proxy or VPN, then try again. (Network unavailable.)`);
		expect(trace.events).toEqual([authenticating, requesting, error]);
		expect(trace.log).toEqual([...fetchLog(provider), error]);
	});

	// Guards responses-stream.ts / messages-stream.ts: a real lifetime timeout in the fetch catch, not cancellation.
	it("keeps the complete event and callback order when the header wait times out", async () => {
		const trace = await collect(provider, async () => new Promise<Response>(() => {}), { timeoutMs: 5 });
		const error = failed(provider, "provider_timeout", `${names[provider]} did not respond before the request timed out. Check the network connection and configured proxy or VPN, then try again.`);
		expect(trace.events).toEqual([authenticating, requesting, error]);
		expect(trace.log).toEqual([...fetchLog(provider), error]);
	});

	// Guards responses-stream.ts / messages-stream.ts: non-2xx body/debug handling and fixed-clock Retry-After parsing.
	it("reports 429 and its HTTP-date retry delay after response diagnostics and error debug", async () => {
		const trace = await collect(provider, async () => new Response('{"error":{"message":"Fixture rate limit."}}', {
			status: 429, statusText: "Too Many Requests", headers: { "retry-after": "Fri, 13 Nov 2026 00:00:03 GMT" },
		}));
		const error = failed(provider, "provider_rate_limited", "Fixture rate limit.", { provider_status: 429, retry_after_ms: 3000 });
		expect(trace.events).toEqual([authenticating, requesting, error]);
		expect(trace.log).toEqual([...fetchLog(provider), ...responseDiagnostics(provider), "debug.error", error]);
	});

	// Guards responses-stream.ts / messages-stream.ts: cf-mitigated security-block handling before ordinary 403 auth classification.
	it("reports a 403 security challenge as a retryable network security block", async () => {
		const trace = await collect(provider, async () => new Response("Security challenge.", {
			status: 403, statusText: "Forbidden", headers: { "cf-mitigated": "challenge" },
		}));
		const error = failed(provider, "provider_unavailable", `${names[provider]} was blocked by a network security layer (HTTP 403). Check the configured proxy or VPN, then try again.`, { provider_status: 403 });
		expect(trace.events).toEqual([authenticating, requesting, error]);
		expect(trace.log).toEqual([...fetchLog(provider), ...responseDiagnostics(provider), "debug.error", error]);
	});

	// Guards responses-stream.ts / messages-stream.ts: ordinary 5xx status/body classification and debug.error placement.
	it("reports 500 with the exact provider message and complete callback order", async () => {
		const trace = await collect(provider, async () => new Response("Fixture upstream failure.", { status: 500, statusText: "Internal Server Error" }));
		const error = failed(provider, "provider_unavailable", "Fixture upstream failure.", { provider_status: 500 });
		expect(trace.events).toEqual([authenticating, requesting, error]);
		expect(trace.log).toEqual([...fetchLog(provider), ...responseDiagnostics(provider), "debug.error", error]);
	});

	// Guards responses-stream.ts / messages-stream.ts: the read-loop protocol catch returns before debug.response.
	it("preserves prior stream events before a malformed SSE protocol failure", async () => {
		const trace = await collect(provider, async () => unfinishedStream(provider, "protocol-error"));
		const error = failed(provider, "provider_stream_protocol_error", "JSON Parse error: Expected '}'", { retryable: false });
		const streamed = [headersReceived, acknowledged, partialText(provider), error];
		expect(trace.events).toEqual([authenticating, requesting, ...streamed]);
		expect(trace.log).toEqual([...fetchLog(provider), ...responseDiagnostics(provider), ...streamed]);
	});

	// Guards responses-stream.ts / messages-stream.ts: the read-loop network catch stays retryable and skips debug.response.
	it("preserves prior stream events before a body connection failure", async () => {
		const trace = await collect(provider, async () => unfinishedStream(provider, "network-error"));
		const error = failed(provider, "provider_unavailable", `Could not reach ${names[provider]}. Check the network connection and configured proxy or VPN, then try again. (Stream connection closed.)`);
		const streamed = [headersReceived, acknowledged, partialText(provider), error];
		expect(trace.events).toEqual([authenticating, requesting, ...streamed]);
		expect(trace.log).toEqual([...fetchLog(provider), ...responseDiagnostics(provider), ...streamed]);
	});

	// Guards responses-stream.ts / messages-stream.ts: clean EOF emits debug.response before the missing-terminal failure.
	it("reports clean EOF without a terminal event after response debug", async () => {
		const trace = await collect(provider, async () => unfinishedStream(provider, "eof"));
		const error = failed(provider, "provider_unavailable", provider === "openai"
			? "OpenAI Responses API stream ended before a terminal response event."
			: "Anthropic Messages API stream ended before message_stop.");
		const streamed = [headersReceived, acknowledged, partialText(provider)];
		expect(trace.events).toEqual([authenticating, requesting, ...streamed, error]);
		expect(trace.log).toEqual([...fetchLog(provider), ...responseDiagnostics(provider), ...streamed, "debug.response", error]);
	});

	// Guards responses-stream.ts / messages-stream.ts preflight cancellation, plus the adapter's earlier cancellation gate.
	it("emits only cancellation and invokes no fetch, debug, or diagnostics when already cancelled", async () => {
		const trace = await collect(provider, async () => { throw new Error("Cancelled fetch must not run."); }, { cancelled: true });
		const error: ModelStreamEvent = { kind: "failed", error: { code: "cancelled", message: "Model call was cancelled.", retryable: false, provider_id: provider, model_id: models[provider] } };
		expect(trace.events).toEqual([error]);
		expect(trace.log).toEqual([error]);
	});
});
