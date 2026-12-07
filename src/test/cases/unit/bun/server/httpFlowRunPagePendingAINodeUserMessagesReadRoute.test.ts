import { describe, expect, it } from "vitest";

import { createGraphFixtureBuilder } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	createAINodeTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP FlowRun page pending AINode user messages read route", () => {
	it("serves queued user-message summaries without raw message bodies or local paths", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_pending_ai_node_message",
			flowRunId: "flow_run_http_pending_ai_node_message",
			nodeRunId: "node_run_http_pending_ai_node_message",
			graphNodeId: "ai_interact",
			draft: interactiveAINodeDraftGraph(),
			createdAt: "2026-05-23T19:00:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const safePreviewPrefix = "Queue this follow-up after the active turn. ";
		const messageText = `${safePreviewPrefix}${"safe-padding-".repeat(
			40,
		)}HTTP_PENDING_AI_NODE_MESSAGE_SECRET ${db.session.project_root} ${
			db.session.db_path
		}`;

		appendWaitingAINodeTurn(db);
		appendPendingUserInput(db, messageText);

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_pending_ai_node_message`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_pending_ai_node_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_pending_ai_node_message`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				nodes: expect.arrayContaining([
					expect.objectContaining({
						node_run_id: "node_run_http_pending_ai_node_message",
						graph_node_id: "ai_interact",
						status: "running",
						pending_ai_node_user_message_count: 1,
						ai_node_interaction: expect.objectContaining({
							state: "waiting_interaction",
							can_send_message: true,
							can_continue: false,
							blocked_reason: "queued_guidance",
							actions: expect.arrayContaining([
								expect.objectContaining({
									action_id: "ai_node.continue",
									disabled: true,
								}),
							]),
						}),
					}),
				]),
				pending_ai_node_user_messages: [
					{
						input_item_id: "message_http_pending_ai_node_user",
						flow_run_id: "flow_run_http_pending_ai_node_message",
						node_run_id: "node_run_http_pending_ai_node_message",
						conversation_id: "conversation_http_pending_ai_node_message",
						command_id: "command_http_pending_ai_node_user_message",
						status: "queued",
						queue_position: 0,
						message_preview: {
							text: expect.stringContaining(safePreviewPrefix),
							truncated: true,
							max_chars: 400,
						},
					},
				],
			});
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_pending_ai_node_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_pending_ai_node_message",
				},
			});

			for (const body of [page.body, missing.body, wrongSession.body]) {
				expectPendingAINodeMessageRouteRedacted(JSON.stringify(body), db);
			}
		} finally {
			await listener.close();
		}
	});
});

function appendWaitingAINodeTurn(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	const turn = createAINodeTurn(db, {
		node_run_id: "node_run_http_pending_ai_node_message",
		prompt: "Discuss the deployment plan.",
		conversation_id: "conversation_http_pending_ai_node_message",
		input_item_id: "item_http_pending_ai_node_initial",
		turn_id: "turn_http_pending_ai_node_message",
		created_at: "2026-05-23T19:00:02.000Z",
	});
	terminalizeTurn(db, {
		turn_id: turn.turn_id,
		status: "completed",
		terminal_at: "2026-05-23T19:00:03.000Z",
	});
}

function appendPendingUserInput(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	messageText: string,
): void {
	const accepted = submitCommand(
		db,
		{
			client_command_id: "client_command_http_pending_ai_node_user_message",
			command_type: "ainode.send_message",
			conversation_id: "conversation_http_pending_ai_node_message",
			input: { text: messageText },
			server_ids: {
				command_id: "command_http_pending_ai_node_user_message",
				input_item_id: "message_http_pending_ai_node_user",
			},
			now: "2026-05-23T19:00:04.000Z",
		},
		{
			aiNodeAdmissionTarget: {
				flow_run_id: "flow_run_http_pending_ai_node_message",
				node_run_id: "node_run_http_pending_ai_node_message",
			},
		},
	);
	if (accepted.kind !== "accepted") {
		throw new Error(`HTTP AINode Command admission was ${accepted.kind}.`);
	}
}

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

function expectPendingAINodeMessageRouteRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"content_text",
		"HTTP_PENDING_AI_NODE_MESSAGE_SECRET",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

function interactiveAINodeDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_interact", {
			label: "Interactive AI",
			initial_prompt: "Discuss the deployment plan.",
			context_mode: "fresh",
		})
		.end("end")
		.edge("e_start_ai", "start", "ai_interact")
		.edge("e_ai_end", "ai_interact", "end")
		.build();
}
