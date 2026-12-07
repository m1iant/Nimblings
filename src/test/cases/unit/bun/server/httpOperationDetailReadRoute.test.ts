import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { materializeUserVisibleToolText } from "../../../../../server/operations/toolDetailMaterialization";
import { USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS } from "../../../../../core";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import {
	completeModelCall,
	completeToolInvocation,
	createActorConversation,
	startModelCall,
	startToolInvocation,
	startTurn,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	completeToolInvocationInTx,
} from "../../../../../storage/operations/toolInvocationWriter";
import { prepareToolResultItemInTx } from "../../../../../storage/operations/toolResultItemWriter";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	expectPublicFailureTextAsRecorded,
	expectPublicRuntimeValueAsRecorded,
	publicFailureTextAdversary,
} from "../../../../support/fixtures/publicFailureTextFixture.support";
import {
	admitConversationTurn,
	freshConversationContext,
} from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { appendNativeDirectToolEvent } from "../../../../support/fixtures/server/nativeToolInvocationFixtures.support";

describe("server Node HTTP OperationDetail read route", () => {
	it("serves registry-shaped generic ToolDetail without raw storage columns", async () => {
		const db = await openTempSessionDb();
		appendNativeDirectToolEvent(db, {
			event_id: "evt_http_generic_tool_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-23T02:00:00.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_http_generic_tool",
			payload: {
				tool_invocation_id: "tool_invocation_http_generic_tool",
				operation_id: "tool_invocation_http_generic_tool",
				tool_kind: "builtin",
				tool_id: "tool:custom.lookup",
				invocation_surface: "tool_node",
				input: {
					query: "alpha",
					secret: "HTTP_GENERIC_TOOL_INPUT_SECRET",
				},
				policy_evidence: {
					kind: "tool_argument_policy_evidence",
					read_only: true,
					parallel_safe: true,
					policy: {
						id: "policy_full_auto",
						profile: "full_auto",
					},
					action: {
						kind: "lookup",
						secret: "HTTP_GENERIC_TOOL_POLICY_SECRET",
					},
					argument_keys: ["query"],
				},
				provenance: {
					actor_id: "actor_captain",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_http_generic_tool_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-23T02:00:01.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_http_generic_tool",
			payload: {
				tool_invocation_id: "tool_invocation_http_generic_tool",
				operation_id: "tool_invocation_http_generic_tool",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Looked up alpha.",
					uiText: "Lookup result.",
					structured: {
						kind: "custom.lookup",
						secret: "HTTP_GENERIC_TOOL_RESULT_SECRET",
					},
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_http_introspection_continuation_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-23T02:00:02.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_http_introspection_continuation",
			payload: {
				tool_invocation_id: "tool_invocation_http_introspection_continuation",
				operation_id: "tool_invocation_http_introspection_continuation",
				tool_kind: "builtin",
				tool_id: "tool:introspection.query",
				invocation_surface: "tool_node",
				input: {
					query: {
						kind: "model_calls",
						filter: {
							provider_id: "provider_common",
							actor_id: "actor_rare",
						},
					},
					limit: 1,
				},
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_http_introspection_continuation_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-23T02:00:03.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_http_introspection_continuation",
			payload: {
				tool_invocation_id: "tool_invocation_http_introspection_continuation",
				operation_id: "tool_invocation_http_introspection_continuation",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary:
						"Loaded 0 model calls evidence item(s) (continuation available).",
					structured: {
						count: 0,
						truncated: true,
						search_exhausted: false,
						inspected_count: 1,
						next_cursor: "opaque-http-fixed-s-cursor",
						evidence: [],
					},
				},
			},
		});
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			} as AppServerContext);

		try {
			const detail = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/tool_invocation_http_generic_tool`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_generic_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/operations/tool_invocation_http_generic_tool`,
			);
			const continuation = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/tool_invocation_http_introspection_continuation`,
			);

			expect(detail.statusCode).toBe(200);
			expect(detail.body).toMatchObject({
				status: "ok",
				detail_kind: "tool",
				view: {
					kind: "tool",
					renderer_hint: "generic",
					tool_invocation_id: "tool_invocation_http_generic_tool",
					tool_id: "tool:custom.lookup",
					generic: {
						tool_detail_kind: "generic",
						renderer_hint: "generic",
						tool_id: "tool:custom.lookup",
						input: {
							value_kind: "object",
							keys: ["query", "secret"],
							has_string_values: true,
						},
						structured: {
							value_kind: "object",
							keys: ["kind", "secret"],
							has_string_values: true,
						},
						has_detail: false,
					},
				},
			});
			const serialized = JSON.stringify(detail.body);
			expectGenericToolDetailWithoutRawColumns(serialized);
			expect(serialized).toContain("HTTP_GENERIC_TOOL_INPUT_SECRET");
			expect(serialized).toContain("HTTP_GENERIC_TOOL_RESULT_SECRET");

			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					operation_id: "operation_http_generic_missing",
				},
			});
			expectGenericToolDetailWithoutRawColumns(JSON.stringify(missing.body));

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					operation_id: "tool_invocation_http_generic_tool",
				},
			});
			expectGenericToolDetailWithoutRawColumns(JSON.stringify(wrongSession.body));
			expect(continuation).toMatchObject({
				statusCode: 200,
				body: {
					view: {
						kind: "tool",
						structured_value: {
							next_cursor: "opaque-http-fixed-s-cursor",
							search_exhausted: false,
						},
						introspection: {
							query_kind: "model_calls",
							dataset_label: "Model calls",
							scope: "session",
							scope_label: "Session",
							limit: 1,
						},
					},
				},
			});
			expect(continuation.body).toEqual(expect.objectContaining({
				view: expect.objectContaining({
					introspection: {
						query_kind: "model_calls",
						dataset_label: "Model calls",
						scope: "session",
						scope_label: "Session",
						limit: 1,
					},
				}),
			}));
		} finally {
			await listener.close();
		}
	});

	it("serves bounded production ModelCall failures as recorded", async () => {
		const { db } = await freshConversationContext({
			actorId: "actor_http_model_debug",
			conversationId: "conversation_http_model_debug",
		});
		admitConversationTurn(db, {
			conversationId: "conversation_http_model_debug",
			commandId: "command_http_model_debug",
			itemId: "item_http_model_debug_input",
			turnId: "turn_http_model_debug",
			text: "Run the Model failure fixture.",
			at: "2026-05-23T02:09:59.000Z",
		});
		startTurn(db, "turn_http_model_debug", "2026-05-23T02:10:00.000Z");
		startModelCall(db, {
			model_call_id: "model_call_http_model_debug",
			turn_id: "turn_http_model_debug",
			provider_id: "openai",
			model_id: "gpt-5.5",
			created_at: "2026-05-23T02:10:00.000Z",
		});
		const privateValues = [
			"HTTP_MODEL_BEARER_PRIVATE",
			"HTTP_MODEL_COOKIE_PRIVATE",
			"HTTP_MODEL_URL_PASSWORD_PRIVATE",
			"HTTP_MODEL_URL_TOKEN_PRIVATE",
			"HTTP_MODEL_API_KEY_PRIVATE",
			"HTTP_MODEL_RECOVERY_PRIVATE",
		];
		completeModelCall(db, {
			model_call_id: "model_call_http_model_debug",
			outcome: "failure",
			error: {
				code: "provider_unavailable",
				message: [
					"Provider unavailable while processing the request.",
					`Authorization: Bearer ${privateValues[0]}`,
					`Cookie: session=${privateValues[1]}`,
					`Provider URL https://user:${privateValues[2]}@provider.example/fail?api_key=${privateValues[3]}&safe=visible`,
					`Project ${db.session.project_root}`,
					`Database ${db.session.db_path}`,
					`api_key=${privateValues[4]}`,
					"x".repeat(17_000),
				].join("\n"),
				retryable: true,
				provider_id: "openai",
				model_id: "gpt-5.5",
				provider_error_code: "temporarily_unavailable",
				provider_status: 503,
				retry_after_ms: 2_000,
				recovery_hint: [
					`X-Api-Key: ${privateValues[5]}`,
					`Inspect ${db.session.db_path}`,
				].join("\n"),
			},
			terminal_at: "2026-05-23T02:10:01.000Z",
		});
		const cancellationAdversary = publicFailureTextAdversary({
			prefix: "HTTP_CANCELLATION",
			projectRoot: db.session.project_root,
			dbPath: db.session.db_path,
		});
		startModelCall(db, {
			model_call_id: "model_call_http_interrupted",
			turn_id: "turn_http_model_debug",
			provider_id: "openai",
			model_id: "gpt-5.5",
			created_at: "2026-05-23T02:10:02.000Z",
		});
		completeModelCall(db, {
			model_call_id: "model_call_http_interrupted",
			outcome: "interrupted",
			stop_reason: cancellationAdversary.text,
			error: {
				code: "provider_interrupted",
				message: cancellationAdversary.text,
				reason: cancellationAdversary.text,
				retryable: false,
				provider_id: "openai",
				model_id: "gpt-5.5",
				provider_error_code: "client_cancelled",
				provider_status: 499,
			},
			terminal_at: "2026-05-23T02:10:03.000Z",
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_http_cancelled",
			tool_id: "tool:custom.lookup",
			direct: {
				turn_id: "turn_http_model_debug",
				input: { query: "cancelled" },
			},
			created_at: "2026-05-23T02:10:04.000Z",
		});
		completeToolInvocation(db, {
			tool_invocation_id: "tool_invocation_http_cancelled",
			outcome: "cancelled",
			error: {
				code: "tool_cancelled",
				message: cancellationAdversary.text,
				reason: cancellationAdversary.text,
				retryable: false,
			},
			terminal_at: "2026-05-23T02:10:05.000Z",
		});
		const skillAdversary = publicFailureTextAdversary({
			prefix: "HTTP_SKILL_SUMMARY",
			projectRoot: db.session.project_root,
			dbPath: db.session.db_path,
		});
		const skillContentHash = "a".repeat(64);
		const skillRevisionId = `skill_revision_${"b".repeat(64)}`;
		createActorConversation(db, {
			actor_id: "actor_http_skill_summary",
			actor_kind: "ordinary",
			parent_actor_id: "actor_http_model_debug",
			conversation_id: "conversation_http_skill_summary",
			created_at: "2026-05-23T02:10:05.001Z",
		});
		db.transaction((tx) => {
			const inputItem = appendAcceptedItemInTx(tx, {
				item_id: "item_http_skill_summary_input",
				conversation_id: "conversation_http_skill_summary",
				item_kind: "user_input",
				text_body: "Load the public-text audit Skill.",
				created_at: "2026-05-23T02:10:05.002Z",
			});
			createTurnInTx(tx, {
				turn_id: "turn_http_skill_summary",
				conversation_id: "conversation_http_skill_summary",
				input_item_id: inputItem.item_id,
				actor_id: "actor_http_skill_summary",
				created_at: "2026-05-23T02:10:05.002Z",
			});
		});
		startTurn(db, "turn_http_skill_summary", "2026-05-23T02:10:05.003Z");
		startModelCall(db, {
			model_call_id: "model_call_http_skill_summary",
			turn_id: "turn_http_skill_summary",
			provider_id: "fake",
			model_id: "skill-summary-fixture",
			created_at: "2026-05-23T02:10:05.010Z",
		});
		const skillResponse = completeModelCall(db, {
			model_call_id: "model_call_http_skill_summary",
			responses: [
				{
					item_id: "item_http_skill_summary_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_http_skill_summary",
						tool_id: "tool:skill.load",
						arguments_json: {
							name: skillAdversary.text,
							expected_content_hash: skillContentHash,
						},
					},
				},
			],
			stop_reason: "tool_calls",
			terminal_at: "2026-05-23T02:10:05.020Z",
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_http_skill_summary",
			tool_id: "tool:skill.load",
			source: {
				model_call_id: "model_call_http_skill_summary",
				tool_call_item_id: skillResponse.item_ids[0] as string,
			},
			created_at: "2026-05-23T02:10:05.030Z",
		});
		db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: "tool_invocation_http_skill_summary",
				result: {
					ok: true,
					summary: skillAdversary.text,
					structured: {
						kind: "skill.loaded",
						skill_revision_id: skillRevisionId,
						name: skillAdversary.text,
						description: skillAdversary.text,
						preview: skillAdversary.text,
						relative_path: skillAdversary.text,
						diagnostic_path: skillAdversary.text,
						content_hash: skillContentHash,
						resources: {
							has_references: false,
							has_scripts: false,
							diagnostic: skillAdversary.text,
						},
					},
				},
				created_at: "2026-05-23T02:10:05.040Z",
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: "tool_invocation_http_skill_summary",
				outcome: "success",
				prepared_result_item: prepared,
				terminal_at: "2026-05-23T02:10:05.040Z",
			});
		});
		createActorConversation(db, {
			actor_id: "actor_http_stored_fact_error",
			actor_kind: "ordinary",
			parent_actor_id: "actor_http_model_debug",
			conversation_id: "conversation_http_stored_fact_error",
			created_at: "2026-05-23T02:10:05.100Z",
		});
		db.transaction((tx) => {
			const inputItem = appendAcceptedItemInTx(tx, {
				item_id: "item_http_stored_fact_error_input",
				conversation_id: "conversation_http_stored_fact_error",
				item_kind: "user_input",
				text_body: "Create a deliberately incomplete subtype.",
				created_at: "2026-05-23T02:10:05.200Z",
			});
			createTurnInTx(tx, {
				turn_id: "turn_http_stored_fact_error",
				conversation_id: "conversation_http_stored_fact_error",
				input_item_id: inputItem.item_id,
				actor_id: "actor_http_stored_fact_error",
				created_at: "2026-05-23T02:10:05.200Z",
			});
		});
		startTurn(db, "turn_http_stored_fact_error", "2026-05-23T02:10:05.300Z");
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_http_stored_fact_error",
			tool_id: "tool:user.input_request",
			direct: {
				turn_id: "turn_http_stored_fact_error",
				input: { prompt: "Missing current subtype." },
			},
			created_at: "2026-05-23T02:10:06.000Z",
		});
		// Keep the 500 corruption contract, rather than the legitimate starting
		// pre-question state that c643fb0a now renders as an ordinary tool.
		db.transaction((tx) => transitionOperationRunningInTx(tx,
			"tool_invocation_http_stored_fact_error", "2026-05-23T02:10:06.100Z"));
		const httpContext = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const expectedSkillName = materializeUserVisibleToolText(
			skillAdversary.text
		);
			const listener = await listenAppServerNodeHttpServer(httpContext);

		try {
			const detail = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/model_call_http_model_debug`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_model_debug_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/operations/model_call_http_model_debug`,
			);
			const storedFactError = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/tool_invocation_http_stored_fact_error`,
			);
			const interrupted = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/model_call_http_interrupted`,
			);
			const cancelledTool = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/tool_invocation_http_cancelled`,
			);
			const skill = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/tool_invocation_http_skill_summary`,
			);

			expect(detail.statusCode).toBe(200);
			expect(detail.body).toMatchObject({
				status: "ok",
				detail_kind: "model_debug",
				content_refs: [],
				evidence_refs: [],
				view: {
					kind: "model_debug",
					model_call_id: "model_call_http_model_debug",
					provider_id: "openai",
					model_id: "gpt-5.5",
					operation_status: "finished",
					outcome: "failure",
					error: {
						code: "provider_unavailable",
						message: expect.stringContaining("Provider unavailable"),
						message_omitted: true,
						message_omitted_chars: expect.any(Number),
						retryable: true,
						provider_error_code: "temporarily_unavailable",
						provider_status: 503,
						retry_after_ms: 2_000,
						recovery_hint: `X-Api-Key: HTTP_MODEL_RECOVERY_PRIVATE\nInspect ${db.session.db_path}`,
					},
				},
			});
			const serialized = JSON.stringify(detail.body);
			expectModelDebugDetailWithoutRawColumns(serialized);
			expect(serialized).not.toContain("[redacted]");
			expect(serialized).toContain("safe=visible");
			expect(serialized.length).toBeLessThan(20_000);
			// The provider's message is shown as recorded, cut only by the display budget.
			for (const privateValue of privateValues) {
				expect(serialized).toContain(privateValue);
			}
			expect(serialized).toContain(`Project ${db.session.project_root}`);

			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					operation_id: "operation_http_model_debug_missing",
				},
			});
			expectModelDebugDetailWithoutRawColumns(JSON.stringify(missing.body));

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					operation_id: "model_call_http_model_debug",
				},
			});
			expectModelDebugDetailWithoutRawColumns(JSON.stringify(wrongSession.body));

			expect(storedFactError).toMatchObject({
				statusCode: 500,
				body: {
					status: "stored_fact_error",
					session_id: "session_app_server",
					operation_id: "tool_invocation_http_stored_fact_error",
					error: {
						code: "operation_stored_fact_invalid",
						message: "Stored operation facts could not be materialized.",
					},
				},
			});

			expect(interrupted).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					detail_kind: "model_debug",
					view: {
						kind: "model_debug",
						operation_status: "finished",
						outcome: "interrupted",
						stop_reason: expect.stringContaining(
							cancellationAdversary.safeMarker,
						),
						stop_reason_omitted: true,
						cancellation: {
							outcome: "interrupted",
							code: "provider_interrupted",
							message_omitted: true,
							reason_omitted: true,
							retryable: false,
						},
						error: {
							code: "provider_interrupted",
							message_omitted: true,
							retryable: false,
							provider_error_code: "client_cancelled",
							provider_status: 499,
						},
					},
				},
			});
			assertHttpFailureTextFields(interrupted.body, [
				"stop_reason",
				"cancellation.message",
				"cancellation.reason",
				"error.message",
			]);
			expectPublicFailureTextAsRecorded(
				JSON.stringify(interrupted.body),
				cancellationAdversary,
			);

			expect(cancelledTool).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					detail_kind: "tool",
					content_refs: [],
					view: {
						kind: "tool",
						operation_status: "finished",
						outcome: "cancelled",
						cancellation: {
							outcome: "cancelled",
							code: "tool_cancelled",
							message_omitted: true,
							reason_omitted: true,
							retryable: false,
						},
						error: {
							code: "tool_cancelled",
							message_omitted: true,
							reason_omitted: true,
							retryable: false,
						},
					},
				},
			});
			assertHttpFailureTextFields(cancelledTool.body, [
				"cancellation.message",
				"cancellation.reason",
				"error.message",
				"error.reason",
			]);
			expectPublicFailureTextAsRecorded(
				JSON.stringify(cancelledTool.body),
				cancellationAdversary,
			);
			expect(JSON.stringify(cancelledTool.body)).not.toContain(
				'"result_ok":true',
			);

			expect(skill).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					detail_kind: "tool",
					content_refs: [],
					view: {
						kind: "tool",
						tool_id: "tool:skill.load",
						renderer_hint: "skill",
						operation_status: "finished",
						outcome: "success",
						result_ok: true,
						result_summary: expect.stringContaining(skillAdversary.safeMarker),
						result_summary_omitted: true,
						result_summary_omitted_chars: expect.any(Number),
						skill: {
							skill_action: "load",
							skill_name: expectedSkillName.text,
							skill_name_omitted: true,
							skill_name_omitted_chars: expectedSkillName.omittedChars,
							expected_content_hash: skillContentHash,
							content_hash: skillContentHash,
							skill_revision_id: skillRevisionId,
						},
					},
				},
			});
			const skillBody = skill.body as {
				view: {
					result_summary: string;
					result_summary_omitted_chars: number;
					skill: Record<string, unknown>;
				};
			};
			expect(skillBody.view.result_summary.length).toBeLessThanOrEqual(
				USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
			);
			expect(skillBody.view.result_summary_omitted_chars).toBeGreaterThan(0);
			expect(skillBody.view.skill).not.toHaveProperty("result_summary");
			expect(skillBody.view.skill).not.toHaveProperty("description");
			expect(skillBody.view.skill).not.toHaveProperty("preview");
			expect(skillBody.view.skill).not.toHaveProperty("relative_path");
			expect(skillBody.view.skill).not.toHaveProperty("diagnostic_path");
			expectPublicRuntimeValueAsRecorded(skill.body, skillAdversary);
		} finally {
			await listener.close();
		}
	});

	it("serves FileRead and Search details without raw path/result body leakage", async () => {
		const db = await openTempSessionDb();
		appendNativeDirectToolEvent(db, {
			event_id: "evt_http_file_read_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-23T02:20:00.000Z",
			actor_id: "actor_captain",
			conversation_id: "conversation_http_file_search",
			turn_id: "turn_http_file_search",
			operation_id: "tool_invocation_http_file_read",
			payload: {
				tool_invocation_id: "tool_invocation_http_file_read",
				operation_id: "tool_invocation_http_file_read",
				tool_kind: "file",
				tool_id: "tool:file.read",
				invocation_surface: "test",
				input: {
					path: "src/server.java",
					cwd: "/tmp/nimblings-http",
					start_line: 2,
					max_lines: 3,
				},
				provenance: {
					actor_id: "actor_captain",
					conversation_id: "conversation_http_file_search",
					turn_id: "turn_http_file_search",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_http_file_read_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-23T02:20:01.000Z",
			actor_id: "actor_captain",
			conversation_id: "conversation_http_file_search",
			turn_id: "turn_http_file_search",
			operation_id: "tool_invocation_http_file_read",
			payload: {
				tool_invocation_id: "tool_invocation_http_file_read",
				operation_id: "tool_invocation_http_file_read",
				operation_status: "finished",
				outcome: "success",
				artifact_ids: ["content_http_file_read_full"],
				result: {
					ok: true,
					summary: "Read 3 line(s).",
					structured: {
						path: "/tmp/nimblings-http/src/server.java",
						exists: true,
						encoding: "utf8",
						size_bytes: 512,
						line_count: 8,
						range: {
							start_line: 2,
							line_count: 3,
							secret: "HTTP_FILE_READ_RANGE_SECRET",
						},
						preview: "class Server {\n  void run() {}\n}",
						truncated: true,
						sha256: "http_file_read_hash",
						content_ref: "content_http_file_read_full",
					},
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_http_search_grep_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-23T02:21:00.000Z",
			actor_id: "actor_captain",
			conversation_id: "conversation_http_file_search",
			turn_id: "turn_http_file_search",
			operation_id: "tool_invocation_http_search_grep",
			payload: {
				tool_invocation_id: "tool_invocation_http_search_grep",
				operation_id: "tool_invocation_http_search_grep",
				tool_kind: "search",
				tool_id: "tool:search.grep",
				invocation_surface: "test",
				input: {
					query: "target",
					cwd: "/tmp/nimblings-http",
					include: ["src/**/*.java", "HTTP_SEARCH_INCLUDE_SECRET"],
					exclude: ["HTTP_SEARCH_EXCLUDE_SECRET"],
				},
				provenance: {
					actor_id: "actor_captain",
					conversation_id: "conversation_http_file_search",
					turn_id: "turn_http_file_search",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_http_search_grep_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-23T02:21:01.000Z",
			actor_id: "actor_captain",
			conversation_id: "conversation_http_file_search",
			turn_id: "turn_http_file_search",
			operation_id: "tool_invocation_http_search_grep",
			payload: {
				tool_invocation_id: "tool_invocation_http_search_grep",
				operation_id: "tool_invocation_http_search_grep",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Found 2 match(es).",
					contentRefs: ["content_http_search_matches"],
					structured: {
						query: "target",
						effective_cwd: "/tmp/nimblings-http",
						match_count: 2,
						file_count: 1,
						returned_matches: [
							{
								path: "src/server.java",
								line: 2,
								column: 1,
								text: "safe bounded preview",
							},
						],
						preview_matches: [
							{
								path: "/tmp/nimblings-http/src/server.java",
								line_number: 2,
								line: "HTTP_SEARCH_PREVIEW_SECRET",
							},
						],
						truncated: true,
					},
				},
			},
		});
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: "/tmp/nimblings-http",
			db,
			} as AppServerContext);

		try {
			const fileRead = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/tool_invocation_http_file_read`,
			);
			expect(fileRead.statusCode).toBe(200);
			expect(fileRead.body).toMatchObject({
				status: "ok",
				detail_kind: "file_read",
				content_refs: ["content_http_file_read_full"],
				evidence_refs: [
					{
						content_id: "content_http_file_read_full",
						role: "tool.file.read.content",
					},
				],
				view: {
					kind: "file_read",
					tool_invocation_id: "tool_invocation_http_file_read",
					tool_id: "tool:file.read",
					target_path: {
						inside_project: true,
						relative_path: "src/server.java",
					},
					cwd_summary: {
						inside_project: true,
						relative_path: ".",
					},
					range: { start_line: 2, line_count: 3 },
					preview: "class Server {\n  void run() {}\n}",
					content_ref: "content_http_file_read_full",
				},
			});

			const search = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/tool_invocation_http_search_grep`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_file_search_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/operations/tool_invocation_http_file_read`,
			);
			expect(search.statusCode).toBe(200);
			expect(search.body).toMatchObject({
				status: "ok",
				detail_kind: "search",
				content_refs: [],
				evidence_refs: [],
				view: {
					kind: "search",
					tool_invocation_id: "tool_invocation_http_search_grep",
					tool_id: "tool:search.grep",
					search_kind: "grep",
					query: "target",
					cwd_summary: {
						inside_project: true,
						relative_path: ".",
					},
					include: {
						value_kind: "array",
						item_count: 2,
						has_string_values: true,
					},
					exclude: {
						value_kind: "array",
						item_count: 1,
						has_string_values: true,
					},
					records: [
						{
							ordinal: 0,
							path: "src/server.java",
							line: 2,
							column: 1,
							text: "safe bounded preview",
						},
					],
				},
			});

			const serialized = JSON.stringify({
				fileRead: fileRead.body,
				search: search.body,
			});
			expectFileSearchDetailRedacted(serialized, db);

			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					operation_id: "operation_http_file_search_missing",
				},
			});
			expectFileSearchDetailRedacted(JSON.stringify(missing.body), db);

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					operation_id: "tool_invocation_http_file_read",
				},
			});
			expectFileSearchDetailRedacted(JSON.stringify(wrongSession.body), db);
		} finally {
			await listener.close();
		}
	});
});

/** Raw storage columns never reach a detail body; the values themselves are shown as recorded. */
function expectGenericToolDetailWithoutRawColumns(serialized: string): void {
	for (const forbidden of ["input_json", "result_json", "detail_json"]) {
		expect(serialized).not.toContain(forbidden);
	}
}

function expectModelDebugDetailWithoutRawColumns(serialized: string): void {
	for (const forbidden of ["error_json", "detail_json", "request_json", "response_json"]) {
		expect(serialized).not.toContain(forbidden);
	}
}

/**
 * The Parameters section shows the call's own arguments as written (user,
 * paths and values are not rewritten), so a path or argument value
 * may appear there; everything else in the detail must still keep it out.
 */
function withoutParameters(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value, (key, item) => (key === "parameters" ? undefined : item)));
}

function expectFileSearchDetailRedacted(
	text: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	const serialized = JSON.stringify(withoutParameters(JSON.parse(text)));
	for (const forbidden of [
		"/tmp/nimblings-http",
		"HTTP_FILE_READ_RANGE_SECRET",
		"HTTP_SEARCH_INCLUDE_SECRET",
		"HTTP_SEARCH_EXCLUDE_SECRET",
		"HTTP_SEARCH_PREVIEW_SECRET",
		"input_json",
		"result_json",
		"range_json",
		"include_json",
		"exclude_json",
		"preview_matches_json",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

function assertHttpFailureTextFields(
	body: unknown,
	paths: readonly string[],
): void {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new Error("Expected an HTTP Operation detail body.");
	}
	const view = (body as Record<string, unknown>).view;
	if (!view || typeof view !== "object" || Array.isArray(view)) {
		throw new Error("Expected an HTTP Operation detail view.");
	}
	for (const path of paths) {
		const segments = path.split(".");
		const leaf = segments.pop();
		if (!leaf) throw new Error(`Invalid HTTP failure field path ${path}.`);
		let parent: unknown = view;
		for (const segment of segments) {
			parent =
				parent && typeof parent === "object" && !Array.isArray(parent)
					? (parent as Record<string, unknown>)[segment]
					: undefined;
		}
		if (!parent || typeof parent !== "object" || Array.isArray(parent)) {
			throw new Error(`Missing HTTP failure field parent ${path}.`);
		}
		const record = parent as Record<string, unknown>;
		const value = record[leaf];
		expect(typeof value, path).toBe("string");
		expect((value as string).length, path).toBeLessThanOrEqual(
			USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
		);
		expect(record[`${leaf}_omitted`], path).toBe(true);
		expect(record[`${leaf}_omitted_chars`], path).toEqual(expect.any(Number));
		expect(record[`${leaf}_omitted_chars`], path).toBeGreaterThan(0);
	}
}

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}
