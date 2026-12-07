import { describe, expect, it } from "vitest";

import { createGraphFixtureBuilder } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { writeFlowRunVariable } from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP FlowRun page variables read route", () => {
	it("serves variable summaries and the complete stored value without raw storage columns", async () => {
		const db = await openTempSessionDb("session_app_server");
		const draft = createGraphFixtureBuilder({
			contract: { variables: [{ name: "state", type: "json" }] },
		})
			.start("start")
			.typeScriptNode("writer", {
				code:
					'ctx.variables.set("state", { status: "ready" }); return "done"',
				writes_variables: ["state"],
			})
			.end("end")
			.edge("e_start_writer", "start", "writer")
			.edge("e_writer_end", "writer", "end")
			.build();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_variable_page",
			flowRunId: "flow_run_http_variable_page",
			nodeRunId: "node_run_http_variable_page",
			graphNodeId: "writer",
			draft,
			createdAt: "2026-05-23T13:00:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		writeFlowRunVariable(db, {
			flow_run_id: "flow_run_http_variable_page",
			node_run_id: "node_run_http_variable_page",
			variable_name: "state",
			is_set: true,
			value: {
				status: "ready",
				business_text: "B".repeat(20_000),
				nested: {
					token: "HTTP_FLOW_VARIABLE_SECRET_TOKEN",
					project_root: db.session.project_root,
					db_path: db.session.db_path,
				},
			},
		});

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_variable_page`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_variable_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_variable_page`,
			);
			const contentUrl = `/sessions/session_app_server/flow-runs/flow_run_http_variable_page/variables/state/content`;
			const content = await fetch(`${listener.url}${contentUrl}`);
			const contentText = await content.text();
			const wrongFlowContent = await fetch(`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_variable_missing/variables/state/content`);
			const wrongSessionContent = await fetch(`${listener.url}/sessions/session_other/flow-runs/flow_run_http_variable_page/variables/state/content`);
			const wrongVariableContent = await fetch(`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_variable_page/variables/missing/content`);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				kind: "flow_run",
				session_id: "session_app_server",
				flow_run_id: "flow_run_http_variable_page",
				variables: [
					{
						flow_run_id: "flow_run_http_variable_page",
						graph_version_id: "graph_version_http_variable_page",
						variable_name: "state",
						variable_type: "json",
						is_set: true,
						has_value: true,
						value_kind: "object",
						value_content_url: contentUrl,
						value_preview: { truncated: true },
						value_shape: {
							value_kind: "object",
							key_count: 3,
							keys: ["business_text", "nested", "status"],
							primitive_value_count: 2,
							nested_value_count: 1,
						},
					},
				],
			});
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_variable_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_variable_page",
				},
			});
			expect(content.status).toBe(200);
			expect(content.headers.get("content-type")).toBe("text/plain; charset=utf-8");
			expect(content.headers.get("cache-control")).toBe("private, no-store");
			// The complete value as stored, every nested field included.
			expect(JSON.parse(contentText)).toEqual({
				status: "ready",
				business_text: "B".repeat(20_000),
				nested: { token: "HTTP_FLOW_VARIABLE_SECRET_TOKEN", project_root: db.session.project_root, db_path: db.session.db_path },
			});
		for (const bad of [wrongFlowContent, wrongSessionContent, wrongVariableContent]) expect(bad.status).toBe(404);

			for (const body of [page.body, missing.body, wrongSession.body]) {
				expect(JSON.stringify(body)).not.toContain("value_json");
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
