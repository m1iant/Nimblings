import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { ensureCaptainActorConversation, startTurn } from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	writeTestGraphPreview,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const PROMPT_SECRET_TAIL = "HTTP_CONVERSATION_PROMPT_SECRET_TAIL";
const LONG_PROMPT = `${"Create a storage-backed conversation preview. ".repeat(8)}${PROMPT_SECRET_TAIL}`;

describe("server Node HTTP Conversation read route", () => {
	it("does not restore the removed GraphPreview projection on a Conversation page", async () => {
		const db = await openTempSessionDb();
		await appendConversationFixture(db);
		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_http_conversation",
			graphId: "graph_http_conversation",
			name: LONG_PROMPT,
			diagnostics: [
				{
					severity: "error",
					code: "GRAPH_COMPILE_INVALID",
					path: "$",
					message: "HTTP_CONVERSATION_DIAGNOSTIC_SECRET",
					details: {
						secret: "HTTP_CONVERSATION_DIAGNOSTIC_STRUCTURED_SECRET",
					},
				},
			],
			eligibleForConfirmation: true,
			createdByActorId: "actor_http_conversation",
			createdByConversationId: "conversation_http_conversation",
			createdByTurnId: "turn_http_conversation",
			createdAt: "2026-05-23T06:00:02.000Z",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/conversations/conversation_http_conversation`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				kind: "conversation",
				session_id: "session_app_server",
				conversation_id: "conversation_http_conversation",
				conversation: {
					owner: {
						kind: "actor",
						actor_id: "actor_http_conversation",
						actor_kind: "captain",
					},
				},
				recent_turns: [
					expect.objectContaining({ turn_id: "turn_http_conversation" }),
				],
			});
			expect(page.body).not.toHaveProperty("latest_graph_preview");

			const serialized = JSON.stringify(page.body);
			expect(serialized).not.toContain(PROMPT_SECRET_TAIL);
			expect(serialized).not.toContain("HTTP_CONVERSATION_DIAGNOSTIC_SECRET");
			expect(serialized).not.toContain(
				"HTTP_CONVERSATION_DIAGNOSTIC_STRUCTURED_SECRET",
			);
			expect(serialized).not.toContain("prompt_text");
			expect(serialized).not.toContain('"feedback":');
			expect(serialized).not.toContain("diagnostics_json");
			expect(serialized).not.toContain("payload_json");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/conversations/conversation_http_conversation`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				conversation_id: "conversation_http_conversation",
			});
			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain(PROMPT_SECRET_TAIL);
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_CONVERSATION_DIAGNOSTIC_SECRET",
			);
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_CONVERSATION_DIAGNOSTIC_STRUCTURED_SECRET",
			);
			expect(wrongSessionSerialized).not.toContain("prompt_text");
			expect(wrongSessionSerialized).not.toContain('"feedback":');
			expect(wrongSessionSerialized).not.toContain("diagnostics_json");
			expect(wrongSessionSerialized).not.toContain("payload_json");
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});
});

async function appendConversationFixture(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): Promise<void> {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_http_conversation",
		conversation_id: "conversation_http_conversation",
		title: "HTTP conversation",
		created_at: "2026-05-23T06:00:00.000Z",
	});
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: "item_http_conversation_prompt",
			conversation_id: "conversation_http_conversation",
			item_kind: "user_input",
			text_body: "Create the Graph preview.",
			created_at: "2026-05-23T06:00:01.000Z",
		});
		createTurnInTx(tx, {
			turn_id: "turn_http_conversation",
			conversation_id: "conversation_http_conversation",
			input_item_id: item.item_id,
			actor_id: "actor_http_conversation",
			created_at: "2026-05-23T06:00:01.000Z",
		});
	});
	startTurn(db, "turn_http_conversation", "2026-05-23T06:00:01.000Z");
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
