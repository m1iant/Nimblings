import { describe, expect, it } from "vitest";

import { buildLinearDraftGraph } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { recordGuardPolicyDecision } from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { withAbilityRequest } from "../../../../support/harnesses/flowHarness";

describe("server Node HTTP FlowRun page policy read route", () => {
	it("serves policy decision summaries without raw policy or evidence bodies", async () => {
		const db = await openTempSessionDb();
		const draft = withAbilityRequest(
			buildLinearDraftGraph(),
			"ai_complete",
			{ id: "policy:http-flow-page" },
		);
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_policy_page",
			flowRunId: "flow_run_http_policy_page",
			nodeRunId: "node_run_http_policy_page",
			graphNodeId: "ai_complete",
			draft,
			createdAt: "2026-05-23T17:00:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		recordGuardPolicyDecision(db, {
			node_run_id: "node_run_http_policy_page",
			policy_decision_id: "policy_decision_http_page",
			policy_id: "policy:http-flow-page",
			outcome: "denied",
			reason_code: "runtime_unavailable",
			detail: {
				secret_policy_summary: `HTTP_POLICY_SUMMARY_SECRET ${db.session.project_root}`,
				secret_policy_filter: `HTTP_POLICY_FILTER_SECRET ${db.session.db_path}`,
				secret_policy_evidence: "HTTP_POLICY_EVIDENCE_SECRET",
			},
			created_at: "2026-05-23T17:00:01.000Z",
		});

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_policy_page`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_policy_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_policy_page`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				guard_policy_decisions: [
					{
						policy_decision_id: "policy_decision_http_page",
						policy_id: "policy:http-flow-page",
						outcome: "denied",
						reason_code: "runtime_unavailable",
						flow_run_id: "flow_run_http_policy_page",
						node_run_id: "node_run_http_policy_page",
						graph_node_id: "ai_complete",
						has_detail: true,
					},
				],
			});
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_policy_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_policy_page",
				},
			});

			for (const body of [page.body, missing.body, wrongSession.body]) {
				expectPolicyRouteRedacted(JSON.stringify(body), db);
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

function expectPolicyRouteRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"effective_policy_json",
		"visible_ability_summary_json",
		"filtered_json",
		"evidence_json",
		"HTTP_POLICY_SUMMARY_SECRET",
		"HTTP_POLICY_FILTER_SECRET",
		"HTTP_POLICY_EVIDENCE_SECRET",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
