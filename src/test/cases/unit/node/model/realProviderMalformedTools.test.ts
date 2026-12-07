import { describe, expect, it } from "vitest";

import {
	HttpModelProviderAdapter,
	generateAuxiliaryModelResponse,
} from "../../../../../model";
import type { ModelProviderRef, ModelRequest } from "../../../../../model";

describe("real model provider adapters: malformed tool arguments", () => {
	it("maps malformed OpenAI function-call arguments to repairable provider-neutral tool calls", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (ignoredInput, init) => {
				const body = JSON.parse(String(init?.body));
				const providerToolName = body.tools[0].name;
				return new Response(
					[
						`data: ${JSON.stringify({
							type: "response.output_item.done",
							item: {
								id: "item_malformed",
								type: "function_call",
								call_id: "call_malformed",
								name: providerToolName,
								arguments: '{"text":',
							},
						})}`,
						"",
						'data: {"type":"response.completed","response":{"id":"resp_malformed","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithTool(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI tool with malformed arguments.",
			),
		});

		expect(response).toMatchObject({
			status: "completed",
			stop_reason: "tool_calls",
			tool_calls: [
				{
					tool_call_id: "call_malformed",
					tool_id: "tool:ai_node.complete",
					arguments_json: {
						kind: "provider_tool_arguments_malformed",
						provider_tool_name: "m_tool_ai_node_complete_4911f732",
						arguments_text_preview: '{"text":',
						arguments_text_omitted: false,
					},
					provider_metadata: {
						provider_arguments_malformed: true,
						provider_arguments_text_preview: '{"text":',
						provider_arguments_text_omitted: false,
					},
				},
			],
		});
		expect(
			response.tool_calls?.[0]?.provider_metadata
				?.provider_arguments_parse_error,
		).toEqual(expect.stringContaining("JSON"));
	});

	it("maps malformed Anthropic tool-use arguments to repairable provider-neutral tool calls", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async (ignoredInput, init) => {
				const body = JSON.parse(String(init?.body));
				const providerToolName = body.tools[0].name;
				return new Response(
					[
						'data: {"type":"message_start","message":{"id":"msg_malformed","usage":{"input_tokens":13,"output_tokens":0}}}',
						"",
						`data: ${JSON.stringify({
							type: "content_block_start",
							index: 0,
							content_block: {
								type: "tool_use",
								id: "toolu_malformed",
								name: providerToolName,
								input: {},
							},
						})}`,
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"text\\":"}}',
						"",
						'data: {"type":"content_block_stop","index":0}',
						"",
						'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}',
						"",
						'data: {"type":"message_stop"}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithTool(
				{ provider_id: "anthropic", model_id: "claude-captain" },
				"Call Anthropic tool with malformed arguments.",
			),
		});

		expect(response).toMatchObject({
			status: "completed",
			stop_reason: "tool_calls",
			tool_calls: [
				{
					tool_call_id: "toolu_malformed",
					tool_id: "tool:ai_node.complete",
					arguments_json: {
						kind: "provider_tool_arguments_malformed",
						provider_tool_name: "m_tool_ai_node_complete_4911f732",
						arguments_text_preview: '{"text":',
						arguments_text_omitted: false,
					},
					provider_metadata: {
						provider_arguments_malformed: true,
					},
				},
			],
		});
		expect(
			response.tool_calls?.[0]?.provider_metadata
				?.provider_arguments_parse_error,
		).toEqual(expect.stringContaining("JSON"));
	});
});

function modelRequestWithTool(
	model: ModelProviderRef,
	text: string,
): ModelRequest {
	return {
		model,
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				title: "Prompt",
				text,
				priority: 5,
			},
		],
		tools: [
			{
				id: "tool:ai_node.complete",
				display_name: "Complete AINode",
				description: "Complete the current AINode.",
				kind: "framework",
				input_schema: {
					type: "object",
					required: ["text"],
					properties: {
						text: { type: "string" },
					},
					additionalProperties: false,
				},
				annotations: { framework_control: true },
			},
		],
		provenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
			graph_node_id: "agent",
		},
		output_contract: {
			result_text_required: true,
			input_request_tool: "tool:user.input_request",
			completion_tools: ["tool:ai_node.complete"],
			result_contract_text: "Use tool:ai_node.complete.",
		},
	};
}
