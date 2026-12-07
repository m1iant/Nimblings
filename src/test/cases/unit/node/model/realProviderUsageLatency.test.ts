import { describe, expect, it } from "vitest";

import { resolveModelRuntimeConfig } from "../../../../../config";
import {
	HttpModelProviderAdapter,
	generateAuxiliaryModelResponse,
	createRuntimeModelProviderAdapters,
	estimateModelUsageCost,
} from "../../../../../model";
import type { ModelProviderRef, ModelRequest } from "../../../../../model";

describe("real provider usage latency", () => {
	it("estimates provider-neutral usage cost from per-million token rates", () => {
		expect(
			estimateModelUsageCost(
				{
					input_tokens: 10,
					cached_input_tokens: 3,
					output_tokens: 4,
					total_tokens: 14,
				},
				{
					currency: "usd",
					inputPerMillionTokens: 2,
					cachedInputPerMillionTokens: 0.5,
					outputPerMillionTokens: 10,
				},
			),
		).toEqual({
			amount: 0.0000555,
			currency: "USD",
		});
	});

	it("adds deterministic latency_ms to completed OpenAI usage snapshots", async () => {
		let nowMs = 1000;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			now: () => nowMs,
			usageCostRates: {
				currency: "USD",
				inputPerMillionTokens: 2,
				outputPerMillionTokens: 10,
			},
			fetch: async () => {
				nowMs = 1750;
				return new Response(
					[
						'data: {"type":"response.output_text.delta","delta":"Done."}',
						"",
						'data: {"type":"response.completed","response":{"id":"resp_latency","status":"completed","usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}}}',
						"",
					].join("\n"),
					{ status: 200 },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequest({
				provider_id: "openai",
				model_id: "gpt-5.5-flow",
			}),
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Done.",
			usage: {
				input_tokens: 4,
				output_tokens: 2,
				total_tokens: 6,
				latency_ms: 750,
				estimated_cost: {
					amount: 0.000028,
					currency: "USD",
				},
			},
		});
	});

	it("passes configured usage pricing into runtime provider adapters", async () => {
		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: pricedRuntimeConfig(),
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () =>
				new Response(
					[
						'data: {"type":"response.output_text.delta","delta":"Done."}',
						"",
						'data: {"type":"response.completed","response":{"id":"resp_cost","status":"completed","usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}}',
						"",
					].join("\n"),
					{ status: 200 },
				),
		});

		const response = await generateAuxiliaryModelResponse(adapters, {
			request: modelRequest({
				provider_id: "openai",
				model_id: "gpt-5.5-flow",
			}),
		});

		expect(response).toMatchObject({
			status: "completed",
			usage: {
				input_tokens: 5,
				output_tokens: 2,
				total_tokens: 7,
				estimated_cost: {
					amount: 0.00003,
					currency: "USD",
				},
			},
		});
	});

	it("adds deterministic latency_ms to completed Anthropic usage snapshots", async () => {
		let nowMs = 2000;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			now: () => nowMs,
			usageCostRates: {
				currency: "USD",
				inputPerMillionTokens: 3,
				outputPerMillionTokens: 15,
			},
			fetch: async () => {
				nowMs = 2300;
				return new Response(
					[
						'data: {"type":"message_start","message":{"id":"msg_latency","usage":{"input_tokens":5,"output_tokens":0}}}',
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done."}}',
						"",
						'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
						"",
						'data: {"type":"message_stop"}',
						"",
					].join("\n"),
					{ status: 200 },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequest({
				provider_id: "anthropic",
				model_id: "claude-flow",
			}),
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Done.",
			usage: {
				input_tokens: 5,
				output_tokens: 3,
				total_tokens: 8,
				latency_ms: 300,
				estimated_cost: {
					amount: 0.00006,
					currency: "USD",
				},
			},
		});
	});
});

function modelRequest(model: ModelProviderRef): ModelRequest {
	return {
		model,
		input: [
			{
				kind: "context",
				role_hint: "user",
				layer: "node_tasks",
				title: "Prompt",
				text: "Call the provider.",
				priority: 5,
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

function pricedRuntimeConfig() {
	const resolved = resolveModelRuntimeConfig({
		default_provider_id: "openai",
		providers: {
			openai: {
				model_id: "gpt-5.5-flow",
				api_key_env: "NIMBLINGS_OPENAI_API_KEY",
				pricing: {
					currency: "USD",
					input_per_million_tokens: 2,
					output_per_million_tokens: 10,
				},
			},
		},
		flow_runtime: { provider_id: "openai" },
		captain_graph_generator: { provider_id: "openai" },
	});
	if (!resolved.ok) {
		throw new Error(
			`Expected priced model runtime config to resolve: ${resolved.diagnostics
				.map((diagnostic) => diagnostic.message)
				.join(", ")}`,
		);
	}
	return resolved.config;
}
