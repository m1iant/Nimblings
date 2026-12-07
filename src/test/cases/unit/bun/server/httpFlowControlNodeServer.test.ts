import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { readFlowRun, readStoredEventsSync } from "../../../../../storage";
import {
	persistGraphVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server Node HTTP Flow control mutation routes", () => {
	it("serves pause resume and cancel command results without inlining FlowRun pages", async () => {
		const db = await openTempSessionDb("session_app_server");
		await persistGraphVersion(db, "graph_version_http_flow_control");
		const clock = createDeterministicClock({
			now: "2026-05-23T12:30:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("http-flow-control"),
			now: () => clock.tick(),
			modelCompletion: () => "HTTP flow control fixture.",
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_http_flow_control",
			clientCommandId: "client_command_http_flow_control_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_http_flow_control",
				turnId: "turn_http_flow_control_run",
			},
		});
		if (started.status !== "accepted") {
			throw new Error("Expected FlowRun start to be accepted.");
		}
		const flowRunId = started.flowRunId;
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			executionControlService: services.executionControlService,
		} as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const wrongSession = await postJson(
				`${listener.url}/sessions/session_other/flow-runs/${flowRunId}/pause`,
				commandBody("client_command_http_flow_control_wrong_session", {
					actor_id: "actor captain with spaces",
					turn_id: "turn_http_flow_control_wrong_session",
				}),
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: flowRunId,
				},
			});
			await expect(readFlowRun(db, flowRunId)).resolves.toMatchObject({
				flow_run_id: flowRunId,
				status: "queued",
				active: true,
			});
			expectPublicBodyNotToLeak(wrongSession.body, [
				"actor captain with spaces",
				"invalid_requested_by",
				"payload_json",
				"diagnostics_json",
				"report_ref_json",
				"latest_error_ref_json",
				"graph_version_http_flow_control",
				db.session.project_root,
				db.session.db_path,
			]);

			const paused = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/pause`,
				commandBody("client_command_http_flow_control_pause", {
					turn_id: "turn_http_flow_control_pause",
				}),
			);
			const pausedRow = await readFlowRun(db, flowRunId);
			const pauseEventCount = countFlowRunStatusEvents(db, flowRunId);
			const pauseRetry = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/pause`,
				commandBody("client_command_http_flow_control_pause", {
					turn_id: "turn_http_flow_control_pause",
				}),
			);
			const pauseRetryEventCount = countFlowRunStatusEvents(db, flowRunId);
			const pausePayloadDrift = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/pause`,
				commandBody("client_command_http_flow_control_pause", {
					turn_id: "turn_http_flow_control_pause_payload_drift",
				}),
			);
			const pausePayloadDriftEventCount = countFlowRunStatusEvents(
				db,
				flowRunId,
			);
			const resumed = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/resume`,
				commandBody("client_command_http_flow_control_resume", {
					turn_id: "turn_http_flow_control_resume",
				}),
			);
			const resumedRow = await readFlowRun(db, flowRunId);
			const resumeEventCount = countFlowRunStatusEvents(db, flowRunId);
			const resumeRetry = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/resume`,
				commandBody("client_command_http_flow_control_resume", {
					turn_id: "turn_http_flow_control_resume",
				}),
			);
			const resumeRetryEventCount = countFlowRunStatusEvents(db, flowRunId);
			const resumePayloadDrift = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/resume`,
				commandBody("client_command_http_flow_control_resume", {
					turn_id: "turn_http_flow_control_resume_payload_drift",
				}),
			);
			const resumePayloadDriftEventCount = countFlowRunStatusEvents(
				db,
				flowRunId,
			);
			const cancelled = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/cancel`,
				commandBody("client_command_http_flow_control_cancel", {
					turn_id: "turn_http_flow_control_cancel",
				}),
			);
			const cancelledRow = await readFlowRun(db, flowRunId);
			const cancelEventCount = countFlowRunStatusEvents(db, flowRunId);
			const cancelRetry = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/cancel`,
				commandBody("client_command_http_flow_control_cancel", {
					turn_id: "turn_http_flow_control_cancel",
				}),
			);
			const cancelRetryEventCount = countFlowRunStatusEvents(db, flowRunId);
			const cancelPayloadDrift = await postJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}/cancel`,
				commandBody("client_command_http_flow_control_cancel", {
					turn_id: "turn_http_flow_control_cancel_payload_drift",
				}),
			);
			const cancelPayloadDriftEventCount = countFlowRunStatusEvents(
				db,
				flowRunId,
			);

			expect(paused).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: expect.any(String),
					command_type: "flow_run.pause",
					result_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(pausedRow).toMatchObject({
				flow_run_id: flowRunId,
				status: "paused",
				active: true,
			});
			expect(pauseRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(pauseRetryEventCount).toBe(pauseEventCount);
			expect(pausePayloadDrift).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "flow_run",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(pausePayloadDriftEventCount).toBe(pauseEventCount);
			expect(resumed).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: expect.any(String),
					command_type: "flow_run.resume",
					result_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(resumedRow).toMatchObject({
				flow_run_id: flowRunId,
				status: "queued",
				active: true,
			});
			expect(resumeRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(resumeRetryEventCount).toBe(resumeEventCount);
			expect(resumePayloadDrift).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "flow_run",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(resumePayloadDriftEventCount).toBe(resumeEventCount);
			expect(cancelled).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: expect.any(String),
					command_type: "flow_run.cancel",
					result_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(cancelledRow).toMatchObject({
				flow_run_id: flowRunId,
				status: "cancelled",
				active: false,
			});
			expect(cancelRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(cancelRetryEventCount).toBe(cancelEventCount);
			expect(cancelPayloadDrift).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "flow_run",
						flow_run_id: flowRunId,
					},
				},
			});
			expect(cancelPayloadDriftEventCount).toBe(cancelEventCount);

			const serialized = JSON.stringify({
				paused: paused.body,
				pauseRetry: pauseRetry.body,
				pausePayloadDrift: pausePayloadDrift.body,
				resumed: resumed.body,
				resumeRetry: resumeRetry.body,
				resumePayloadDrift: resumePayloadDrift.body,
				cancelled: cancelled.body,
				cancelRetry: cancelRetry.body,
				cancelPayloadDrift: cancelPayloadDrift.body,
			});
			expect(serialized).not.toContain("payload_json");
			expect(serialized).not.toContain("diagnostics_json");
			expect(serialized).not.toContain("report_ref_json");
			expect(serialized).not.toContain("latest_error_ref_json");
			expect(serialized).not.toContain("flow_status");
			expect(serialized).not.toContain("active_flow_runs");
			expect(serialized).not.toContain("node_results");
			expect(serialized).not.toContain("output_node_emissions");
			expect(serialized).not.toContain("graph_version_http_flow_control");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});
});

function countFlowRunStatusEvents(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	flowRunId: string,
): number {
	return readStoredEventsSync(db).filter(
		(event) =>
			event.event_type.startsWith("flow_run.") &&
			event.subject_kind === "flow_run" &&
			event.subject_id === flowRunId,
	).length;
}

function commandBody(
	clientCommandId: string,
	input: { actor_id?: string; turn_id: string },
): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload: {
			requested_by: {
				actor_id: input.actor_id ?? "actor_captain",
				conversation_id: "conversation_http_flow_control",
				turn_id: input.turn_id,
			},
		},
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
