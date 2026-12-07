import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { createMemoryGraphPreviewStore } from "../../../../support/fakes/graphPreviewStoreMemory";
import {
	listFlowRuns,
	listGraphVersions,
	readFlowRun,
	readGraphVersion,
} from "../../../../../storage";
import {
	writeTestGraphPreview,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createGraphFixtureBuilder } from "../../../../support/builders/graph/builder";

const PROMPT_SECRET = "HTTP_CAPTAIN_GRAPH_PROMPT_SECRET";
const DRAFT_PROMPT_SECRET = "HTTP_CAPTAIN_GRAPH_DRAFT_PROMPT_SECRET";
const CONFIRM_SECRET = "HTTP_CAPTAIN_GRAPH_CONFIRM_SECRET";

describe("server Node HTTP Captain/Graph mutation routes", () => {
	it("generates and confirms GraphPreviews through the real listener without starting FlowRuns", async () => {
		const db = await openTempSessionDb();
		const previewId = "graph_preview_http_captain_current";
		const graphId = "graph_http_captain_current";
		const graphPreviewStore = createMemoryGraphPreviewStore();
		const seeded = await writeTestGraphPreview(db, {
			graphPreviewId: previewId,
			graphId,
			draftGraph: createGraphFixtureBuilder()
				.start("start")
				.aiNode("ai_review", {
					context_mode: "fresh",
					label: "Review",
					initial_prompt: `Review the generated workflow. ${DRAFT_PROMPT_SECRET}`,
				})
				.end("end")
				.edge("e_start_review", "start", "ai_review")
				.edge("e_review_end", "ai_review", "end")
				.build(),
			createdByConversationId: "conversation_http_captain_graph",
			createdByTurnId: "turn_http_captain_graph_create",
			graphPreviewStore,
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("GraphPreview confirm must not start FlowRuns");
				},
			},
			graphPreviewStore,
		} satisfies AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const wrongSession = await postJson(
				`${listener.url}/sessions/session_other/graph-previews`,
				commandBody("client_http_captain_graph_wrong_session", {
					prompt_text: PROMPT_SECRET,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_http_captain_graph",
						turn_id: "turn_http_captain_graph_wrong_session",
					},
				}),
			);
			const removedGenerateBody = commandBody(
				"client_http_captain_graph_generate",
				{
					prompt_text: `Create a graph preview. ${PROMPT_SECRET}`,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_http_captain_graph",
						turn_id: "turn_http_captain_graph_generate",
					},
				},
			);
			const removedGenerate = await postJson(
				`${listener.url}/sessions/session_app_server/graph-previews`,
				removedGenerateBody,
			);

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: { status: "not_found" },
			});
			expect(removedGenerate).toMatchObject({
				statusCode: 404,
				body: { status: "not_found" },
			});

			const preview = await fetchJson(
				`${listener.url}/sessions/session_app_server/graph-previews/${previewId}`,
			);
			expect(preview).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					graph_preview_id: previewId,
					validation_summary: { eligible_for_confirmation: true },
				},
			});
			const previewHash = previewHashFrom(preview.body);
			expect(previewHash).toBe(seeded.preview_hash);

			const wrongSessionConfirm = await postJson(
				`${listener.url}/sessions/session_other/graph-previews/confirm`,
				commandBody("client_http_captain_graph_confirm_wrong_session", {
					preview_id: `preview wrong session ${CONFIRM_SECRET}`,
					confirmed: true,
					preview_hash: `hash wrong session ${CONFIRM_SECRET}`,
					source: "webui_graph_preview_confirm",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_http_captain_graph",
						turn_id: "turn_http_captain_graph_confirm_wrong_session",
					},
				}),
			);
			expect(wrongSessionConfirm).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});
			expect(await listGraphVersions(db, { graph_id: graphId })).toHaveLength(
				0,
			);
			expect(await listFlowRuns(db)).toHaveLength(0);
			const confirmBody = commandBody("client_http_captain_graph_confirm", {
				graph_id: graphId,
				preview_id: previewId,
				confirmed: true,
				preview_hash: previewHash,
				source: "webui_graph_preview_confirm",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_http_captain_graph",
					turn_id: "turn_http_captain_graph_confirm",
				},
			});
			const confirmed = await postJson(
				`${listener.url}/sessions/session_app_server/graph-previews/confirm`,
				confirmBody,
			);

			expect(confirmed).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "graph_preview.confirm",
					result_ref: {
						kind: "graph_version",
						session_id: "session_app_server",
						graph_version_id: expect.any(String),
					},
					read_model_hint: {
						kind: "graph_version_page",
						session_id: "session_app_server",
						graph_version_id: expect.any(String),
					},
				},
			});
			const graphVersionId = graphVersionIdFrom(confirmed.body);
			await expect(readGraphVersion(db, graphVersionId)).resolves.toMatchObject(
				{
					graph_version_id: graphVersionId,
				},
			);
			expect(await listGraphVersions(db, { graph_id: graphId })).toHaveLength(
				1,
			);
			const confirmRetry = await postJson(
				`${listener.url}/sessions/session_app_server/graph-previews/confirm`,
				confirmBody,
			);
			expect(confirmRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "graph_version",
						session_id: "session_app_server",
						graph_version_id: graphVersionId,
					},
				},
			});
			expect(await listGraphVersions(db, { graph_id: graphId })).toHaveLength(
				1,
			);
			expect(await listFlowRuns(db)).toHaveLength(0);
			await expect(readFlowRun(db, graphVersionId)).resolves.toBeNull();

			for (const body of [
				wrongSession.body,
				wrongSessionConfirm.body,
				removedGenerate.body,
				confirmed.body,
				confirmRetry.body,
			]) {
				const serialized = JSON.stringify(body);
				expect(serialized).not.toContain(PROMPT_SECRET);
				expect(serialized).not.toContain(DRAFT_PROMPT_SECRET);
				expect(serialized).not.toContain(CONFIRM_SECRET);
				expect(serialized).not.toContain("prompt_text");
				expect(serialized).not.toContain("draft_graph");
				expect(serialized).not.toContain("graph_payload");
				expect(serialized).not.toContain("graph_payload_json");
				expect(serialized).not.toContain("preview_hash");
				expect(serialized).not.toContain("diagnostics_json");
				expect(serialized).not.toContain(db.session.project_root);
				expect(serialized).not.toContain(db.session.db_path);
			}
		} finally {
			await listener.close();
		}
	});
});

function commandBody(
	clientCommandId: string,
	payload: Record<string, unknown>,
): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload,
	};
}

async function postJson(
	url: string,
	body: Record<string, unknown>,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url, {
		method: "POST",
		body: JSON.stringify(body),
	});
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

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

function previewHashFrom(body: unknown): string {
	const value = body as { preview_hash?: unknown };
	if (typeof value.preview_hash !== "string") {
		throw new Error("Expected GraphPreview preview_hash.");
	}
	return value.preview_hash;
}

function graphVersionIdFrom(body: unknown): string {
	const value = body as {
		result_ref?: { kind?: string; graph_version_id?: unknown };
	};
	if (
		value.result_ref?.kind !== "graph_version" ||
		typeof value.result_ref.graph_version_id !== "string"
	) {
		throw new Error("Expected GraphVersion result ref.");
	}
	return value.result_ref.graph_version_id;
}
