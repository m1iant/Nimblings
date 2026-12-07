import { describe, expect, it } from "vitest";

import { createGraphFixtureBuilder } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { createMemoryGraphPreviewStore } from "../../../../support/fakes/graphPreviewStoreMemory";
import {
	writeTestGraphPreview,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const DIAGNOSTIC_SECRET = "HTTP_GRAPH_PREVIEW_DIAGNOSTIC_SECRET";
const GRAPH_NAME = "HTTP graph preview diagnostic";

describe("server Node HTTP GraphPreview read route", () => {
	it("serves bounded preview diagnostics without raw body leakage", async () => {
		const db = await openTempSessionDb("session_app_server");
		const graphPreviewStore = createMemoryGraphPreviewStore();
		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_http_body_free",
			graphId: "graph_http_body_free",
			name: GRAPH_NAME,
			diagnostics: [
				{
					severity: "error",
					code: "GRAPH_COMPILE_INVALID",
					path: "$.nodes[0].config",
					message: "HTTP GraphPreview diagnostic.",
					details: {
						secret: DIAGNOSTIC_SECRET,
						nested: { value: "HTTP_GRAPH_PREVIEW_NESTED_SECRET" },
					},
				},
			],
			eligibleForConfirmation: false,
			createdByActorId: "actor_captain",
			createdByConversationId: "conversation_graph_preview_http",
			createdByTurnId: "turn_graph_preview_http",
			createdAt: "2026-05-23T10:00:00.000Z",
			graphPreviewStore,
		});
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			graphPreviewStore,
		} as AppServerContext);

		try {
			const preview = await fetchJson(
				`${listener.url}/sessions/session_app_server/graph-previews/graph_preview_http_body_free`,
			);

			expect(preview.statusCode).toBe(200);
			expect(preview.body).toMatchObject({
				status: "invalid",
				graph_preview_id: "graph_preview_http_body_free",
				name: GRAPH_NAME,
				diagnostics: [
					{
						code: "GRAPH_COMPILE_INVALID",
						details: {
							details_shape: {
								value_kind: "object",
								keys: ["nested", "secret"],
								has_string_values: true,
								has_object_values: true,
							},
						},
					},
				],
			});
			const serialized = JSON.stringify(preview.body);
			expect(serialized).not.toContain(DIAGNOSTIC_SECRET);
			expect(serialized).not.toContain("HTTP_GRAPH_PREVIEW_NESTED_SECRET");
			expect(serialized).not.toContain("prompt_text");
			expect(serialized).not.toContain('"feedback":');
			expect(serialized).not.toContain("diagnostics_json");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/graph-previews/graph_preview_http_body_free`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				graph_preview_id: "graph_preview_http_body_free",
			});
			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain(DIAGNOSTIC_SECRET);
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_GRAPH_PREVIEW_NESTED_SECRET",
			);
			expect(wrongSessionSerialized).not.toContain("prompt_text");
			expect(wrongSessionSerialized).not.toContain('"feedback":');
			expect(wrongSessionSerialized).not.toContain("diagnostics_json");
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});

	it("shows DraftGraph fields with their real local paths", async () => {
		const db = await openTempSessionDb("session_app_server");
		const graphPreviewStore = createMemoryGraphPreviewStore();
		const draftGraph = createGraphFixtureBuilder({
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
		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_http_shell_paths",
			graphId: "graph_http_shell_paths",
			draftGraph,
			createdByActorId: "actor_captain",
			createdByConversationId: "conversation_graph_preview_http",
			createdByTurnId: "turn_graph_preview_http",
			createdAt: "2026-05-23T10:10:00.000Z",
			graphPreviewStore,
		});
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			graphPreviewStore,
		} as AppServerContext);

		try {
			const preview = await fetchJson(
				`${listener.url}/sessions/session_app_server/graph-previews/graph_preview_http_shell_paths`,
			);

			expect(preview.statusCode).toBe(200);
			const serialized = JSON.stringify(preview.body);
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
