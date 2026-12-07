import { describe, expect, it } from "vitest";

import { createGraphFixtureBuilder } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	buildPromptAINodeDraftGraph,
	persistGraphVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const PROMPT_MARKER = "HTTP_GRAPH_VERSION_AUTHORED_TASK";
const PROMPT_TAIL = "HTTP_GRAPH_VERSION_FULL_TASK_TAIL";

describe("server Node HTTP GraphVersion read route", () => {
	it("serves the static GraphVersion page without runtime execution or storage row fields", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_http_page",
			buildPromptAINodeDraftGraph(
				`Inspect this confirmed graph. ${PROMPT_MARKER}\n${"x".repeat(5000)}${PROMPT_TAIL}`,
			),
		);
		const context: AppServerContext = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("GraphVersion HTTP read must not start FlowRuns");
				},
			},
		} as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/graph-versions/graph_version_http_page`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				graph_version_id: "graph_version_http_page",
				graph_payload: {
					contract: { teammate_refs: [] },
					nodes: expect.arrayContaining([
						expect.objectContaining({ graph_node_id: "ai_complete" }),
					]),
				},
				graph: {
					view: "graph_version",
					graph_version_id: "graph_version_http_page",
					nodes: expect.arrayContaining([
						expect.objectContaining({
							graph_node_id: "ai_complete",
							target_ref: {
								kind: "graph_node",
								session_id: "session_app_server",
								graph_version_id: "graph_version_http_page",
								graph_node_id: "ai_complete",
							},
						}),
					]),
				},
				actions: [
					expect.objectContaining({
						action_id: "graph_version.run",
						disabled: false,
					}),
				],
			});
			const body = page.body as GraphVersionHttpBody;
			const task = body.graph.nodes.find(
				(node) => node.graph_node_id === "ai_complete",
			)?.config_preview;
			expect(task).toMatchObject({ label: "Initial task", truncated: true });
			expect(task?.text).toContain(PROMPT_MARKER);
			expect(task?.text.length).toBeLessThanOrEqual(4000);
			expect(JSON.stringify(body.graph)).not.toContain(PROMPT_TAIL);
			const serialized = JSON.stringify(page.body);
			expect(serialized).toContain(PROMPT_MARKER);
			expect(serialized).toContain(PROMPT_TAIL);
			expect(serialized).not.toContain("graph_payload_json");
			expect(serialized).not.toContain("payload_json");
			expect(serialized).not.toContain("diagnostics_json");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/graph-versions/graph_version_http_page`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				graph_version_id: "graph_version_http_page",
			});
			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain(PROMPT_MARKER);
			expect(wrongSessionSerialized).not.toContain(PROMPT_TAIL);
			expect(wrongSessionSerialized).not.toContain("graph_payload_json");
			expect(wrongSessionSerialized).not.toContain("payload_json");
			expect(wrongSessionSerialized).not.toContain("diagnostics_json");
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});

	it("shows GraphPayload fields with their real local paths", async () => {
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
				label: `${db.session.project_root}/node-label`,
				command: `printf '${db.session.project_root}/secret ${db.session.db_path}'`,
				cwd: `${db.session.project_root}/secret`,
			})
			.end("end")
			.edge(
				"e_start_shell", "start", "shell_local",
			)
			.edge("e_shell_end", "shell_local", "end")
			.build();
		await persistGraphVersion(db, "graph_version_http_shell_paths", graph);
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext);

		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/graph-versions/graph_version_http_shell_paths`,
			);

			expect(page.statusCode).toBe(200);
			const serialized = JSON.stringify(page.body);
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

type GraphVersionHttpBody = {
	graph: {
		nodes: Array<{
			graph_node_id: string;
			config_preview?: { label: string; text: string; truncated?: boolean };
		}>;
	};
};
