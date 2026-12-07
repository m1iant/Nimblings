import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { createAINodeTurn } from "../../../../../storage";
import {
	buildPromptAINodeDraftGraph,
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP FlowRun page AINode runtime read route", () => {
	it("serves the default AINode Conversation and Turn owner without retired lease metadata", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_ai_runtime",
			flowRunId: "flow_run_http_ai_runtime",
			nodeRunId: "node_run_http_ai_runtime",
			graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Summarize the release gate."),
			createdAt: "2026-05-23T20:00:00.000Z",
		});
		createAINodeTurn(db, {
			node_run_id: "node_run_http_ai_runtime",
			prompt: "Summarize the release gate.",
			conversation_id: "conversation_http_ai_runtime",
			input_item_id: "item_http_ai_runtime_prompt",
			turn_id: "turn_http_ai_runtime",
			created_at: "2026-05-23T20:00:01.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_ai_runtime`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_ai_runtime_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_ai_runtime`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				nodes: expect.arrayContaining([
					expect.objectContaining({
						node_run_id: "node_run_http_ai_runtime",
						graph_node_id: "ai_complete",
						status: "running",
						ai_node_runtime: {
							conversation_id: "conversation_http_ai_runtime",
							turn_id: "turn_http_ai_runtime",
						},
					}),
				]),
				graph: {
					nodes: expect.arrayContaining([
						expect.objectContaining({
							graph_node_id: "ai_complete",
						scope_refs: expect.arrayContaining([
								{
									kind: "conversation",
									session_id: "session_app_server",
									conversation_id: "conversation_http_ai_runtime",
								},
								{
									kind: "conversation_turn",
									session_id: "session_app_server",
									conversation_id: "conversation_http_ai_runtime",
									turn_id: "turn_http_ai_runtime",
								},
							]),
						}),
					]),
				},
			});
			expect(
				(page.body as { nodes: Array<{ ai_node_runtime?: unknown }> }).nodes[0]
					?.ai_node_runtime,
			).not.toHaveProperty("actor_id");
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_ai_runtime_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_ai_runtime",
				},
			});

			for (const body of [page.body, missing.body, wrongSession.body]) {
				expectAINodeRuntimeRouteRedacted(JSON.stringify(body), db);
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

function expectAINodeRuntimeRouteRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"request_json",
		"response_json",
		"error_ref_json",
		"target_context",
		"payload_json",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
