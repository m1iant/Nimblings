import { describe, expect, it } from "vitest";

import {
	HttpModelProviderAdapter,
	generateAuxiliaryModelResponse,
} from "../../../../../model";
import type { ModelProviderRef, ModelRequest } from "../../../../../model";

type ProviderRequestBody = {
	text?: unknown;
	output_config?: unknown;
	response_format?: unknown;
};

describe("real provider structured-output requests", () => {
	it("projects ModelOutputContract JSON Schema hints to OpenAI Responses text format", async () => {
		let requestBody: ProviderRequestBody | undefined;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (ignoredInput, init) => {
				requestBody = JSON.parse(String(init?.body)) as ProviderRequestBody;
				return new Response(
					'data: {"type":"response.completed","response":{"id":"resp_structured","status":"completed"}}\n\n',
					{ status: 200, statusText: "OK" },
				);
			},
		});
		const request = modelRequestFor(
			{ provider_id: "openai", model_id: "gpt-5.5-captain" },
			"Return a structured verdict.",
		);

		await generateAuxiliaryModelResponse([adapter], { request });

		expect(requestBody).toMatchObject({
			text: {
				format: {
					type: "json_schema",
					name: "nimblings_output_contract",
					schema: {
						type: "object",
						additionalProperties: false,
						required: ["verdict", "details", "metadata"],
						properties: {
							verdict: { type: "string", enum: ["pass", "fail"] },
							details: {
								type: "object",
								additionalProperties: false,
								required: ["retry_count"],
								properties: {
									retry_count: { type: "integer", minimum: 0 },
								},
							},
							metadata: {
								type: "object",
								additionalProperties: false,
								properties: {},
								required: [],
							},
						},
					},
					strict: true,
				},
			},
		});
		expect(requestBody?.response_format).toBeUndefined();
		const providerSchema = schemaFromRequestBody(requestBody);
		expect(providerSchema).not.toHaveProperty("$schema");
		expect(providerSchema).not.toHaveProperty("oneOf");
		expect(providerSchema?.properties?.verdict).not.toHaveProperty("default");
		expect(request.output_contract?.structured_result_hint).toMatchObject({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			oneOf: [{ required: ["verdict"] }],
			type: "object",
			required: ["verdict", "contract"],
		});
	});

	it("projects ModelOutputContract JSON Schema hints to Anthropic output_config", async () => {
		let requestBody: ProviderRequestBody | undefined;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async (ignoredInput, init) => {
				requestBody = JSON.parse(String(init?.body)) as ProviderRequestBody;
				return new Response(
					[
						'data: {"type":"message_start","message":{"id":"msg_structured","usage":{"input_tokens":5,"output_tokens":0}}}',
						"",
						'data: {"type":"message_stop"}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});
		const request = modelRequestFor(
			{ provider_id: "anthropic", model_id: "claude-captain" },
			"Return a structured verdict.",
		);
		request.inference = { reasoning_effort: "high" };

		await generateAuxiliaryModelResponse([adapter], { request });

		expect(requestBody).toMatchObject({
			output_config: {
				effort: "high",
				format: {
					type: "json_schema",
					schema: {
						type: "object",
						additionalProperties: false,
						required: ["verdict", "details", "metadata"],
						properties: {
							verdict: { type: "string", enum: ["pass", "fail"] },
							details: {
								type: "object",
								additionalProperties: false,
								required: ["retry_count"],
								properties: {
									retry_count: { type: "integer", minimum: 0 },
								},
							},
							metadata: {
								type: "object",
								additionalProperties: false,
								properties: {},
								required: [],
							},
						},
					},
				},
			},
		});
		expect(requestBody?.text).toBeUndefined();
		expect(requestBody?.response_format).toBeUndefined();
		const providerSchema = anthropicSchemaFromRequestBody(requestBody);
		expect(providerSchema).not.toHaveProperty("$schema");
		expect(providerSchema).not.toHaveProperty("oneOf");
		expect(providerSchema?.properties?.verdict).not.toHaveProperty("default");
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
		output_contract: {
			result_text_required: true,
			input_request_tool: "tool:user.input_request",
			completion_tools: ["tool:ai_node.complete"],
			result_contract_text: "Return a JSON object with a verdict.",
			structured_result_hint: {
				$schema: "https://json-schema.org/draft/2020-12/schema",
				type: "object",
				additionalProperties: false,
				oneOf: [{ required: ["verdict"] }],
				required: ["verdict", "contract"],
				properties: {
					verdict: {
						type: "string",
						enum: ["pass", "fail"],
						default: "pass",
					},
					details: {
						type: "object",
						properties: {
							retry_count: {
								type: "integer",
								minimum: 0,
								default: 0,
							},
						},
						additionalProperties: {
							type: "string",
							default: "ignored",
						},
					},
					metadata: {
						type: "object",
						properties: {},
						additionalProperties: false,
					},
				},
			},
		},
		provenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
		},
	};
}

function schemaFromRequestBody(body: ProviderRequestBody | undefined):
	| {
			properties?: Record<string, Record<string, unknown>>;
	  }
	| undefined {
	const text = isRecord(body?.text) ? body.text : undefined;
	const format = isRecord(text?.format) ? text.format : undefined;
	return isRecord(format?.schema) ? format.schema : undefined;
}

function anthropicSchemaFromRequestBody(body: ProviderRequestBody | undefined):
	| {
			properties?: Record<string, Record<string, unknown>>;
	  }
	| undefined {
	const outputConfig = isRecord(body?.output_config)
		? body.output_config
		: undefined;
	const format = isRecord(outputConfig?.format)
		? outputConfig.format
		: undefined;
	return isRecord(format?.schema) ? format.schema : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
