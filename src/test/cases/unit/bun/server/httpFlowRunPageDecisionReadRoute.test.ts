import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
	runGraphVersionCommand,
} from "../../../../../server";
import {
	buildDecisionDraftGraph,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server Node HTTP FlowRun page DecisionNode read route", () => {
	it("serves selected branch state with typed decision values and no raw storage bodies", async () => {
		const db = await openTempSessionDb("session_app_server");
		await persistGraphVersion(
			db,
			"graph_version_http_decision_page",
			buildDecisionDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-23T11:00:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("http-decision-page"),
			now: () => clock.tick(),
			modelCompletion: ({ graphNodeId }) => {
				if (graphNodeId === "classifier") return "ship";
				if (graphNodeId === "ship_branch") {
					return "HTTP_DECISION_SELECTED_BRANCH_RESULT";
				}
				return "HTTP_DECISION_UNSELECTED_BRANCH_SECRET";
			},
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		} as AppServerContext;
		const runResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_http_decision_page"),
			graphVersionId: "graph_version_http_decision_page",
			clientCommandId: "client_command_http_decision_page",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_http_decision_page",
				turnId: "turn_http_decision_page",
			},
		});
		const flowRunId =
			runResult.status === "accepted" &&
			runResult.target_ref?.kind === "flow_run"
				? runResult.target_ref.flow_run_id
				: "";
		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/${flowRunId}`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_decision_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/${flowRunId}`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				flow_run_id: flowRunId,
				graph_version_id: "graph_version_http_decision_page",
				flow_status: "succeeded",
				nodes: [
					{ graph_node_id: "start" },
					{ graph_node_id: "classifier" },
					{
						graph_node_id: "decide",
						selected_edge_id: "e_decide_ship",
						decision_value: { value_kind: "string", value: "ship" },
					},
					{ graph_node_id: "ship_branch" },
					{ graph_node_id: "end" },
				],
			});
			const serialized = JSON.stringify(page.body);
			expect(serialized).toContain("HTTP_DECISION_SELECTED_BRANCH_RESULT");
			expect(serialized).not.toContain(
				"HTTP_DECISION_UNSELECTED_BRANCH_SECRET",
			);
			expect(serialized).not.toContain("decision_value_json");
			expect(serialized).not.toContain("diagnostics_json");
			expect(serialized).not.toContain("result_json");
			expect(serialized).not.toContain("payload_json");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);

			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_decision_missing",
				},
			});
			const missingSerialized = JSON.stringify(missing.body);
			expect(missingSerialized).not.toContain(
				"HTTP_DECISION_SELECTED_BRANCH_RESULT",
			);
			expect(missingSerialized).not.toContain(
				"HTTP_DECISION_UNSELECTED_BRANCH_SECRET",
			);
			expect(missingSerialized).not.toContain("decision_value_json");
			expect(missingSerialized).not.toContain("diagnostics_json");
			expect(missingSerialized).not.toContain("result_json");
			expect(missingSerialized).not.toContain("payload_json");
			expect(missingSerialized).not.toContain(db.session.project_root);
			expect(missingSerialized).not.toContain(db.session.db_path);

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: flowRunId,
				},
			});
			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_DECISION_SELECTED_BRANCH_RESULT",
			);
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_DECISION_UNSELECTED_BRANCH_SECRET",
			);
			expect(wrongSessionSerialized).not.toContain("decision_value_json");
			expect(wrongSessionSerialized).not.toContain("diagnostics_json");
			expect(wrongSessionSerialized).not.toContain("result_json");
			expect(wrongSessionSerialized).not.toContain("payload_json");
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});
});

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
