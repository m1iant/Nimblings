import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { recordGuardFacts } from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { buildOutputGuardDraftGraph } from "../../../../support/harnesses/flowHarness";

describe("server Node HTTP FlowRun page GuardCheck read route", () => {
	it("serves current GuardCheck summaries without raw result bodies", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_guard_page",
			flowRunId: "flow_run_http_guard_page",
			nodeRunId: "node_run_http_guard_page",
			graphNodeId: "candidate",
			draft: buildOutputGuardDraftGraph(),
			createdAt: "2026-05-23T16:00:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		recordGuardFacts(db, {
			node_run_id: "node_run_http_guard_page",
			guard_check_id: "guard_check_http_page",
			guard_id: "output_guard",
			outcome: "failed",
			result: {
				ok: false,
				code: "HTTP_GUARD_RESULT_CODE_SECRET",
				reason: `Guard reason shown to the user ${db.session.project_root} ${db.session.db_path}`,
			},
			created_at: "2026-05-23T16:00:01.000Z",
		});

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_guard_page`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_guard_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_guard_page`,
			);

			expect(page.statusCode).toBe(200);
			// The failed check's reason reaches the attempt through the presentation
			// projection only, with every local path replaced by its display name.
			const attempt = (
				page.body as {
					presentation: {
						visits: Array<{ attempts: Array<{ guard?: { output_guard?: string; reason?: string } }> }>;
					};
				}
			).presentation.visits[0]?.attempts[0];
			expect(attempt?.guard?.output_guard).toBe("failed");
			expect(attempt?.guard?.reason).toMatch(/^Guard reason shown to the user /);
			expect(attempt?.guard?.reason).toContain("session_test.sqlite");
			expect(page.body).toMatchObject({
				status: "ok",
				guard_checks: [
					{
						guard_check_id: "guard_check_http_page",
						guard_id: "output_guard",
						outcome: "failed",
						flow_run_id: "flow_run_http_guard_page",
						node_run_id: "node_run_http_guard_page",
						graph_node_id: "candidate",
						has_result: true,
						result_ok: false,
					},
				],
			});
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_guard_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_guard_page",
				},
			});

			for (const body of [page.body, missing.body, wrongSession.body]) {
				expectGuardCheckRouteWithoutRawBodies(JSON.stringify(body));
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

/** Raw result bodies stay summarized; recorded paths in reasons are shown as written. */
function expectGuardCheckRouteWithoutRawBodies(serialized: string): void {
	for (const forbidden of [
		"result_json",
		"diagnostics_json",
		"repair_action_json",
		"repair_context_json",
		"HTTP_GUARD_RESULT_CODE_SECRET",
		"HTTP_GUARD_DIAGNOSTIC_SECRET",
		"HTTP_GUARD_REPAIR_SECRET",
		"HTTP_GUARD_CONTEXT_SECRET",
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
