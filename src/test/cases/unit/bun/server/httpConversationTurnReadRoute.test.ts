import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	completeModelCall,
	ensureCaptainActorConversation,
	startModelCall,
	startTurn,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const SOURCE_SECRET_TAIL = "HTTP_TURN_SOURCE_MESSAGE_SECRET_TAIL";
const DIAGNOSTIC_SECRET = "HTTP_TURN_DIAGNOSTIC_SECRET";
const LONG_SOURCE_MESSAGE = `${"Explain the turn-level HTTP route evidence. ".repeat(8)}${SOURCE_SECRET_TAIL}`;

describe("server Node HTTP Conversation Turn read route", () => {
	it("serves full visible message text without provider debug refs or raw storage fields", async () => {
		const db = await openTempSessionDb();
		await appendConversationTurnFixture(db);
		const context: AppServerContext = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/conversations/conversation_http_turn/turns/turn_http_turn`,
			);
			const serialized = JSON.stringify(page.body);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				kind: "conversation_turn",
				session_id: "session_app_server",
				conversation_id: "conversation_http_turn",
				turn_id: "turn_http_turn",
				turn_status: "completed",
				turn: {
					turn_id: "turn_http_turn",
					input_item: {
						item_id: "message_http_turn_source",
						body: expect.objectContaining({
							kind: "text",
							text: LONG_SOURCE_MESSAGE,
							truncated: false,
						}),
					},
					items: [
						expect.objectContaining({
							item_id: "item_http_turn_response",
							item_kind: "assistant_output",
						}),
					],
				},
			});
			expect(serialized).toContain(SOURCE_SECRET_TAIL);
			expect(serialized).not.toContain(DIAGNOSTIC_SECRET);
			expect(serialized).not.toContain("item_http_other_response");
			expect(serialized).not.toContain("content_text");
			expect(serialized).not.toContain('"provider_request_ref":');
			expect(serialized).not.toContain('"provider_response_ref":');
			expect(serialized).not.toContain("diagnostics_json");
			expect(serialized).not.toContain("payload_json");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);

			const wrongConversation = await fetchJson(
				`${listener.url}/sessions/session_app_server/conversations/conversation_other/turns/turn_http_turn`,
			);
			expect(wrongConversation.statusCode).toBe(404);
			expect(wrongConversation.body).toMatchObject({
				status: "not_found",
				session_id: "session_app_server",
				conversation_id: "conversation_other",
				turn_id: "turn_http_turn",
			});
			const wrongConversationSerialized = JSON.stringify(
				wrongConversation.body,
			);
			expect(wrongConversationSerialized).not.toContain(SOURCE_SECRET_TAIL);
			expect(wrongConversationSerialized).not.toContain(DIAGNOSTIC_SECRET);
			expect(wrongConversationSerialized).not.toContain("content_text");
			expect(wrongConversationSerialized).not.toContain(
				'"provider_request_ref":',
			);
			expect(wrongConversationSerialized).not.toContain(
				'"provider_response_ref":',
			);
			expect(wrongConversationSerialized).not.toContain("diagnostics_json");
			expect(wrongConversationSerialized).not.toContain("payload_json");
			expect(wrongConversationSerialized).not.toContain(
				db.session.project_root,
			);
			expect(wrongConversationSerialized).not.toContain(db.session.db_path);

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/conversations/conversation_http_turn/turns/turn_http_turn`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				conversation_id: "conversation_http_turn",
				turn_id: "turn_http_turn",
			});
			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain(SOURCE_SECRET_TAIL);
			expect(wrongSessionSerialized).not.toContain(DIAGNOSTIC_SECRET);
			expect(wrongSessionSerialized).not.toContain("content_text");
			expect(wrongSessionSerialized).not.toContain('"provider_request_ref":');
			expect(wrongSessionSerialized).not.toContain('"provider_response_ref":');
			expect(wrongSessionSerialized).not.toContain("diagnostics_json");
			expect(wrongSessionSerialized).not.toContain("payload_json");
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});
});

async function appendConversationTurnFixture(
	db: SessionDbHandle,
): Promise<void> {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_http_turn",
		conversation_id: "conversation_http_turn",
		title: "HTTP turn conversation",
		created_at: "2026-05-23T07:00:00.000Z",
	});
	appendCompletedTurn(db, {
		turnId: "turn_http_turn",
		inputItemId: "message_http_turn_source",
		inputText: LONG_SOURCE_MESSAGE,
		modelCallId: "model_call_http_turn",
		responseItemId: "item_http_turn_response",
		responseText: "Target Turn response.",
		ordinal: 1,
	});
	appendCompletedTurn(db, {
		turnId: "turn_http_other",
		inputItemId: "message_http_other_source",
		inputText: "Other Turn input.",
		modelCallId: "model_call_http_other_turn",
		responseItemId: "item_http_other_response",
		responseText: DIAGNOSTIC_SECRET,
		ordinal: 2,
	});
}

function appendCompletedTurn(
	db: SessionDbHandle,
	input: {
		turnId: string;
		inputItemId: string;
		inputText: string;
		modelCallId: string;
		responseItemId: string;
		responseText: string;
		ordinal: number;
	},
): void {
	const createdAt = `2026-05-23T07:00:0${input.ordinal}.000Z`;
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: input.inputItemId,
			conversation_id: "conversation_http_turn",
			item_kind: "user_input",
			text_body: input.inputText,
			created_at: createdAt,
		});
		createTurnInTx(tx, {
			turn_id: input.turnId,
			conversation_id: "conversation_http_turn",
			input_item_id: item.item_id,
			actor_id: "actor_http_turn",
			created_at: createdAt,
		});
	});
	startTurn(db, input.turnId, createdAt);
	startModelCall(db, {
		model_call_id: input.modelCallId,
		turn_id: input.turnId,
		provider_id: "fake",
		model_id: "deterministic",
		created_at: createdAt,
	});
	completeModelCall(db, {
		model_call_id: input.modelCallId,
		responses: [
			{
				item_id: input.responseItemId,
				item_kind: "assistant_output",
				text_body: input.responseText,
			},
		],
		terminal_at: createdAt,
	});
	terminalizeTurn(db, {
		turn_id: input.turnId,
		status: "completed",
		terminal_at: createdAt,
	});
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
