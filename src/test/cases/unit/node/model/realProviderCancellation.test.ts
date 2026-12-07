import { afterEach, describe, expect, it, vi } from "vitest";
import { createCancellationController } from "../../../../../core";

import {
	HttpModelProviderAdapter,
	type ModelCancellationReason,
	type ModelCancellationToken,
	type ModelProviderRef,
	type ModelRequest,
	generateAuxiliaryModelResponse,
} from "../../../../../model";

describe("real model provider cancellation", () => {
	it("advertises abort-signal cancellation and passes the signal to OpenAI fetch", async () => {
		let signal: AbortSignal | undefined;
		const token = new MutableCancellationToken();
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (ignoredInput, init) => {
				signal = init?.signal ?? undefined;
				return new Response(
					[
						'data: {"type":"response.completed","response":{"id":"resp_cancel_signal","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI with a cancellation token.",
			),
			cancellation: token,
		});

		expect(response).toMatchObject({ status: "completed" });
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(signal?.aborted).toBe(false);
	});

	it("returns cancelled without provider fetch when the token is already aborted", async () => {
		const token = new MutableCancellationToken();
		token.abort("cancelled");
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () => {
				throw new Error("provider fetch should not start after cancellation");
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Cancelled before fetch.",
			),
			cancellation: token,
		});

		expect(response).toMatchObject({
			status: "cancelled",
			stop_reason: "cancelled",
			error: {
				code: "cancelled",
				retryable: false,
				message: "Model call was cancelled.",
			},
		});
	});

	it("maps an Anthropic abort during fetch to interrupted", async () => {
		const token = new MutableCancellationToken();
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async (ignoredInput, init) => {
				expect(init?.signal).toBeInstanceOf(AbortSignal);
				token.abort("interrupted");
				expect(init?.signal?.aborted).toBe(true);
				throw new DOMException("Aborted", "AbortError");
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "anthropic", model_id: "claude-captain" },
				"Interrupt Anthropic during fetch.",
			),
			cancellation: token,
		});

		expect(response).toMatchObject({
			status: "interrupted",
			stop_reason: "interrupted",
			error: {
				code: "interrupted",
				retryable: false,
				message: "Model call was interrupted.",
			},
		});
	});

	it("maps shutdown abort reason to interrupted even when only the signal is aborted", async () => {
		const token = new SignalOnlyCancellationToken();
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (ignoredInput, init) => {
				token.trigger("shutdown");
				expect(init?.signal?.aborted).toBe(true);
				throw new DOMException("Aborted", "AbortError");
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Shutdown during OpenAI fetch.",
			),
			cancellation: token,
		});

		expect(response).toMatchObject({
			status: "interrupted",
			stop_reason: "interrupted",
			error: {
				code: "interrupted",
				message: "Model call was interrupted.",
			},
		});
	});

	it("prefers cancellation over terminal-missing protocol errors after text deltas", async () => {
		const token = new MutableCancellationToken();
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () =>
				new Response(
					'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
					{ status: 200, statusText: "OK" },
				),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Cancel after a text delta.",
			),
			cancellation: token,
			execution: { model_call_id: "model_call_cancel_after_delta" },
			sink: {
				contentDelta() {
					token.abort("cancelled");
				},
			},
		});

		expect(response).toMatchObject({
			status: "cancelled",
			stop_reason: "cancelled",
			error: {
				code: "cancelled",
				message: "Model call was cancelled.",
			},
		});
	});
});

describe("provider request and streamed body lifetime", () => {
	afterEach(() => { vi.useRealTimers(); });

	it("core cancellation subscriptions are disposable before or after abort", () => {
		const token = createCancellationController("cancelled");
		const listener = vi.fn();
		const dispose = token.onAbort(listener);
		if (typeof dispose !== "function") throw new Error("Missing core disposer");
		dispose(); dispose();
		token.abort();
		expect(listener).not.toHaveBeenCalled();
		const immediate = vi.fn();
		const after = token.onAbort(immediate);
		expect(immediate).toHaveBeenCalledExactlyOnceWith("cancelled");
		if (typeof after !== "function") throw new Error("Missing aborted-token disposer");
		after();
	});

	it.each(["openai", "anthropic"] as const)("%s cancels a blocked body after headers without waiting for stream cleanup", async (provider) => {
		vi.useFakeTimers();
		const token = new CountingCancellationToken();
		let cancelled = 0;
		let signal: AbortSignal | null | undefined;
		const body = new ReadableStream<Uint8Array>({ cancel() { cancelled++; return new Promise(() => {}); } });
		const adapter = lifetimeAdapter(provider, async (ignoredUrl, init) => { signal = init?.signal; return new Response(body); });
		const pending = generateAuxiliaryModelResponse([adapter], { request: modelRequestFor({ provider_id: provider, model_id: "fixture" }, "Read the stream."), cancellation: token });
		await settleMicrotasks();
		expect(token.listenerCount).toBe(1);
		expect(vi.getTimerCount()).toBe(1);
		token.abort("cancelled");
		expect(await pending).toMatchObject({ status: "cancelled", error: { code: "cancelled", retryable: false } });
		expect(signal?.aborted).toBe(true);
		expect(cancelled).toBe(1);
		expect(body.locked).toBe(false);
		expect(token.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["openai", "anthropic"] as const)("%s times out a stalled body with the configured idle timeout", async (provider) => {
		vi.useFakeTimers();
		const token = new CountingCancellationToken();
		let cancelled = 0;
		const body = new ReadableStream<Uint8Array>({ cancel() { cancelled++; } });
		const pending = generateAuxiliaryModelResponse([lifetimeAdapter(provider, async () => new Response(body))], { request: modelRequestFor({ provider_id: provider, model_id: "fixture" }, "Wait for bytes."), cancellation: token });
		await settleMicrotasks();
		await vi.advanceTimersByTimeAsync(50);
		expect(await pending).toMatchObject({ status: "failed", error: { code: "provider_timeout", retryable: true } });
		expect(cancelled).toBe(1);
		expect(body.locked).toBe(false);
		expect(token.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["openai", "anthropic"] as const)("%s resets the idle timer on bytes and stops at a terminal event without waiting for EOF", async (provider) => {
		vi.useFakeTimers();
		const token = new CountingCancellationToken();
		let control: ReadableStreamDefaultController<Uint8Array> | undefined;
		let cancelled = 0;
		let signal: AbortSignal | null | undefined;
		const body = new ReadableStream<Uint8Array>({ start(value) { control = value; }, cancel() { cancelled++; } });
		const pending = generateAuxiliaryModelResponse([lifetimeAdapter(provider, async (ignoredUrl, init) => { signal = init?.signal; return new Response(body); })], { request: modelRequestFor({ provider_id: provider, model_id: "fixture" }, "Keep reading."), cancellation: token });
		await settleMicrotasks();
		for (let i = 0; i < 3; i++) {
			await vi.advanceTimersByTimeAsync(40);
			control?.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
			await settleMicrotasks();
		}
		control?.enqueue(new TextEncoder().encode(terminalSse(provider)));
		expect(await pending).toMatchObject({ status: "completed" });
		expect(cancelled).toBe(1);
		expect(body.locked).toBe(false);
		expect(token.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		token.abort("cancelled");
		expect(signal?.aborted).toBe(false);
	});

	it.each(["openai", "anthropic"] as const)("%s disposes the reader and subscription when a stream consumer stops", async (provider) => {
		vi.useFakeTimers();
		const token = new CountingCancellationToken();
		let cancelled = 0;
		const delta = provider === "openai" ? { type: "response.output_text.delta", delta: "partial" } : { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } };
		const body = new ReadableStream<Uint8Array>({ start(control) { control.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta)}\n\n`)); }, cancel() { cancelled++; } });
		const adapter = lifetimeAdapter(provider, async () => new Response(body));
		const iterator = adapter.stream({ request: modelRequestFor({ provider_id: provider, model_id: "fixture" }, "Read once."), cancellation: token })[Symbol.asyncIterator]();
		let firstContent = await iterator.next();
		while (!firstContent.done && firstContent.value.kind === "request_progress") firstContent = await iterator.next();
		expect(firstContent).toMatchObject({ value: { kind: "text_delta", text: "partial" } });
		await iterator.return?.();
		expect(cancelled).toBe(1);
		expect(body.locked).toBe(false);
		expect(token.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["openai", "anthropic"] as const)("%s preserves permanent HTTP authorization when its error body stalls", async (provider) => {
		vi.useFakeTimers();
		const token = new CountingCancellationToken();
		const body = new ReadableStream<Uint8Array>();
		const pending = generateAuxiliaryModelResponse([lifetimeAdapter(provider, async () => new Response(body, { status: 401 }))], { request: modelRequestFor({ provider_id: provider, model_id: "fixture" }, "Known authorization failure."), cancellation: token });
		await settleMicrotasks();
		await vi.advanceTimersByTimeAsync(50);
		expect(await pending).toMatchObject({ status: "failed", error: { code: "provider_auth_failed", retryable: false, provider_status: 401 } });
		expect(body.locked).toBe(false);
		expect(token.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("cancels an uncooperative header fetch and disposes its late response", async () => {
		vi.useFakeTimers();
		const token = new CountingCancellationToken();
		let resolve: ((response: Response) => void) | undefined;
		let cancelled = 0;
		const adapter = lifetimeAdapter("openai", () => new Promise((done) => { resolve = done; }));
		const pending = generateAuxiliaryModelResponse([adapter], { request: modelRequestFor({ provider_id: "openai", model_id: "fixture" }, "Wait for headers."), cancellation: token });
		await settleMicrotasks();
		token.abort("shutdown");
		expect(await pending).toMatchObject({ status: "interrupted" });
		resolve?.(new Response(new ReadableStream({ cancel() { cancelled++; } })));
		await settleMicrotasks();
		expect(cancelled).toBe(1);
		expect(token.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("times out header fetch even when the injected transport ignores Abort", async () => {
		vi.useFakeTimers();
		const token = new CountingCancellationToken();
		const pending = generateAuxiliaryModelResponse([lifetimeAdapter("openai", () => new Promise(() => {}))], { request: modelRequestFor({ provider_id: "openai", model_id: "fixture" }, "Wait for headers."), cancellation: token });
		await settleMicrotasks();
		await vi.advanceTimersByTimeAsync(50);
		expect(await pending).toMatchObject({ status: "failed", error: { code: "provider_timeout", retryable: true } });
		expect(token.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not retain active subscriptions across attempts sharing one token", async () => {
		const token = new CountingCancellationToken();
		const adapter = lifetimeAdapter("openai", async () => new Response(terminalSse("openai")));
		for (let attempt = 0; attempt < 25; attempt++) {
			expect(await generateAuxiliaryModelResponse([adapter], { request: modelRequestFor({ provider_id: "openai", model_id: "fixture" }, "Complete."), cancellation: token })).toMatchObject({ status: "completed" });
			expect(token.listenerCount).toBe(0);
		}
	});

	it("deactivates legacy void subscription callbacks when their request has finished", async () => {
		const token = new SignalOnlyCancellationToken();
		let signal: AbortSignal | null | undefined;
		const adapter = lifetimeAdapter("openai", async (ignoredUrl, init) => { signal = init?.signal; return new Response(terminalSse("openai")); });
		expect(await generateAuxiliaryModelResponse([adapter], { request: modelRequestFor({ provider_id: "openai", model_id: "fixture" }, "Complete."), cancellation: token })).toMatchObject({ status: "completed" });
		token.trigger("shutdown");
		expect(signal?.aborted).toBe(false);
	});

	it.each(["openai", "anthropic"] as const)("%s distinguishes malformed complete frames from interrupted transport", async (provider) => {
		for (const failure of ["malformed", "partial", "empty", "io"] as const) {
			const token = new CountingCancellationToken();
			const body = failure === "io" ? new ReadableStream<Uint8Array>({ start(control) { control.error(new TypeError("Connection reset")); } }) : failure === "malformed" ? "data: {invalid}\n\n" : failure === "partial" ? 'data: {"type":' : "";
			const adapter = lifetimeAdapter(provider, async () => new Response(body));
			const response = await generateAuxiliaryModelResponse([adapter], { request: modelRequestFor({ provider_id: provider, model_id: "fixture" }, "Classify stream failure."), cancellation: token });
			expect(response).toMatchObject({ status: "failed", error: { code: failure === "malformed" ? "provider_stream_protocol_error" : "provider_unavailable", retryable: failure !== "malformed" } });
			expect(token.listenerCount).toBe(0);
		}
	});
});

function lifetimeAdapter(provider: "openai" | "anthropic", fetch: NonNullable<ConstructorParameters<typeof HttpModelProviderAdapter>[0]["fetch"]>) {
	return new HttpModelProviderAdapter({ provider_id: provider, api_key_env: "FIXTURE_KEY", liveProviderCalls: true, readEnv: () => "fixture-key", requestTimeoutMs: 50, fetch });
}
function terminalSse(provider: "openai" | "anthropic"): string {
	return `data: ${JSON.stringify(provider === "openai" ? { type: "response.completed", response: { status: "completed" } } : { type: "message_stop" })}\n\n`;
}
async function settleMicrotasks() { for (let i = 0; i < 100; i++) await Promise.resolve(); }
class CountingCancellationToken implements ModelCancellationToken {
	private readonly controller = createCancellationController<ModelCancellationReason>("cancelled");
	listenerCount = 0;
	get aborted() { return this.controller.aborted; }
	get reason() { return this.controller.reason; }
	onAbort(listener: (reason: ModelCancellationReason) => void): () => void {
		this.listenerCount++;
		const dispose = this.controller.onAbort(listener);
		let active = true;
		return () => { if (!active) return; active = false; this.listenerCount--; if (typeof dispose === "function") dispose(); };
	}
	abort(reason: ModelCancellationReason) { this.controller.abort(reason); }
}

class MutableCancellationToken implements ModelCancellationToken {
	aborted = false;
	reason?: ModelCancellationReason;
	private readonly listeners: Array<(reason: ModelCancellationReason) => void> =
		[];

	onAbort(listener: (reason: ModelCancellationReason) => void): void {
		this.listeners.push(listener);
		if (this.aborted) listener(this.reason ?? "cancelled");
	}

	abort(reason: ModelCancellationReason): void {
		if (this.aborted) return;
		this.aborted = true;
		this.reason = reason;
		for (const listener of this.listeners) listener(reason);
	}
}

class SignalOnlyCancellationToken implements ModelCancellationToken {
	readonly aborted = false;
	readonly reason = undefined;
	private readonly listeners: Array<(reason: ModelCancellationReason) => void> =
		[];

	onAbort(listener: (reason: ModelCancellationReason) => void): void {
		this.listeners.push(listener);
	}

	trigger(reason: ModelCancellationReason): void {
		for (const listener of this.listeners) listener(reason);
	}
}

function modelRequestFor(model: ModelProviderRef, text: string): ModelRequest {
	return {
		model,
		input: [
			{
				kind: "instruction",
				role_hint: "system",
				layer: "base_instructions",
				text: "Base.",
				priority: 0,
			},
			{
				kind: "context",
				role_hint: "user",
				layer: "node_tasks",
				text,
				priority: 4,
			},
		],
		provenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
			graph_node_id: "agent",
		},
	};
}
