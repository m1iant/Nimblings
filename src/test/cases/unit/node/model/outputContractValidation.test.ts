import { describe, expect, it } from "vitest";

import {
	generateAuxiliaryModelResponse,
	generateDurableModel,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import type { ModelRequest } from "../../../../../model";

describe("model output contract validation", () => {
	it("marks completed structured assistant text as valid when it satisfies the schema hint", async () => {
		const gatewayAdapters = [
			new FakeProviderAdapter({
				scripts: [
					{
						script_id: "valid_structured_output",
						events: [
							{
								kind: "text_delta",
								text: JSON.stringify({
									verdict: "ship",
									reason: "Tests pass.",
									missing_requirements: [],
								}),
							},
						],
					},
				],
			}),
		];

		const response = await generateAuxiliaryModelResponse(gatewayAdapters, {
			request: structuredRequest(),
		});

		expect(response).toMatchObject({
			status: "completed",
			output_contract_validation: {
				source: "structured_result_hint",
				validator: "json_schema_lite",
				status: "valid",
			},
		});
	});

	it("records invalid_json diagnostics without converting provider completion into failure", async () => {
		const gatewayAdapters = [
			new FakeProviderAdapter({
				scripts: [
					{
						script_id: "invalid_json",
						events: [{ kind: "text_delta", text: "{not json" }],
					},
				],
			}),
		];

		const response = await generateAuxiliaryModelResponse(gatewayAdapters, {
			request: structuredRequest(),
		});

		expect(response).toMatchObject({
			status: "completed",
			output_contract_validation: {
				status: "invalid",
				error_code: "invalid_json",
			},
		});
	});

	it("records schema validation diagnostics for JSON that misses the contract", async () => {
		const gatewayAdapters = [
			new FakeProviderAdapter({
				scripts: [
					{
						script_id: "schema_mismatch",
						events: [
							{
								kind: "text_delta",
								text: JSON.stringify({
									verdict: "maybe",
									reason: "Ambiguous.",
									missing_requirements: [],
								}),
							},
						],
					},
				],
			}),
		];

		const response = await generateAuxiliaryModelResponse(gatewayAdapters, {
			request: structuredRequest(),
		});

		expect(response).toMatchObject({
			status: "completed",
			output_contract_validation: {
				status: "invalid",
				error_code: "schema_validation_failed",
			},
		});
		expect(response.output_contract_validation?.message).toContain("$.verdict");
	});

	it("persists the validation summary on durable normalized responses", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const response = await generateDurableModel({
			request: structuredRequest(),
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "durable_schema_mismatch",
						events: [
							{
								kind: "text_delta",
								text: JSON.stringify({
									verdict: "ship",
									reason: 42,
									missing_requirements: [],
								}),
							},
						],
					},
				],
			}),
			persistence,
			execution: {
				model_call_id: "model_call_structured",
				operation_id: "operation_structured",
			},
		});

		expect(response).toMatchObject({
			status: "completed",
			output_contract_validation: {
				status: "invalid",
				error_code: "schema_validation_failed",
			},
		});
		const normalizedResponse = persistence.events.find(
			(event) => event.event_type === "model.model_call.completed",
		)?.response;
		expect(normalizedResponse).toMatchObject({
			output_contract_validation: {
				status: "invalid",
				error_code: "schema_validation_failed",
			},
		});
	});
});

function structuredRequest(): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: "deterministic" },
		input: [
			{
				kind: "context",
				role_hint: "user",
				layer: "node_tasks",
				title: "Prompt",
				text: "Return a strict JSON verdict.",
				priority: 5,
			},
		],
		output_contract: {
			result_text_required: true,
			input_request_tool: "tool:user.input_request",
			completion_tools: ["tool:ai_node.complete"],
			result_contract_text:
				"Return JSON with verdict, reason, and missing_requirements.",
			structured_result_hint: {
				type: "object",
				required: ["verdict", "reason", "missing_requirements"],
				properties: {
					verdict: { type: "string", enum: ["ship", "fix"] },
					reason: { type: "string" },
					missing_requirements: {
						type: "array",
						items: { type: "string" },
					},
				},
				additionalProperties: false,
			},
		},
		provenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
			graph_node_id: "validator",
		},
	};
}
