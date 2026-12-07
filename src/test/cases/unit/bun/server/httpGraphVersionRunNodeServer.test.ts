import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { listFlowRuns, readFlowRun } from "../../../../../storage";
import {
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server Node HTTP GraphVersion run mutation route", () => {
	it("starts a FlowRun through the real listener without inlining page state", async () => {
		const db = await openTempSessionDb("session_app_server");
		const graphVersionId = "graph_version_http_run";
		await persistGraphVersion(db, graphVersionId);
		const clock = createDeterministicClock({
			now: "2026-05-23T13:00:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("http-graph-version-run"),
			now: () => clock.tick(),
			modelCompletion: () => "HTTP FlowRun fixture.",
		});
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			flowRunService: services.flowRunService,
		} as AppServerContext);

		try {
			const wrongSession = await postJson(
				`${listener.url}/sessions/session_other/graph-versions/${graphVersionId}/runs`,
				commandBody("client_command_http_run_wrong_session", {
					actorId: "actor captain with spaces",
					turnId: "turn_http_run_wrong_session",
				}),
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					graph_version_id: graphVersionId,
				},
			});
			expect(await listFlowRuns(db)).toHaveLength(0);
			expectPublicBodyNotToLeak(wrongSession.body, [
				"actor captain with spaces",
				"invalid_actor_id",
				"payload_json",
				"diagnostics_json",
				"graph_payload_json",
				db.session.project_root,
				db.session.db_path,
			]);

			const runBody = commandBody(
				"client_command_http_run",
				{},
				graphVersionId,
			);
			const accepted = await postJson(
				`${listener.url}/sessions/session_app_server/graph-versions/${graphVersionId}/runs`,
				runBody,
			);

			expect(accepted).toMatchObject({
				statusCode: 200,
				body: {
					status: "accepted",
					command_id: expect.any(String),
					command_type: "graph.run",
					target_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: expect.any(String),
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: expect.any(String),
					},
				},
			});
			const body = accepted.body as {
				target_ref?: { kind?: string; flow_run_id?: string };
				read_model_hint?: { flow_run_id?: string };
			};
			const flowRunId =
				body.target_ref?.kind === "flow_run" ? body.target_ref.flow_run_id : "";
			expect(flowRunId).toBeTruthy();
			expect(body.read_model_hint?.flow_run_id).toBe(flowRunId);
			expect(await readFlowRun(db, flowRunId ?? "")).toMatchObject({
				flow_run_id: flowRunId,
				graph_version_id: graphVersionId,
				status: "queued",
				active: true,
			});
			expect(await listFlowRuns(db)).toHaveLength(1);

			const retry = await postJson(
				`${listener.url}/sessions/session_app_server/graph-versions/${graphVersionId}/runs`,
				runBody,
			);
			expect(retry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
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

			const retryWithDifferentProvenance = await postJson(
				`${listener.url}/sessions/session_app_server/graph-versions/${graphVersionId}/runs`,
				commandBody("client_command_http_run", {
					actorId: "actor_other",
					turnId: "turn_http_run",
				}, graphVersionId),
			);
			expect(retryWithDifferentProvenance).toMatchObject({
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
			expect(await listFlowRuns(db)).toHaveLength(1);

			const serialized = JSON.stringify({
				accepted: accepted.body,
				retry: retry.body,
				retryWithDifferentProvenance: retryWithDifferentProvenance.body,
			});
			expect(serialized).not.toContain("flow_status");
			expect(serialized).not.toContain("active_flow_runs");
			expect(serialized).not.toContain("node_results");
			expect(serialized).not.toContain("output_node_emissions");
			expect(serialized).not.toContain("graph_version_id");
			expect(serialized).not.toContain(graphVersionId);
			expect(serialized).not.toContain("payload_json");
			expect(serialized).not.toContain("diagnostics_json");
			expect(serialized).not.toContain("graph_payload_json");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});
});

function commandBody(
	clientCommandId: string,
	input: { actorId?: string; turnId?: string } = {},
	graphVersionId?: string,
): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload: {
			...(graphVersionId
				? { graph_id: testGraphIdForVersion(graphVersionId) }
				: {}),
			requested_by: {
				actor_id: input.actorId ?? "actor_captain",
				conversation_id: "conversation_http_run",
				turn_id: input.turnId ?? "turn_http_run",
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
