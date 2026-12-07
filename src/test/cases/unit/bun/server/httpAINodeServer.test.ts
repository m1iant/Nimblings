import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	type AppServerContext,
	createAppServerContextWithoutCaptain,
	listenAppServerNodeHttpServer,
	runGraphVersionCommand,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	listNodeResultsSync,
	listNodeRunsSync,
	readFlowRun,
} from "../../../../../storage";
import {
	appendCaptainActor,
	drainAppServerRuntime,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { listConversationItems } from "../../../../support/harnesses/storageHarness";

describe("server Node HTTP AINode mutation routes", () => {
	it("submits waiting AINode messages through the real listener without echoing message text", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_http_ai_node_message";
		const conversationId = "conversation_http_ai_node_message";
		await appendCaptainActor(db, {
			conversationId,
			occurredAt: "2026-05-23T14:00:00.000Z",
		});
		await persistGraphVersion(
			db,
			graphVersionId,
			interactiveAINodeDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-23T14:00:01.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("http-ai-node-message"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "http_ai_node_message_complete",
						match: { contains_text: "HTTP_AI_NODE_MESSAGE_SECRET" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_http_ai_node_message_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "HTTP AINode message accepted.",
									},
								},
							},
						],
					},
					{
						script_id: "http_ai_node_message_wait",
						match: { contains_text: "Discuss the deployment plan." },
						events: [
							{
								kind: "text_delta",
								text: "The deployment plan is waiting for review.",
							},
						],
					},
				],
			}),
		});
		const flowRunId = await startRun(context, {
			graphVersionId,
			clientCommandId: "client_command_http_ai_node_message_run",
			conversationId,
			turnId: "turn_http_ai_node_message_run",
		});
		// The node ended its reply in plain text and waits for the user.
		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"waiting_input",
		);
		const waitingNodeRun = await readAINodeRun(context, flowRunId);
		const listener = await listenAppServerNodeHttpServer(context);
		const messageText = "HTTP_AI_NODE_MESSAGE_SECRET deploy to staging";
		const conflictMessageText =
			"HTTP_AI_NODE_MESSAGE_CONFLICT_SECRET do not store";
		const wrongSessionMessageText =
			"HTTP_AI_NODE_WRONG_SESSION_MESSAGE_SECRET should not be parsed";

		try {
			const wrongSession = await postJson(
				`${listener.url}/sessions/session_other/ai-nodes/${waitingNodeRun.node_run_id}/messages`,
				commandBody("client_command_http_ai_node_message_wrong_session", {
					message_text: wrongSessionMessageText,
					mode: "not_a_valid_ai_node_message_mode",
					expected_active_turn_id: waitingNodeRun.turn_id,
					requested_by: {
						actor_id: "actor captain with spaces",
						conversation_id: conversationId,
						turn_id: "turn_http_ai_node_message_wrong_session",
					},
				}),
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					node_run_id: waitingNodeRun.node_run_id,
				},
			});
			expect(
				listConversationItems(db, {
					conversation_id: conversationId,
				}),
			).not.toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						text_body: wrongSessionMessageText,
					}),
				]),
			);
			expectPublicBodyNotToLeak(wrongSession.body, [
				wrongSessionMessageText,
				"HTTP_AI_NODE_WRONG_SESSION_MESSAGE_SECRET",
				"message_text",
				"not_a_valid_ai_node_message_mode",
				"invalid_ai_node_message_mode",
				"actor captain with spaces",
				"payload_json",
				graphVersionId,
				db.session.project_root,
				db.session.db_path,
			]);

			const submitted = await postJson(
				`${listener.url}/sessions/session_app_server/ai-nodes/${waitingNodeRun.node_run_id}/messages`,
				commandBody("client_command_http_ai_node_message", {
					message_text: messageText,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: conversationId,
						turn_id: "turn_http_ai_node_message",
					},
				}),
			);
			const idempotentRetry = await postJson(
				`${listener.url}/sessions/session_app_server/ai-nodes/${waitingNodeRun.node_run_id}/messages`,
				commandBody("client_command_http_ai_node_message", {
					message_text: messageText,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: conversationId,
						turn_id: "turn_http_ai_node_message",
					},
				}),
			);
			const commandConflict = await postJson(
				`${listener.url}/sessions/session_app_server/ai-nodes/${waitingNodeRun.node_run_id}/messages`,
				commandBody("client_command_http_ai_node_message", {
					message_text: conflictMessageText,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: conversationId,
						turn_id: "turn_http_ai_node_message_conflict",
					},
				}),
			);

			expect(submitted).toMatchObject({
				statusCode: 200,
				body: {
					status: "accepted",
					command_id: expect.any(String),
					command_type: "ai_node.message",
				},
			});
			expect(idempotentRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "message",
						session_id: "session_app_server",
						conversation_id: waitingNodeRun.conversation_id,
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(commandConflict).toMatchObject({
				statusCode: 200,
				body: {
					status: "command_conflict",
					existing_command_id: expect.any(String),
					reason: "request_hash_mismatch",
				},
			});
			expect(
				listConversationItems(db, {
					conversation_id: waitingNodeRun.conversation_id,
				}),
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						item_kind: "user_input",
						text_body: messageText,
					}),
				]),
			);
			expect(
				listConversationItems(db, {
					conversation_id: waitingNodeRun.conversation_id,
				}),
			).not.toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						text_body: conflictMessageText,
					}),
				]),
			);
			await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
				"succeeded",
			);
			await expect(await listNodeResultsSync(db, flowRunId)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						node_run_id: waitingNodeRun.node_run_id,
						result_text: "HTTP AINode message accepted.",
					}),
				]),
			);
			expectPublicBodyNotToLeak(submitted.body, [
				messageText,
				"HTTP_AI_NODE_MESSAGE_SECRET",
				"message_text",
				"payload_json",
				"node_results",
				graphVersionId,
				db.session.project_root,
				db.session.db_path,
			]);
			expectPublicBodyNotToLeak(
				{
					idempotentRetry: idempotentRetry.body,
					commandConflict: commandConflict.body,
				},
				[
					messageText,
					conflictMessageText,
					"HTTP_AI_NODE_MESSAGE_SECRET",
					"HTTP_AI_NODE_MESSAGE_CONFLICT_SECRET",
					"message_text",
					"payload_json",
					"node_results",
					graphVersionId,
					db.session.project_root,
					db.session.db_path,
				],
			);
		} finally {
			await listener.close();
		}
	});

	it("continues waiting AINodes through the real listener without echoing handoff text", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_http_ai_node_continue";
		const conversationId = "conversation_http_ai_node_continue";
		await appendCaptainActor(db, {
			conversationId,
			occurredAt: "2026-05-23T14:30:00.000Z",
		});
		await persistGraphVersion(
			db,
			graphVersionId,
			interactiveAINodeDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-23T14:30:01.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("http-ai-node-continue"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "http_ai_node_continue_wait",
						match: { contains_text: "Discuss the deployment plan." },
						events: [
							{
								kind: "text_delta",
								text: "The deployment plan is ready for continue.",
							},
						],
					},
				],
			}),
		});
		const flowRunId = await startRun(context, {
			graphVersionId,
			clientCommandId: "client_command_http_ai_node_continue_run",
			conversationId,
			turnId: "turn_http_ai_node_continue_run",
		});
		// The node ended its reply in plain text and waits for the user.
		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"waiting_input",
		);
		const waitingNodeRun = await readAINodeRun(context, flowRunId);
		const listener = await listenAppServerNodeHttpServer(context);
		const handoffText =
			"HTTP_AI_NODE_CONTINUE_SECRET proceed with reviewed deployment";
		const conflictHandoffText =
			"HTTP_AI_NODE_CONTINUE_CONFLICT_SECRET do not store";
		const wrongSessionHandoffText =
			"HTTP_AI_NODE_WRONG_SESSION_CONTINUE_SECRET should not be parsed";

		try {
			const wrongSession = await postJson(
				`${listener.url}/sessions/session_other/ai-nodes/${waitingNodeRun.node_run_id}/continue`,
				commandBody("client_command_http_ai_node_continue_wrong_session", {
					handoff_text: { raw: wrongSessionHandoffText },
					requested_by: {
						actor_id: "actor captain with spaces",
						conversation_id: conversationId,
						turn_id: "turn_http_ai_node_continue_wrong_session",
					},
				}),
			);

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					node_run_id: waitingNodeRun.node_run_id,
				},
			});
			await expect(await listNodeResultsSync(db, flowRunId)).not.toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						result_text: wrongSessionHandoffText,
					}),
				]),
			);
			await expect(readFlowRun(db, flowRunId)).resolves.toMatchObject({
				status: "waiting_input",
				active: true,
			});
			expectPublicBodyNotToLeak(wrongSession.body, [
				wrongSessionHandoffText,
				"HTTP_AI_NODE_WRONG_SESSION_CONTINUE_SECRET",
				"handoff_text",
				"invalid_handoff_text",
				"actor captain with spaces",
				"payload_json",
				graphVersionId,
				db.session.project_root,
				db.session.db_path,
			]);

			const continued = await postJson(
				`${listener.url}/sessions/session_app_server/ai-nodes/${waitingNodeRun.node_run_id}/continue`,
				commandBody("client_command_http_ai_node_continue", {
					handoff_text: handoffText,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: conversationId,
						turn_id: "turn_http_ai_node_continue",
					},
				}),
			);
			const idempotentRetry = await postJson(
				`${listener.url}/sessions/session_app_server/ai-nodes/${waitingNodeRun.node_run_id}/continue`,
				commandBody("client_command_http_ai_node_continue", {
					handoff_text: handoffText,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: conversationId,
						turn_id: "turn_http_ai_node_continue",
					},
				}),
			);
			const commandConflict = await postJson(
				`${listener.url}/sessions/session_app_server/ai-nodes/${waitingNodeRun.node_run_id}/continue`,
				commandBody("client_command_http_ai_node_continue", {
					handoff_text: conflictHandoffText,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: conversationId,
						turn_id: "turn_http_ai_node_continue_conflict",
					},
				}),
			);

			expect(continued).toMatchObject({
				statusCode: 200,
				body: {
					status: "accepted",
					command_id: expect.any(String),
					command_type: "ai_node.continue",
				},
			});
			expect(idempotentRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "node_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
						node_run_id: waitingNodeRun.node_run_id,
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(commandConflict).toMatchObject({
				statusCode: 200,
				body: {
					status: "command_conflict",
					existing_command_id: expect.any(String),
					reason: "request_hash_mismatch",
				},
			});
			// Continue resumed the node, which answered in plain text again and waits for the user.
			await expect(readFlowRun(db, flowRunId)).resolves.toMatchObject({
				status: "waiting_input",
				active: true,
			});
			expect(
				listConversationItems(db, {
					conversation_id: waitingNodeRun.conversation_id,
				}),
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						item_kind: "user_input",
						text_body: handoffText,
					}),
				]),
			);
			await expect(await listNodeResultsSync(db, flowRunId)).not.toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						result_text: conflictHandoffText,
					}),
				]),
			);
			expectPublicBodyNotToLeak(continued.body, [
				handoffText,
				"HTTP_AI_NODE_CONTINUE_SECRET",
				"handoff_text",
				"payload_json",
				"node_results",
				graphVersionId,
				db.session.project_root,
				db.session.db_path,
			]);
			expectPublicBodyNotToLeak(
				{
					idempotentRetry: idempotentRetry.body,
					commandConflict: commandConflict.body,
				},
				[
					handoffText,
					conflictHandoffText,
					"HTTP_AI_NODE_CONTINUE_SECRET",
					"HTTP_AI_NODE_CONTINUE_CONFLICT_SECRET",
					"handoff_text",
					"payload_json",
					"node_results",
					graphVersionId,
					db.session.project_root,
					db.session.db_path,
				],
			);
		} finally {
			await listener.close();
		}
	});
});

async function startRun(
	context: AppServerContext,
	input: {
		graphVersionId: string;
		clientCommandId: string;
		conversationId: string;
		turnId: string;
	},
): Promise<string> {
	const result = await runGraphVersionCommand(context, {
		graphId: testGraphIdForVersion(input.graphVersionId),
		graphVersionId: input.graphVersionId,
		clientCommandId: input.clientCommandId,
		requestedBy: {
			actorId: "actor_captain",
			conversationId: input.conversationId,
			turnId: input.turnId,
		},
	});
	if (result.status !== "accepted" || result.target_ref?.kind !== "flow_run") {
		throw new Error("Expected GraphVersion run to be accepted.");
	}
	return result.target_ref.flow_run_id;
}

async function readAINodeRun(
	context: AppServerContext,
	flowRunId: string,
) {
	const nodeRun = (await listNodeRunsSync(context.db, flowRunId)).find(
		(row) => row.graph_node_id === "ai_interact",
	);
	if (!nodeRun) throw new Error("Expected interactive AINode NodeRun.");
	if (!nodeRun.conversation_id) {
		throw new Error("Expected interactive AINode conversation identity.");
	}
	return { ...nodeRun, conversation_id: nodeRun.conversation_id };
}

function interactiveAINodeDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_interact", {
			label: "Interactive AI",
			initial_prompt: "Discuss the deployment plan.",
			context_mode: "fresh",
		})
		.end("end")
		.edge("e_start_ai", "start", "ai_interact")
		.edge("e_ai_end", "ai_interact", "end")
		.build();
}

function commandBody(
	clientCommandId: string,
	payload: Record<string, unknown>,
): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload,
	};
}

async function postJson(
	url: string,
	body: Record<string, unknown>,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url, {
		method: "POST",
		body: JSON.stringify(body),
	});
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function expectPublicBodyNotToLeak(
	body: unknown,
	terms: readonly string[],
): void {
	const serialized = JSON.stringify(body);
	for (const term of terms) {
		expect(serialized).not.toContain(term);
	}
}
