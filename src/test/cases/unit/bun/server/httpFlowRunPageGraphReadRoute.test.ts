import { describe, expect, it } from "vitest";

import { createGraphFixtureBuilder } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { createFlowRun, startFlowRun } from "../../../../../storage";
import {
	persistGraphVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP FlowRun page graph read route", () => {
	it("shows FlowRun graph fields with their real local paths", async () => {
		const db = await openTempSessionDb();
		const graph = createGraphFixtureBuilder({
			contract: {
				variables: [
					{
						name: "workspace_path",
						type: "string",
						description: `${db.session.project_root}/contract`,
					},
				],
			},
		})
			.start("start")
			.shellNode("shell_local", {
				label: `${db.session.project_root}/node-label ${db.session.db_path}`,
				command: `printf '${db.session.project_root}/secret ${db.session.db_path}'`,
				cwd: `${db.session.project_root}/secret`,
			})
			.end("end")
			.edge(
				"e_start_shell", "start", "shell_local",
			)
			.edge("e_shell_end", "shell_local", "end")
			.build();
		await persistGraphVersion(db, "graph_version_http_flow_graph_paths", graph);
		createFlowRun(db, {
			flow_run_id: "flow_run_http_graph_paths",
			graph_snapshot_id: "graph_version_http_flow_graph_paths",
			created_at: "2026-05-23T13:30:00.000Z",
		});
		startFlowRun(
			db,
			"flow_run_http_graph_paths",
			"2026-05-23T13:30:01.000Z",
		);
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext);

		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_graph_paths`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_graph_paths_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_graph_paths`,
			);

			const serialized = JSON.stringify(page.body);
			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				kind: "flow_run",
				session_id: "session_app_server",
				flow_run_id: "flow_run_http_graph_paths",
				graph_version_id: "graph_version_http_flow_graph_paths",
				graph: {
					view: "flow_run",
					flow_run_id: "flow_run_http_graph_paths",
					graph_version_id: "graph_version_http_flow_graph_paths",
					nodes: expect.arrayContaining([
						expect.objectContaining({
							graph_node_id: "shell_local",
							label: `${db.session.project_root}/node-label ${db.session.db_path}`,
						}),
					]),
					edges: expect.arrayContaining([
						expect.objectContaining({
							edge_id: "e_start_shell",
						}),
					]),
				},
			});
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_graph_paths_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_graph_paths",
				},
			});

			// The page shows the Graph as stored: real paths, no placeholders.
			expect(serialized).toContain(`${db.session.project_root}/node-label`);
			expect(serialized).not.toContain("<project_root>");
			expect(serialized).not.toContain("<session_db_path>");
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
