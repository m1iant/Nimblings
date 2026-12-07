import { describe, expect, it } from "vitest";

import {
	getConversationTurnPageRoute,
	readConversationTurnPage,
	readElementPage,
} from "../../../../../server";
import {
	createDefaultAINodeConversation,
	startInputRequest,
	startTurn,
} from "../../../../../storage";
import {
	admitConversationTurn,
	completeAssistantTurn,
	freshConversationContext,
} from "../../../../support/fixtures/server/conversationFreshFixture.support";

describe("Fresh AppServer Conversation Turn page", () => {
	it("reads one isolated Turn with one input and concrete dependencies", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = admitConversationTurn(db, {
			commandId: "command_wait",
			itemId: "input_wait",
			turnId: "turn_wait",
			text: "Need an answer",
			at: "2026-09-02T03:00:01.000Z",
		});
		startTurn(db, turnId, "2026-09-02T03:00:02.000Z");
		startInputRequest(db, {
			tool_invocation_id: "input_request_wait",
			direct: { turn_id: turnId, input: { prompt: "Continue?" } },
			created_at: "2026-09-02T03:00:03.000Z",
		});

		const page = await readConversationTurnPage(
			context,
			"conversation_captain",
			turnId,
		);
		expect(page).toMatchObject({
			status: "ok",
			kind: "conversation_turn",
			session_id: "session_test",
			conversation_id: "conversation_captain",
			turn_id: "turn_wait",
			title: "Turn 1",
			turn_status: "waiting_input",
			turn: {
				turn_id: "turn_wait",
				turn_ordinal: 1,
				status: "waiting_input",
				input_item_id: "input_wait",
				input_item: {
					item_id: "input_wait",
					body: { kind: "text", text: "Need an answer" },
				},
				items: [],
				dependencies: [
					{
						kind: "input_request",
						input_request_id: "input_request_wait",
						status: "pending",
					},
				],
			},
		});
		if (page?.status !== "ok") throw new Error("expected Turn page");
		expect(JSON.stringify(page).match(/Need an answer/g)).toHaveLength(1);
		for (const removed of [
			"input_item",
			"items",
			"message_refs",
			"waits",
			"pending_waits",
			"recent_related_messages",
			"projection_health",
		]) {
			 expect(page).not.toHaveProperty(removed);
		}
		await expect(
			readElementPage(
				context,
				"conversation-turn:conversation_captain:turn_wait",
			),
		).resolves.toMatchObject({
			status: "ok",
			page_kind: "conversation_turn",
			body: {
				kind: "conversation_turn",
				turn_id: "turn_wait",
				turn: {
					input_item: { item_id: "input_wait" },
					dependencies: [
						{ kind: "input_request", input_request_id: "input_request_wait" },
					],
				},
			},
		});
	});

	it("rejects cross-Conversation Turns and preserves route isolation", async () => {
		const { db, context } = await freshConversationContext();
		createDefaultAINodeConversation(db, {
			conversation_id: "conversation_other",
			created_at: "2026-09-02T03:00:01.000Z",
		});
		const turnId = admitConversationTurn(db, {
			commandId: "command_done",
			itemId: "input_done",
			turnId: "turn_done",
			text: "Complete",
			at: "2026-09-02T03:00:02.000Z",
		});
		completeAssistantTurn(db, {
			turnId,
			modelCallId: "model_done",
			itemId: "output_done",
			text: "Completed",
			startedAt: "2026-09-02T03:00:03.000Z",
			completedAt: "2026-09-02T03:00:04.000Z",
		});

		await expect(
			readConversationTurnPage(context, "conversation_other", turnId),
		).resolves.toBeNull();
		await expect(
			getConversationTurnPageRoute(context, {
				sessionId: "session_test",
				conversationId: "conversation_other",
				turnId,
			}),
		).resolves.toMatchObject({
			http_status: 404,
			body: {
				status: "not_found",
				conversation_id: "conversation_other",
				turn_id: "turn_done",
			},
		});
		await expect(
			getConversationTurnPageRoute(context, {
				sessionId: "wrong_session",
				conversationId: "conversation_captain",
				turnId,
			}),
		).resolves.toMatchObject({
			http_status: 404,
			body: { status: "not_found", session_id: "wrong_session" },
		});
		await expect(
			getConversationTurnPageRoute(context, {
				sessionId: "session_test",
				conversationId: "conversation_captain",
				turnId: "missing",
			}),
		).resolves.toMatchObject({
			http_status: 404,
			body: { status: "not_found", turn_id: "missing" },
		});
	});
});
