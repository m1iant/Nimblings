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

describe("server Node HTTP FlowRun page input read route", () => {
	it("serves input request summaries without raw prompt or answer bodies", async () => {
		const db = await openTempSessionDb();
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const promptText = `${"http-input-prompt-preview-".repeat(
			1_000,
		)}HTTP_INPUT_PROMPT_SECRET ${db.session.project_root}`;
		const answerText = `${"http-input-answer-preview-".repeat(
			1_000,
		)}HTTP_INPUT_ANSWER_SECRET ${db.session.db_path}`;
		const graph = createGraphFixtureBuilder()
			.start("start")
			.inputNode("input_node", { prompt: "Collect deployment input." })
			.end("end")
			.edge("start_input", "start", "input_node")
			.edge("input_end", "input_node", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_http_input_page",
			graph_snapshot_id: "graph_version_http_input_page",
			graph_json: graphSnapshotDocument(graph),
			created_at: "2026-05-23T14:00:00.000Z",
		});
		createFlowRun(db, {
			flow_run_id: "flow_run_http_input_page",
			graph_snapshot_id: "graph_version_http_input_page",
			created_at: "2026-05-23T14:00:01.000Z",
		});
		markFlowRunRunning(db, "flow_run_http_input_page", "2026-05-23T14:00:02.000Z");
		createNodeRun(db, {
			node_run_id: "node_run_http_input_page",
			flow_run_id: "flow_run_http_input_page",
			graph_node_id: "input_node",
			status: "ready",
			created_at: "2026-05-23T14:00:03.000Z",
		});
		startNodeRun(db, "node_run_http_input_page", "2026-05-23T14:00:04.000Z");
		startInputRequest(db, {
			tool_invocation_id: "input_request_http_page",
			direct: {
				node_run_id: "node_run_http_input_page",
				input: { prompt: promptText, answer_label: "Target" },
			},
			created_at: "2026-05-23T14:00:05.000Z",
		});

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const pending = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_input_page`,
			);
			expect(pending.statusCode).toBe(200);
			expect(pending.body).toMatchObject({
				status: "ok",
				active_operations: [
					{
						operation_id: "input_request_http_page",
						operation_kind: "tool",
						operation_status: "running",
					},
				],
			});
			expectInputRouteRedacted(JSON.stringify(pending.body), db);

			expect(
				submitCommand(db, {
					client_command_id: "client_http_input_page_answer",
					command_type: "input.answer",
					input_request_id: "input_request_http_page",
					answer: { target: answerText, approved: true },
					server_ids: { command_id: "command_http_input_page_answer" },
					now: "2026-05-23T14:00:06.000Z",
				}),
			).toMatchObject({ kind: "accepted" });

			const answered = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_input_page`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_input_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_input_page`,
			);

			expect(answered.body).toMatchObject({
				status: "ok",
				active_operations: [],
				recent_operations: [
					{
						operation_id: "input_request_http_page",
						operation_kind: "tool",
						operation_status: "finished",
						outcome: "success",
					},
				],
			});
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_input_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_input_page",
				},
			});

			for (const body of [answered.body, missing.body, wrongSession.body]) {
				expectInputRouteRedacted(JSON.stringify(body), db);
			}
		} finally {
			await listener.close();
		}
	});
});

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: Record<string, unknown>;
}> {
	const response = await fetch(url);
	expect(response.headers.get("content-type")).toBe("application/json");
	return {
		statusCode: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

function expectInputRouteRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		'"prompt":"',
		"answer_text",
		"HTTP_INPUT_PROMPT_SECRET",
		"HTTP_INPUT_ANSWER_SECRET",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
