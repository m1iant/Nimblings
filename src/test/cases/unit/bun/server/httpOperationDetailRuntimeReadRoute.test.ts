import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	markFlowRunRunning,
	startInputRequest,
	startNodeRun,
	submitCommand,
} from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP runtime OperationDetail read route", () => {
	it("serves exact Input detail and excludes Guard/Policy from Operation routes", async () => {
		const db = await openTempSessionDb();
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const graph = createGraphFixtureBuilder()
			.start("start")
			.inputNode("input_node", {
				prompt: "HTTP_INPUT_PROMPT_SECRET",
				answer_label: "Target",
			})
			.end("end")
			.edge("edge_start_input", "start", "input_node")
			.edge("edge_input_end", "input_node", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_http_input_detail",
			graph_snapshot_id: "graph_snapshot_http_input_detail",
			graph_json: graphSnapshotDocument(graph),
			created_at: "2026-05-23T12:01:55.000Z",
		});
		createFlowRun(db, {
			flow_run_id: "flow_run_http_input_detail",
			graph_snapshot_id: "graph_snapshot_http_input_detail",
			created_at: "2026-05-23T12:01:56.000Z",
		});
		markFlowRunRunning(
			db,
			"flow_run_http_input_detail",
			"2026-05-23T12:01:57.000Z",
		);
		createNodeRun(db, {
			node_run_id: "node_run_http_input_detail",
			flow_run_id: "flow_run_http_input_detail",
			graph_node_id: "input_node",
			status: "ready",
			created_at: "2026-05-23T12:01:58.000Z",
		});
		startNodeRun(
			db,
			"node_run_http_input_detail",
			"2026-05-23T12:01:59.000Z",
		);
		const request = startInputRequest(db, {
			tool_invocation_id: "input_request_http_detail",
			direct: {
				node_run_id: "node_run_http_input_detail",
				input: {
					prompt: "HTTP_INPUT_PROMPT_SECRET",
					answer_label: "Target",
				},
			},
			created_at: "2026-05-23T12:02:00.000Z",
		});
		expect(
			submitCommand(db, {
				client_command_id: "client_http_input_answer",
				command_type: "input.answer",
				input_request_id: request.input_request_id,
				answer: "HTTP_INPUT_ANSWER_SECRET",
				server_ids: {
					command_id: "command_http_input_answer",
					result_item_id: "result_http_input_answer",
				},
				now: "2026-05-23T12:02:01.000Z",
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const input = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/input_request_http_detail`,
			);
			const guard = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/guard_check_http_detail`,
			);
			const policy = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/policy_decision_http_detail`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_runtime_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/operations/input_request_http_detail`,
			);

			expect(input.statusCode).toBe(200);
			expect(input.body).toMatchObject({
				status: "ok",
				detail_kind: "input",
				view: {
					kind: "input",
					input_request_id: "input_request_http_detail",
					source_kind: "input_node",
					status: "answered",
					question: "HTTP_INPUT_PROMPT_SECRET",
					answer_label: "Target",
					arguments_value: {
						prompt: "HTTP_INPUT_PROMPT_SECRET",
						answer_label: "Target",
					},
					answer_present: true,
					answer_value: "HTTP_INPUT_ANSWER_SECRET",
					answer_command_id: "command_http_input_answer",
					answer_result_kind: "direct_result",
					flow_run_id: "flow_run_http_input_detail",
					node_run_id: "node_run_http_input_detail",
					graph_node_id: "input_node",
				},
			});
			expect(guard).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					operation_id: "guard_check_http_detail",
				},
			});
			expect(policy).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					operation_id: "policy_decision_http_detail",
				},
			});
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					operation_id: "operation_http_runtime_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					operation_id: "input_request_http_detail",
				},
			});

			for (const response of [input, guard, policy, missing, wrongSession]) {
				expectRuntimeDetailRedacted(JSON.stringify(response.body), db);
			}
		} finally {
			await listener.close();
		}
	});
});

function expectRuntimeDetailRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"input_json",
		"answer_text",
		"answer_json",
		"request_hash",
		"payload_json",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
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
