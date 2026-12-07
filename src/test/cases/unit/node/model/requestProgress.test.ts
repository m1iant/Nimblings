import { describe, expect, it } from "vitest";
import {
	HttpModelProviderAdapter,
	createModelCancellationController,
	type ModelStreamEvent,
	type ModelRequest,
} from "../../../../../model";
import { finalizeModelStream } from "../../../../support/fakes/modelStreamFinalizer";

describe("real provider progress observations", () => {
	it.each(["openai", "anthropic"] as const)(
		"distinguishes %s auth, fetch, HTTP headers and actual provider acknowledgement",
		async (provider) => {
			let resolveHeaders!: (response: Response) => void;
			let fetchStarted = false;
			const headers = new Promise<Response>((resolve) => {
				resolveHeaders = resolve;
			});
			const adapter = new HttpModelProviderAdapter({
				provider_id: provider,
				api_key_env: "PROGRESS_FIXTURE_KEY",
				liveProviderCalls: true,
				readEnv: () => "fixture-key",
				fetch: async () => {
					fetchStarted = true;
					return headers;
				},
			});
			const iterator = adapter
				.stream({ request: request(provider) })
				[Symbol.asyncIterator]();
			expect((await iterator.next()).value).toEqual({
				kind: "request_progress",
				progress: {
					phase: "authenticating",
					evidence: "auth_resolution_started",
				},
			});
			expect(fetchStarted).toBe(false);
			expect((await iterator.next()).value).toEqual({
				kind: "request_progress",
				progress: { phase: "requesting", evidence: "model_fetch_started" },
			});
			let arrived = false;
			const next = iterator.next().then((value) => {
				arrived = true;
				return value;
			});
			await Promise.resolve();
			expect(fetchStarted).toBe(true);
			expect(arrived).toBe(false);
			const events =
				provider === "openai"
					? [
							{
								type: "response.created",
								response: { id: "response_fixture", status: "in_progress" },
							},
							{
								type: "response.reasoning_summary_text.delta",
								delta: "reasoning",
							},
							{ type: "response.output_text.delta", delta: "body" },
							{
								type: "response.completed",
								response: { id: "response_fixture", status: "completed" },
							},
						]
					: [
							{
								type: "message_start",
								message: { id: "message_fixture", type: "message" },
							},
							{
								type: "content_block_delta",
								delta: { type: "thinking_delta", thinking: "reasoning" },
							},
							{
								type: "content_block_delta",
								delta: { type: "text_delta", text: "body" },
							},
							{ type: "message_stop" },
						];
			resolveHeaders(
				new Response(
					events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
					{ status: 200 },
				),
			);
			expect((await next).value).toEqual({
				kind: "request_progress",
				progress: {
					phase: "awaiting_output",
					evidence: "http_success_headers",
				},
			});
			expect((await iterator.next()).value).toEqual({
				kind: "request_progress",
				progress: {
					phase: "awaiting_output",
					evidence: "provider_acknowledgement",
				},
			});
			const remaining: ModelStreamEvent[] = [];
			for (;;) {
				const result = await iterator.next();
				if (result.done) break;
				remaining.push(result.value);
			}
			// OpenAI summary text is the public reasoning trace and never doubles as hidden
			// reasoning; Anthropic thinking stays hidden reasoning.
			expect(remaining).toContainEqual(provider === "openai"
				? { kind: "reasoning_summary_delta", summary_index: 0, text: "reasoning" }
				: { kind: "reasoning_delta", text: "reasoning" });
			expect(remaining).toContainEqual({ kind: "text_delta", text: "body" });
			expect((await finalizeModelStream(remaining)).status).toBe("completed");
		},
	);
	it.each(["openai", "anthropic"] as const)(
		"does not invent %s acceptance on HTTP failure or cancellation",
		async (provider) => {
			let calls = 0;
			const adapter = new HttpModelProviderAdapter({
				provider_id: provider,
				api_key_env: "PROGRESS_FIXTURE_KEY",
				liveProviderCalls: true,
				readEnv: () => "fixture-key",
				fetch: async () => {
					calls++;
					return new Response("Unavailable", { status: 503 });
				},
			});
			const events = await collect(
				adapter.stream({ request: request(provider) }),
			);
			expect(
				events
					.filter((event) => event.kind === "request_progress")
					.map((event) => event.progress.phase),
			).toEqual(["authenticating", "requesting"]);
			expect((await finalizeModelStream(events)).error?.code).toBe(
				"provider_unavailable",
			);
			const cancellation = createModelCancellationController();
			cancellation.abort();
			const cancelled = await collect(
				adapter.stream({ request: request(provider), cancellation }),
			);
			expect(
				cancelled.filter((event) => event.kind === "request_progress"),
			).toEqual([]);
			expect(calls).toBe(1);
			expect((await finalizeModelStream(cancelled)).status).toBe("cancelled");
		},
	);
	it("treats optional progress events as observations, never terminal response or generated content", async () => {
		const response = await finalizeModelStream([
			{
				kind: "request_progress",
				progress: { phase: "requesting", evidence: "model_fetch_started" },
			},
			{ kind: "text_delta", text: "actual text" },
			{ kind: "completed", response: { status: "completed" } },
		]);
		expect(response.status).toBe("completed");
		expect(response.assistant_text).toBe("actual text");
		expect(JSON.stringify(response)).not.toContain("requesting");
	});
});
function request(provider: string): ModelRequest {
	return {
		model: { provider_id: provider, model_id: "progress-fixture" },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				text: "Track actual progress",
			},
		],
		provenance: { session_id: "progress-fixture" },
	};
}
async function collect(events: AsyncIterable<ModelStreamEvent>) {
	const result: ModelStreamEvent[] = [];
	for await (const event of events) result.push(event);
	return result;
}
