import { describe, expect, it } from "vitest";

import {
	HttpModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	generateAuxiliaryModelResponse,
} from "../../../../../model";

describe("model: real-provider schema dialect mapping", () => {
	it("strips provider-unsupported JSON Schema keywords from OpenAI tool payloads", async () => {
		let requestBody: Record<string, unknown> | undefined;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (ignoredUrl, init) => {
				requestBody = JSON.parse(String(init?.body));
				return sseResponse([
					'data: {"type":"response.completed","response":{"id":"resp_schema","status":"completed"}}',
				]);
			},
		});

		await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithDialectSchema({
				provider_id: "openai",
				model_id: "gpt-5.5-captain",
			}),
		});

		expect(requestBody?.tools).toEqual([
			{
				type: "function",
				name: expect.stringMatching(/^m_tool_schema_dialect_[a-f0-9]{8}$/),
				description:
					"Registered tool ID: tool:schema.dialect\nExercise provider schema dialect restrictions.",
				strict: false,
				parameters: providerSafeSchema(),
			},
		]);
	});

	it("strips provider-unsupported JSON Schema keywords from Anthropic tool payloads", async () => {
		let requestBody: Record<string, unknown> | undefined;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async (ignoredUrl, init) => {
				requestBody = JSON.parse(String(init?.body));
				return sseResponse([
					'data: {"type":"message_start","message":{"id":"msg_schema","usage":{"input_tokens":1,"output_tokens":0}}}',
					'data: {"type":"message_stop"}',
				]);
			},
		});

		await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithDialectSchema({
				provider_id: "anthropic",
				model_id: "claude-captain",
			}),
		});

		expect(requestBody?.tools).toEqual([
			{
				cache_control: { type: "ephemeral" },
				name: expect.stringMatching(/^m_tool_schema_dialect_[a-f0-9]{8}$/),
				description:
					"Registered tool ID: tool:schema.dialect\nExercise provider schema dialect restrictions.",
				input_schema: providerSafeSchema(),
			},
		]);
	});
});

function modelRequestWithDialectSchema(model: ModelProviderRef): ModelRequest {
	return {
		model,
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				text: "Use the schema dialect test tool.",
				priority: 0,
			},
		],
		tools: [
			{
				id: "tool:schema.dialect",
				display_name: "Schema Dialect",
				description: "Exercise provider schema dialect restrictions.",
				kind: "builtin",
				input_schema: dialectHeavySchema(),
			},
		],
		provenance: { session_id: "session_schema" },
	};
}

function dialectHeavySchema() {
	return {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: "https://example.test/tool.schema.json",
		$defs: { ignored: { type: "string" } },
		type: "object",
		default: {},
		examples: [{ mode: "fast" }],
		unevaluatedProperties: false,
		if: { properties: { mode: { const: "fast" } } },
		else: { required: ["payload"] },
		properties: {
			mode: {
				type: "string",
				enum: ["fast", "safe"],
				default: "safe",
				examples: ["fast"],
				deprecated: true,
			},
			payload: {
				type: "object",
				patternProperties: { "^x-": { type: "string" } },
				properties: {
					count: {
						type: "integer",
						minimum: 0,
						default: 1,
					},
				},
				additionalProperties: {
					type: "string",
					default: "value",
				},
			},
		},
		required: ["mode"],
		additionalProperties: false,
	};
}

function providerSafeSchema() {
	return {
		type: "object",
		properties: {
			mode: {
				type: "string",
				enum: ["fast", "safe"],
			},
			payload: {
				type: "object",
				properties: {
					count: {
						type: "integer",
						minimum: 0,
					},
				},
				additionalProperties: {
					type: "string",
				},
			},
		},
		required: ["mode"],
		additionalProperties: false,
	};
}

function sseResponse(events: readonly string[]): Response {
	return new Response(events.join("\n\n"), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}
