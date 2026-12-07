import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { listInputRequestsSync, readFlowRun } from "../../../../../storage";
import {
	buildInputDraftGraph,
	persistGraphVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server Node HTTP InputRequest answer mutation route", () => {
	it("stores a structured answer through the real listener without echoing it", async () => {
		const db = await openTempSessionDb("session_app_server");
		const graphVersionId = "graph_version_http_input_answer";
		await persistGraphVersion(db, graphVersionId, buildInputDraftGraph());
		const clock = createDeterministicClock({
			now: "2026-05-23T13:30:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("http-input-answer"),
			now: () => clock.tick(),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "client_command_http_input_answer_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_http_input_answer",
				turnId: "turn_http_input_answer_run",
			},
		});
		if (started.status !== "accepted") {
			throw new Error("Expected FlowRun start to be accepted.");
		}
		const flowRunId = started.flowRunId;
		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		expect(await readFlowRun(db, flowRunId)).toMatchObject({
			status: "waiting_input",
			active: true,
		});
		const inputRequest = (await listInputRequestsSync(db, flowRunId))[0];
		if (!inputRequest) throw new Error("Expected pending InputRequest.");
		expect(inputRequest).toMatchObject({
			status: "pending",
		});

		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			executionControlService: services.executionControlService,
		} as AppServerContext);
		const answerText = "HTTP_INPUT_ANSWER_SECRET deploy to staging";
		const answerValue = {
			deployment: { target: answerText, regions: ["cn-north", "cn-east"] },
			approved: true,
		};
		const conflictAnswerText = "HTTP_INPUT_CONFLICT_SECRET do not store";
		const conflictAnswerValue = { deployment: { target: conflictAnswerText } };
		const wrongSessionSecret = "HTTP_INPUT_WRONG_SESSION_SECRET";

		try {
			const wrongSessionInvalidAnswer = await postJson(
				`${listener.url}/sessions/session_other/input-requests/${inputRequest.input_request_id}/answer`,
				{
					client_command_id:
						"client_command_http_input_answer_wrong_session_invalid",
					payload: {
						answer: 7,
						secret: wrongSessionSecret,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_http_input_answer",
							turn_id: "turn_http_input_answer",
						},
					},
				},
			);
			const wrongSession = await postJson(
				`${listener.url}/sessions/session_other/input-requests/${inputRequest.input_request_id}/answer`,
				commandBody(
					"client_command_http_input_answer_wrong_session",
					answerValue,
				),
			);
			expect(await listInputRequestsSync(db, flowRunId)).toContainEqual(
				expect.objectContaining({
					input_request_id: inputRequest.input_request_id,
					status: "pending",
				}),
			);
			const answered = await postJson(
				`${listener.url}/sessions/session_app_server/input-requests/${inputRequest.input_request_id}/answer`,
				commandBody("client_command_http_input_answer", answerValue),
			);
			const answeredInput = (await listInputRequestsSync(db, flowRunId))[0];
			const idempotentRetry = await postJson(
				`${listener.url}/sessions/session_app_server/input-requests/${inputRequest.input_request_id}/answer`,
				commandBody("client_command_http_input_answer", answerValue),
			);
			const commandConflict = await postJson(
				`${listener.url}/sessions/session_app_server/input-requests/${inputRequest.input_request_id}/answer`,
				commandBody(
					"client_command_http_input_answer",
					conflictAnswerValue,
				),
			);
			const finalInput = (await listInputRequestsSync(db, flowRunId))[0];

			expect(wrongSessionInvalidAnswer).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					input_request_id: inputRequest.input_request_id,
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					input_request_id: inputRequest.input_request_id,
				},
			});
			expectInputAnswerCommandRedacted(
				JSON.stringify({
					wrongSessionInvalidAnswer: wrongSessionInvalidAnswer.body,
					wrongSession: wrongSession.body,
				}),
				{
					db,
					answerText,
					wrongSessionSecret,
					graphVersionId,
				},
			);
			expect(answered).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: expect.any(String),
					command_type: "input_request.answer",
					result_ref: {
						kind: "input_request",
						session_id: "session_app_server",
						input_request_id: inputRequest.input_request_id,
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(idempotentRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "input_request",
						session_id: "session_app_server",
						input_request_id: inputRequest.input_request_id,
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
			expect(await readFlowRun(db, flowRunId)).toMatchObject({
				status: "running",
				active: true,
			});
			expect(answeredInput).toMatchObject({
				input_request_id: inputRequest.input_request_id,
				status: "answered",
			});
			expect(finalInput).toMatchObject({
				input_request_id: inputRequest.input_request_id,
				status: "answered",
			});

			expectInputAnswerCommandRedacted(
				JSON.stringify({
					answered: answered.body,
					idempotentRetry: idempotentRetry.body,
					commandConflict: commandConflict.body,
				}),
				{
					db,
					answerText,
					conflictAnswerText,
					wrongSessionSecret,
					graphVersionId,
				},
			);
		} finally {
			await listener.close();
		}
	});
});

function expectInputAnswerCommandRedacted(
	serialized: string,
	input: {
		db: Awaited<ReturnType<typeof openTempSessionDb>>;
		answerText: string;
		conflictAnswerText?: string;
		wrongSessionSecret: string;
		graphVersionId: string;
	},
): void {
	for (const forbidden of [
		input.answerText,
		"HTTP_INPUT_ANSWER_SECRET",
		input.conflictAnswerText,
		"HTTP_INPUT_CONFLICT_SECRET",
		input.wrongSessionSecret,
		"answer_text",
		"prompt",
		"payload_json",
		"diagnostics_json",
		"flow_status",
		"input_requests",
		input.graphVersionId,
		input.db.session.project_root,
		input.db.session.db_path,
	]) {
		if (forbidden === undefined) continue;
		expect(serialized).not.toContain(forbidden);
	}
}

function commandBody(
	clientCommandId: string,
	answer: unknown,
): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload: {
			answer,
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_http_input_answer",
				turn_id: "turn_http_input_answer",
			},
		},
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
