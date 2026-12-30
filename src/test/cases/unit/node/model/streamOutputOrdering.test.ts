import { describe, expect, it } from "vitest";
import { modelRequestProgressSchema } from "../../../../../core";
import {
	HttpModelProviderAdapter,
	consumeModelStreamEvent,
	createFinalizerState,
	finalizeModelStreamState,
	type ModelRequest,
} from "../../../../../model";
import { openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";

const TOOL_A: NonNullable<ModelRequest["tools"]>[number] = {
	kind: "file",
	id: "tool:file.read",
	description: "Read file",
	input_schema: {
		type: "object",
		properties: { path: { type: "string" } },
		required: ["path"],
		additionalProperties: false,
	},
};

function sseResponse(events: readonly Record<string, unknown>[]): Response {
	const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function baseRequest(providerId: "openai" | "anthropic", modelId: string): ModelRequest {
	return {
		model: { provider_id: providerId, model_id: modelId },
		provenance: {
			session_id: "session_order",
			conversation_id: "conv_order",
			turn_id: "turn_order",
			actor_id: "actor_captain",
		},
		tools: [TOOL_A],
		input: [
			{
				kind: "history",
				role_hint: "user",
				layer: "owning_actor_history",
				text: "Read README.md and a.txt in parallel.",
				priority: 5,
			},
		],
	};
}

describe("stream output ordering by protocol output_index", () => {
	it("preserves output_index order when OpenAI Responses gateway delivers function_call done before message done (Gemini/LiteLLM)", async () => {
		let mappedToolName = "";
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "TEST_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (_input, init) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					tools?: { name?: string }[];
				};
				mappedToolName = body.tools?.[0]?.name ?? "";
				return sseResponse([
					{
						type: "response.output_text.delta",
						item_id: "msg_0",
						output_index: 0,
						content_index: 0,
						delta: "Reading both files now.",
					},
					{
						type: "response.output_item.done",
						output_index: 2,
						item: {
							type: "function_call",
							id: "fc_2",
							call_id: "call_2",
							name: mappedToolName,
							arguments: JSON.stringify({ path: "a.txt" }),
						},
					},
					{
						type: "response.output_item.done",
						output_index: 1,
						item: {
							type: "function_call",
							id: "fc_1",
							call_id: "call_1__thought__sig",
							name: mappedToolName,
							arguments: JSON.stringify({ path: "README.md" }),
						},
					},
					{
						type: "response.output_item.done",
						output_index: 0,
						item: {
							type: "message",
							id: "msg_0",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "Reading both files now." }],
						},
					},
					{
						type: "response.completed",
						response: {
							id: "resp_1",
							status: "completed",
							output: [
								{
									type: "message",
									id: "msg_0",
									role: "assistant",
									status: "completed",
									content: [{ type: "output_text", text: "Reading both files now." }],
								},
								{
									type: "function_call",
									id: "fc_1",
									call_id: "call_1__thought__sig",
									name: mappedToolName,
									arguments: JSON.stringify({ path: "README.md" }),
								},
								{
									type: "function_call",
									id: "fc_2",
									call_id: "call_2",
									name: mappedToolName,
									arguments: JSON.stringify({ path: "a.txt" }),
								},
							],
						},
					},
				]);
			},
		});

		const completed = await collectCompleted(adapter, baseRequest("openai", "sample/catalog/demo-gemini-pro"));

		expect(completed?.output_parts?.map((p) => p.kind)).toEqual([
			"assistant_text",
			"tool_call",
			"tool_call",
		]);
		expect(completed?.tool_calls?.map((c) => c.tool_call_id)).toEqual([
			"call_1",
			"call_2",
		]);
		expect(completed?.tool_calls?.[0]?.provider_metadata?.provider_thought_signature).toBe("sig");
	});

	it("preserves output_index when reasoning and message are only emitted during response.completed after tool_call done", async () => {
		let mappedToolName = "";
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "TEST_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (_input, init) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					tools?: { name?: string }[];
				};
				mappedToolName = body.tools?.[0]?.name ?? "";
				return sseResponse([
					{
						type: "response.output_item.done",
						output_index: 2,
						item: {
							type: "function_call",
							id: "fc_2",
							call_id: "call_2",
							name: mappedToolName,
							arguments: JSON.stringify({ path: "README.md" }),
						},
					},
					{
						type: "response.completed",
						response: {
							id: "resp_2",
							status: "completed",
							output: [
								{
									type: "reasoning",
									id: "rs_0",
									summary: [{ type: "summary_text", text: "Plan read" }],
									encrypted_content: "enc_payload",
								},
								{
									type: "message",
									id: "msg_1",
									role: "assistant",
									status: "completed",
									content: [{ type: "output_text", text: "Let me read README.md." }],
								},
								{
									type: "function_call",
									id: "fc_2",
									call_id: "call_2",
									name: mappedToolName,
									arguments: JSON.stringify({ path: "README.md" }),
								},
							],
						},
					},
				]);
			},
		});

		const completed = await collectCompleted(adapter, baseRequest("openai", "gpt-6.2-sol"));
		expect(completed?.output_parts?.map((p) => p.kind)).toEqual([
			"reasoning",
			"assistant_text",
			"tool_call",
		]);
	});

	it("preserves block index order when Anthropic content_block_stop arrives out of order", async () => {
		let mappedToolName = "";
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "TEST_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async (_input, init) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					tools?: { name?: string }[];
				};
				mappedToolName = body.tools?.[0]?.name ?? "";
				return sseResponse([
					{ type: "message_start", message: { id: "msg_ant_1", usage: { input_tokens: 10, output_tokens: 1 } } },
					{ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: mappedToolName } },
					{ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_2", name: mappedToolName } },
					{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "first.md" }) } },
					{ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "second.md" }) } },
					// Block 2 stops before block 1
					{ type: "content_block_stop", index: 2 },
					{ type: "content_block_stop", index: 1 },
					{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
					{ type: "message_stop" },
				]);
			},
		});

		const completed = await collectCompleted(adapter, baseRequest("anthropic", "claude-opus-5-5"));
		expect(completed?.tool_calls?.map((c) => c.tool_call_id)).toEqual([
			"toolu_1",
			"toolu_2",
		]);
	});

	it("splits 4KB Gemini __thought__ signatures on ingress, restores for Gemini egress, and strips for non-Gemini egress", async () => {
		const longSig = "A".repeat(4096);
		let mappedToolName = "";
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "TEST_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (_input, init) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					tools?: { name?: string }[];
				};
				mappedToolName = body.tools?.[0]?.name ?? "";
				return sseResponse([
					{
						type: "response.output_item.added",
						output_index: 0,
						item: {
							type: "function_call",
							id: `fc_call_99__thought__${longSig}`,
							call_id: `call_99__thought__${longSig}`,
							name: mappedToolName,
							arguments: "",
						},
					},
					{
						type: "response.output_item.done",
						output_index: 0,
						item: {
							type: "function_call",
							id: `fc_call_99__thought__${longSig}`,
							call_id: `call_99__thought__${longSig}`,
							name: mappedToolName,
							arguments: JSON.stringify({ path: "README.md" }),
						},
					},
					{
						type: "response.completed",
						response: { id: "resp_thought", status: "completed", output: [] },
					},
				]);
			},
		});

		const completed = await collectCompleted(adapter, baseRequest("openai", "sample/catalog/demo-gemini-pro"));
		const tc = completed?.tool_calls?.[0];
		expect(tc?.tool_call_id).toBe("call_99");
		expect(tc?.provider_metadata?.provider_call_id).toBe("call_99");
		expect(tc?.provider_metadata?.provider_item_id).toBe("fc_call_99");
		expect(tc?.provider_metadata?.provider_thought_signature).toBe(longSig);
		// Must pass strict 2048-char progress schema without needing inflated limits
		expect(() =>
			modelRequestProgressSchema.parse({
				phase: "tool_call_received",
				evidence: "tool_call_completed",
				tool_call_id: tc!.tool_call_id,
				tool_id: tc!.tool_id,
			}),
		).not.toThrow();

		const historyItem = {
			kind: "tool_result" as const,
			role_hint: "tool" as const,
			layer: "owning_actor_history" as const,
			text: "ok",
			priority: 5,
			tool_result: {
				toolCallId: tc!.tool_call_id,
				toolId: tc!.tool_id,
				ok: true,
				modelText: "ok",
				toolArguments: { path: "README.md" },
				providerMetadata: tc!.provider_metadata,
			},
		};

		// Egress to Gemini -> restores __thought__ signature
		const geminiPayload = openAiInputPayloads([historyItem], {
			model: { provider_id: "sample-gateway", model_id: "sample/catalog/demo-gemini-pro" },
		}) as Array<Record<string, unknown>>;
		expect(geminiPayload[0]?.call_id).toBe(`call_99__thought__${longSig}`);
		expect(geminiPayload[0]?.id).toBe(`fc_call_99__thought__${longSig}`);
		expect(geminiPayload[1]?.call_id).toBe(`call_99__thought__${longSig}`);

		// Egress to OpenAI -> keeps clean short IDs, strips __thought__
		const openaiPayload = openAiInputPayloads([historyItem], {
			model: { provider_id: "openai", model_id: "gpt-6.2-sol" },
		}) as Array<Record<string, unknown>>;
		expect(openaiPayload[0]?.call_id).toBe("call_99");
		expect(openaiPayload[0]?.id).toBe("fc_call_99");
		expect(openaiPayload[1]?.call_id).toBe("call_99");
	});
});

async function collectCompleted(
	adapter: HttpModelProviderAdapter,
	request: ModelRequest,
) {
	const state = createFinalizerState();
	for await (const event of adapter.stream({
		request,
		call_context: { model_call_id: "mc_test", operation_id: "op_test" },
	})) {
		consumeModelStreamEvent(state, event);
	}
	return finalizeModelStreamState(state);
}
