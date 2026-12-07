import { describe, expect, it } from "vitest";

import { buildLinearDraftGraph } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { failRuntimeException } from "../../../../../storage/sessions/runtimeExceptionFactOwner";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP FlowRun page report read route", () => {
	it("serves terminal Flow and Node summaries without raw errors or a retired report snapshot", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_report_page",
			flowRunId: "flow_run_http_report_page",
			nodeRunId: "node_run_http_report_page",
			graphNodeId: "ai_complete",
			draft: buildLinearDraftGraph(),
			createdAt: "2026-05-23T21:00:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		expect(
			failRuntimeException(db, {
				flow_run_id: "flow_run_http_report_page",
				node_run_id: "node_run_http_report_page",
				error: {
					code: "runtime_exception",
					secret: "HTTP_REPORT_FAILURE_SECRET",
					project_root: db.session.project_root,
					db_path: db.session.db_path,
				},
				terminal_at: "2026-05-23T21:00:02.000Z",
			}),
		).toEqual({ kind: "failed" });

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_report_page`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_report_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_report_page`,
			);

			expect(page.statusCode).toBe(200);
				expect(page.body).toMatchObject({
				status: "ok",
				flow_status: "failed",
				latest_error: {
					code: "node_run_failed",
					details: {
						node_run_id: "node_run_http_report_page",
						graph_node_id: "ai_complete",
						has_error: true,
						error_kind: "object",
					},
				},
				nodes: [
					expect.objectContaining({
						node_run_id: "node_run_http_report_page",
						graph_node_id: "ai_complete",
						status: "failed",
						has_error: true,
						error_kind: "object",
					}),
				],
			});
			expect(page.body).not.toHaveProperty("report");
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_report_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_report_page",
				},
			});

			for (const body of [page.body, missing.body, wrongSession.body]) {
				expectReportRouteRedacted(JSON.stringify(body), db);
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

function expectReportRouteRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"latest_error_ref_json",
		"report_ref_json",
		"error_ref_json",
		"internal_debug",
		"HTTP_REPORT_LATEST_SECRET",
		"HTTP_REPORT_FAILURE_SECRET",
		"HTTP_REPORT_INTERNAL_SECRET",
		"HTTP_REPORT_DIAGNOSTIC_SECRET",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
