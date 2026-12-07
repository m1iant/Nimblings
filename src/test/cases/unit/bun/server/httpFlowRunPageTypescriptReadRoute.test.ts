import { describe, expect, it } from "vitest";

import { createGraphFixtureBuilder } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	completeTypeScriptExecution,
	startTypeScriptExecution,
} from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP FlowRun page TypeScript read route", () => {
	it("serves TypeScript execution summaries without raw result or diagnostic bodies", async () => {
		const db = await openTempSessionDb();
		const draft = createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("ts_node", { code: "return String(21 * 2)" })
			.end("end")
			.edge("e_start_ts", "start", "ts_node")
			.edge("e_ts_end", "ts_node", "end")
			.build();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_ts_page",
			flowRunId: "flow_run_http_ts_page",
			nodeRunId: "node_run_http_ts_page",
			graphNodeId: "ts_node",
			draft,
			createdAt: "2026-05-23T15:00:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		startTypeScriptExecution(db, {
			typescript_execution_id: "typescript_execution_http_page",
			node_run_id: "node_run_http_ts_page",
			input: { source: "return String(21 * 2)" },
			created_at: "2026-05-23T15:00:01.000Z",
		});
		completeTypeScriptExecution(db, {
			typescript_execution_id: "typescript_execution_http_page",
			outcome: "success",
			result: {
				value: "HTTP_TYPESCRIPT_RESULT_SECRET",
				writes: [
					{
						name: "answer",
						value: `HTTP_TYPESCRIPT_WRITE_SECRET ${db.session.project_root}`,
					},
				],
			},
			diagnostics: [
				{
					code: "TS_HTTP_SECRET",
					severity: "info",
					message: `HTTP_TYPESCRIPT_DIAGNOSTIC_SECRET ${db.session.db_path}`,
				},
			],
			terminal_at: "2026-05-23T15:00:02.000Z",
		});

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_ts_page`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_ts_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_ts_page`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				recent_operations: [
					{
						operation_id: "typescript_execution_http_page",
						operation_kind: "typescript",
						operation_status: "finished",
						outcome: "success",
					},
				],
			});
			expect(page.body).not.toHaveProperty("typescript_executions");
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_ts_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_ts_page",
				},
			});

			for (const body of [page.body, missing.body, wrongSession.body]) {
				expectTypeScriptRouteRedacted(JSON.stringify(body), db);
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

function expectTypeScriptRouteRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"result_json",
		"diagnostics_json",
		"HTTP_TYPESCRIPT_RESULT_SECRET",
		"HTTP_TYPESCRIPT_WRITE_SECRET",
		"HTTP_TYPESCRIPT_DIAGNOSTIC_SECRET",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
