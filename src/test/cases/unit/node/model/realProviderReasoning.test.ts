import { describe, expect, it } from "vitest";

import {
	HttpModelProviderAdapter,
	generateAuxiliaryModelResponse,
} from "../../../../../model";
import { finalizeModelStream } from "../../../../support/fakes/modelStreamFinalizer";
import { openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";
import type { ModelProviderRef, ModelRequest } from "../../../../../model";

describe("real provider reasoning streams", () => {
	it("maps OpenAI Responses reasoning deltas to provider-neutral output parts", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () =>
				new Response(
					[
						'data: {"type":"response.reasoning_text.delta","delta":"Plan "}',
						"",
						'data: {"type":"response.reasoning_summary_text.delta","delta":"summary"}',
						"",
						'data: {"type":"response.output_text.delta","delta":"Answer"}',
						"",
						'data: {"type":"response.completed","response":{"id":"resp_reasoning","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI with reasoning.",
			),
		});

		expect(response.status).toBe("completed");
		expect(response.assistant_text).toBe("Answer");
		// Summary deltas only drive the live display; the final summary text arrives
		// with the completed reasoning item, which this synthetic stream never sends.
		expect(response.output_parts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "assistant_text", text: "Answer" }),
				expect.objectContaining({ kind: "reasoning", text: "Plan " }),
			]),
		);
		expect(response.output_parts?.some((part) => part.kind === "reasoning" && part.text === "summary")).toBe(false);
	});

	it("maps Anthropic thinking deltas to provider-neutral output parts", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async () =>
				new Response(
					[
						'data: {"type":"message_start","message":{"id":"msg_reasoning","usage":{"input_tokens":7,"output_tokens":0}}}',
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Consider "}}',
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude answer"}}',
						"",
						'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
						"",
						'data: {"type":"message_stop"}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "anthropic", model_id: "claude-captain" },
				"Call Anthropic with thinking.",
			),
		});

		expect(response.status).toBe("completed");
		expect(response.assistant_text).toBe("Claude answer");
		expect(response.output_parts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "assistant_text",
					text: "Claude answer",
				}),
				expect.objectContaining({ kind: "reasoning", text: "Consider " }),
			]),
		);
		expect(response.provider_metadata).toMatchObject({
			provider_message_id: "msg_reasoning",
			provider_stop_reason: "end_turn",
		});
	});
});

function modelRequestFor(model: ModelProviderRef, text: string): ModelRequest {
	return {
		model,
		input: [
			{
				kind: "instruction",
				role_hint: "system",
				layer: "base_instructions",
				title: "Base instructions",
				text: "Base.",
				priority: 1,
			},
			{
				kind: "context",
				role_hint: "user",
				layer: "node_tasks",
				title: "Prompt",
				text,
				priority: 5,
			},
		],
		provenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
		},
	};
}

describe("OpenAI reasoning items, refusals and incomplete responses", () => {
	const openAiAdapter = (events: unknown[], capture?: (body: Record<string, unknown>) => void) =>
		new HttpModelProviderAdapter({
			provider_id: "openai", api_key_env: "NIMBLINGS_OPENAI_API_KEY", liveProviderCalls: true, readEnv: () => "sk-test",
			fetch: async (ignoredInput, init) => {
				capture?.(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, statusText: "OK" });
			},
		});

	it("streams summary deltas per reasoning item and finalizes the encrypted item before its message", async () => {
		const reasoningItem = { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "Plan the fix" }], encrypted_content: "enc_1" };
		const message = { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] };
		const adapter = openAiAdapter([
			{ type: "response.output_item.added", item: { id: "rs_1", type: "reasoning" } },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "Plan " },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "the fix" },
			{ type: "response.output_item.done", item: reasoningItem },
			{ type: "response.output_item.added", item: { id: "msg_1", type: "message" } },
			{ type: "response.output_text.delta", item_id: "msg_1", delta: "Done." },
			{ type: "response.output_item.done", item: message },
			{ type: "response.completed", response: { id: "resp_rs", status: "completed", output: [reasoningItem, message],
				usage: { input_tokens: 1200, output_tokens: 40, input_tokens_details: { cached_tokens: 1000 }, output_tokens_details: { reasoning_tokens: 30 } } } },
		]);
		const streamed = [];
		for await (const event of adapter.stream({ request: modelRequestFor({ provider_id: "openai", model_id: "gpt-5.6" }, "Fix it.") })) streamed.push(event);
		expect(streamed.filter((event) => event.kind === "reasoning_summary_delta")).toEqual([
			{ kind: "reasoning_summary_delta", text: "Plan ", item_id: "rs_1", summary_index: 0 },
			{ kind: "reasoning_summary_delta", text: "the fix", item_id: "rs_1", summary_index: 0 },
		]);
		expect(streamed.filter((event) => event.kind === "reasoning_item_completed")).toEqual([
			{ kind: "reasoning_item_completed", item_id: "rs_1", summary: ["Plan the fix"], encrypted_content: "enc_1" },
		]);
		const response = await finalizeModelStream(streamed);
		expect(response.status).toBe("completed");
		expect(response.assistant_text).toBe("Done.");
		expect(response.output_parts?.[0]).toEqual({ kind: "reasoning", item_id: "rs_1", summary: ["Plan the fix"], encrypted_content: "enc_1" });
		expect(response.output_parts?.[1]).toMatchObject({ kind: "assistant_text", text: "Done." });
		expect(response.usage).toMatchObject({ input_tokens: 1200, cached_input_tokens: 1000, reasoning_tokens: 30 });
	});

	it("replays a stored reasoning item in order for OpenAI and omits it for Anthropic", async () => {
		let openAiBody: Record<string, unknown> | undefined;
		const request = modelRequestFor({ provider_id: "openai", model_id: "gpt-5.6" }, "Continue.");
		request.input.push(
			{ kind: "history", role_hint: "user", layer: "owning_actor_history", priority: 7, text: "Fix it." },
			{ kind: "reasoning", role_hint: "assistant", layer: "owning_actor_history", priority: 7, text: "",
				reasoning: { item_id: "rs_1", summary: ["Plan the fix"], encrypted_content: "enc_1", provider_id: "openai", model_id: "gpt-5.6" } },
			{ kind: "history", role_hint: "assistant", layer: "owning_actor_history", priority: 7, text: "Done." },
		);
		const openAi = openAiAdapter([{ type: "response.completed", response: { id: "resp_replay", status: "completed", output: [] } }], (body) => { openAiBody = body; });
		for await (const ignoredEvent of openAi.stream({ request })) { /* drain */ }
		const input = openAiBody?.input as Array<Record<string, unknown>>;
		const reasoningIndex = input.findIndex((item) => item.type === "reasoning");
		expect(input[reasoningIndex]).toEqual({ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Plan the fix" }], encrypted_content: "enc_1" });
		expect(input.findIndex((item) => item.role === "user" && item.content === "Fix it.")).toBeLessThan(reasoningIndex);
		expect(input.findIndex((item) => item.role === "assistant" && item.content === "Done.")).toBeGreaterThan(reasoningIndex);
		expect(openAiBody?.include).toEqual(["reasoning.encrypted_content"]);
		expect(openAiBody?.store).toBe(false);

		let anthropicBody: string | undefined;
		const anthropic = new HttpModelProviderAdapter({
			provider_id: "anthropic", api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY", liveProviderCalls: true, readEnv: () => "sk-ant-test",
			fetch: async (ignoredInput, init) => {
				anthropicBody = String(init?.body);
				return new Response([
					'data: {"type":"message_start","message":{"id":"msg_a","usage":{"input_tokens":1,"output_tokens":0}}}', "",
					'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}', "",
					'data: {"type":"message_stop"}', "",
				].join("\n"), { status: 200, statusText: "OK" });
			},
		});
		for await (const ignoredEvent of anthropic.stream({ request: { ...request, model: { provider_id: "anthropic", model_id: "claude-sonnet-4-6" } } })) { /* drain */ }
		expect(anthropicBody).toContain("Done.");
		expect(anthropicBody).not.toContain("enc_1");
		expect(anthropicBody).not.toContain("Plan the fix");
	});

	it("keeps a refusal as the visible answer and marks it", async () => {
		const message = { id: "msg_r", type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] };
		const adapter = openAiAdapter([
			{ type: "response.output_item.added", item: { id: "msg_r", type: "message" } },
			{ type: "response.refusal.delta", item_id: "msg_r", delta: "I can't help with that." },
			{ type: "response.output_item.done", item: message },
			{ type: "response.completed", response: { id: "resp_refusal", status: "completed", output: [message] } },
		]);
		const streamed = [];
		for await (const event of adapter.stream({ request: modelRequestFor({ provider_id: "openai", model_id: "gpt-5.6" }, "Do it.") })) streamed.push(event);
		expect(streamed.find((event) => event.kind === "text_delta")).toMatchObject({ text: "I can't help with that.", message_id: "msg_r" });
		const response = await finalizeModelStream(streamed);
		expect(response.status).toBe("completed");
		expect(response.assistant_text).toBe("I can't help with that.");
		expect(response.output_parts).toEqual([{ kind: "assistant_text", text: "I can't help with that.", refusal: true }]);
	});

	it("reports an output cut by max_output_tokens as stop_reason length with the partial text kept", async () => {
		const message = { id: "msg_p", type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: "Partial" }] };
		const adapter = openAiAdapter([
			{ type: "response.output_item.added", item: { id: "msg_p", type: "message" } },
			{ type: "response.output_text.delta", item_id: "msg_p", delta: "Partial" },
			{ type: "response.incomplete", response: { id: "resp_inc", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [message],
				usage: { input_tokens: 10, output_tokens: 5 } } },
		]);
		const streamed = [];
		for await (const event of adapter.stream({ request: modelRequestFor({ provider_id: "openai", model_id: "gpt-5.6" }, "Write.") })) streamed.push(event);
		const response = await finalizeModelStream(streamed);
		expect(response.status).toBe("completed");
		expect(response.stop_reason).toBe("length");
		expect(response.assistant_text).toBe("Partial");
	});
});

describe("reasoning order and replay guards", () => {
	it("keeps interleaved reasoning items and tool calls in response order without a completed message", async () => {
		const call = (id: string) => ({ tool_call_id: id, tool_id: "tool:file.read", arguments_json: { path: `${id}.txt` } });
		const response = await finalizeModelStream([
			{ kind: "reasoning_item_completed", item_id: "rs_1", summary: ["first"], encrypted_content: "e1" },
			{ kind: "tool_call_completed", tool_call: call("c1") },
			{ kind: "reasoning_item_completed", item_id: "rs_2", summary: ["second"], encrypted_content: "e2" },
			{ kind: "tool_call_completed", tool_call: call("c2") },
			{ kind: "completed", response: { status: "completed", assistant_text: "" } },
		]);
		expect(response.output_parts?.map((part) => part.kind === "reasoning" ? part.item_id : part.kind === "tool_call" ? part.tool_call.tool_call_id : part.kind))
			.toEqual(["rs_1", "c1", "rs_2", "c2"]);
	});

	it("drops another model's reasoning item at the provider boundary even if it slipped into the request", () => {
		const items: ModelRequest["input"] = [
			{ kind: "reasoning", role_hint: "assistant", layer: "owning_actor_history", priority: 7, text: "",
				reasoning: { item_id: "rs_x", summary: ["x"], encrypted_content: "enc_x", provider_id: "openai", model_id: "gpt-5.6" } },
			{ kind: "history", role_hint: "assistant", layer: "owning_actor_history", priority: 7, text: "Done." },
		];
		expect(openAiInputPayloads(items, { model: { provider_id: "openai", model_id: "gpt-6-astra" } }).map((item) => (item as { type?: string; role?: string }).type ?? (item as { role?: string }).role)).toEqual(["assistant"]);
		expect(openAiInputPayloads(items, { model: { provider_id: "openai", model_id: "gpt-5.6" } }).map((item) => (item as { type?: string; role?: string }).type ?? (item as { role?: string }).role)).toEqual(["reasoning", "assistant"]);
	});
});
