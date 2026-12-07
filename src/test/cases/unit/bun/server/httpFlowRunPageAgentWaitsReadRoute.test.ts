import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	buildPromptAINodeDraftGraph,
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP FlowRun page agent wait read route", () => {
	it("does not restore removed child queue or Turn-wait projections", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_agent_wait",
			flowRunId: "flow_run_http_agent_wait",
			nodeRunId: "node_run_http_agent_wait_parent",
			graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Delegate the implementation."),
			createdAt: "2026-05-23T18:00:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_agent_wait`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_agent_wait_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_agent_wait`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				flow_run_id: "flow_run_http_agent_wait",
				flow_status: "running",
			});
			expect(page.body).not.toHaveProperty("pending_agent_turn_waits");
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_agent_wait_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_agent_wait",
				},
			});

			expectAgentWaitRouteRedacted(
				JSON.stringify([page.body, missing.body, wrongSession.body]),
				db,
			);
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

function expectAgentWaitRouteRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	const forbidden = [
		"pending_agent_turn_waits",
		"conversation_turn_wait",
		"child_turn_queue_item",
		"execution_policy_json",
		db.session.project_root,
		db.session.db_path,
	];
	expect(forbidden.filter((value) => serialized.includes(value))).toEqual([]);
}
