import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	readOperationDetail,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendNativeModelCallEvent } from "../../../../support/fixtures/server/nativeModelCallFixtures.support";

describe("server OperationDetail model debug view", () => {
	it("exposes bounded model usage summaries without raw provider usage bodies", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};

		appendNativeModelCallEvent(db, {
			event_id: "evt_app_model_usage_started",
			event_type: "model.model_call.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:00:00.000Z",
			actor_id: "actor_captain",
			operation_id: "model_call_app_usage",
			payload: {
				model_call_id: "model_call_app_usage",
				operation_id: "model_call_app_usage",
				provider_id: "openai",
				model_id: "gpt-5.5",
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeModelCallEvent(db, {
			event_id: "evt_app_model_usage_completed",
			event_type: "model.model_call.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:00:01.000Z",
			actor_id: "actor_captain",
			operation_id: "model_call_app_usage",
			payload: {
				model_call_id: "model_call_app_usage",
				operation_id: "model_call_app_usage",
				usage: {
					input_tokens: 10,
					output_tokens: 4,
					reasoning_tokens: 1,
					cached_input_tokens: 3,
					total_tokens: 14,
					latency_ms: 750,
					estimated_cost: {
						amount: 0.0012,
						currency: "USD",
					},
					provider_usage: {
						raw_provider_field: "secret-model-provider-usage",
					},
				},
				stop_reason: "stop",
				outcome: "success",
				response: {
					status: "completed",
					assistant_text: "Usage fixture response.",
					usage: {
						input_tokens: 10,
						output_tokens: 4,
						reasoning_tokens: 1,
						cached_input_tokens: 3,
						total_tokens: 14,
						latency_ms: 750,
						estimated_cost: { amount: 0.0012, currency: "USD" },
						provider_usage: {
							raw_provider_field: "secret-model-provider-usage",
						},
					},
					stop_reason: "stop",
				},
			},
		});

		const detail = await readOperationDetail(
			context,
			"model_call_app_usage",
		);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "model_debug",
			view: {
				kind: "model_debug",
				model_call_id: "model_call_app_usage",
				usage: {
					input_tokens: 10,
					output_tokens: 4,
					reasoning_tokens: 1,
					cached_input_tokens: 3,
					total_tokens: 14,
					latency_ms: 750,
					estimated_cost: {
						amount: 0.0012,
						currency: "USD",
					},
					has_provider_usage: true,
					provider_usage: {
						value_kind: "object",
						key_count: 1,
						keys: ["raw_provider_field"],
						keys_truncated: false,
						key_limit: 8,
						has_string_values: true,
						has_number_values: false,
						has_boolean_values: false,
						has_null_values: false,
						has_array_values: false,
						has_object_values: false,
					},
				},
			},
		});
		const serialized = JSON.stringify(detail);
		expect(serialized).not.toContain("secret-model-provider-usage");
		expect(serialized).not.toContain("usage_json");
	});

	it("does not claim retired output-contract metadata as durable history", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		appendNativeModelCallEvent(db, {
			event_id: "evt_app_model_validation_started",
			event_type: "model.model_call.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T02:00:00.000Z",
			actor_id: "actor_captain",
			operation_id: "model_call_app_validation",
			payload: {
				model_call_id: "model_call_app_validation",
				operation_id: "model_call_app_validation",
				provider_id: "openai",
				model_id: "gpt-5.5",
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeModelCallEvent(db, {
			event_id: "evt_app_model_validation_completed",
			event_type: "model.model_call.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T02:00:01.000Z",
			actor_id: "actor_captain",
			operation_id: "model_call_app_validation",
			payload: {
				model_call_id: "model_call_app_validation",
				operation_id: "model_call_app_validation",
				stop_reason: "stop",
				outcome: "success",
				response: {
					status: "completed",
					assistant_text: '{"verdict":"retry"}',
					stop_reason: "stop",
					output_contract_validation: {
						source: "structured_result_hint",
						validator: "json_schema_lite",
						status: "invalid",
						error_code: "schema_validation_failed",
						message: "$.verdict did not match any enum value",
					},
					provider_metadata: {
						raw_provider_field: "kept behind response_ref",
					},
				},
			},
		});

		const detail = await readOperationDetail(
			context,
			"model_call_app_validation",
		);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "model_debug",
			view: {
				kind: "model_debug",
				model_call_id: "model_call_app_validation",
			},
		});
		const view = detail.status === "ok" ? detail.view : undefined;
		expect(view ? "assistant_text" in view : true).toBe(false);
		expect(view ? "provider_metadata" in view : true).toBe(false);
		expect(view ? "response_ref" in view : true).toBe(false);
		expect(
			view?.kind === "model_debug"
				? view.output_contract_validation
				: "wrong detail kind",
		).toBeUndefined();
		expect(JSON.stringify(detail)).not.toContain("output_contract_validation");
	});

	it("does not expose internal provider debug artifact identities", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		appendNativeModelCallEvent(db, {
			event_id: "evt_app_model_debug_refs_started",
			event_type: "model.model_call.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T03:00:00.000Z",
			actor_id: "actor_captain",
			operation_id: "model_call_app_debug_refs",
			payload: {
				model_call_id: "model_call_app_debug_refs",
				operation_id: "model_call_app_debug_refs",
				provider_id: "openai",
				model_id: "gpt-5.5",
				provider_request_artifact_id: "artifact_model_debug_provider_request",
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeModelCallEvent(db, {
			event_id: "evt_app_model_debug_refs_failed",
			event_type: "model.model_call.failed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T03:00:01.000Z",
			actor_id: "actor_captain",
			operation_id: "model_call_app_debug_refs",
			payload: {
				model_call_id: "model_call_app_debug_refs",
				operation_id: "model_call_app_debug_refs",
				provider_request_artifact_id: "artifact_model_debug_provider_request",
				provider_response_artifact_id: "artifact_model_debug_provider_response",
				error: {
					code: "provider_unavailable",
					message: "Provider unavailable.",
					retryable: true,
					raw_error_ref: "artifact_model_debug_provider_error",
				},
				outcome: "failure",
				operation_status: "finished",
				response: {
					status: "failed",
					error: {
						code: "provider_unavailable",
						message: "Provider unavailable.",
						retryable: true,
						raw_error_ref: "artifact_model_debug_provider_error",
					},
				},
			},
		});
		const detail = await readOperationDetail(
			context,
			"model_call_app_debug_refs",
		);

		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "model_debug",
			content_refs: [],
			evidence_refs: [],
			view: {
				kind: "model_debug",
				error: {
					code: "provider_unavailable",
					message: "Provider unavailable.",
					retryable: true,
				},
			},
		});
		const serialized = JSON.stringify(detail);
		expect(serialized).not.toContain("error_json");
		expect(serialized).not.toContain("raw_error_ref");
		expect(serialized).not.toContain("artifact_model_debug_provider_");
	});
});
