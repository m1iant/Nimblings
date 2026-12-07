import { describe, expect, it } from "vitest";

import { readConversationPage } from "../../../../../server";
import { readCaptainCausalHistory } from "../../../../../server/captain/captainCausalHistory";
import {
	completeModelCall,
	completeTurnWithAssistantOutput,
	reasoningItemBody,
	startModelCall,
	startTurn,
} from "../../../../../storage";
import {
	admitConversationTurn,
	freshConversationContext,
} from "../../../../support/fixtures/server/conversationFreshFixture.support";

const at = (second: number) => new Date(Date.UTC(2026, 9, 2, 8, 0, second)).toISOString();

describe("conversation page: reasoning summaries and refusals", () => {
	it("shows a readable reasoning summary as its own item, hides empty summaries, marks refusals and replays reasoning to Captain", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = admitConversationTurn(db, { commandId: "command_reason", itemId: "input_reason", turnId: "turn_reason", text: "Fix the bug.", at: at(0) });
		startTurn(db, turnId, at(1));
		startModelCall(db, { model_call_id: "model_reason", turn_id: turnId, provider_id: "openai", model_id: "gpt-5.6", created_at: at(1) });
		completeModelCall(db, {
			model_call_id: "model_reason",
			responses: [
				{ item_id: "rs_visible", item_kind: "system", json_body: reasoningItemBody({ item_id: "rs_1", summary: ["Plan the fix", "Check tests"], encrypted_content: "enc_1", provider_id: "openai", model_id: "gpt-5.6" }) },
				{ item_id: "rs_silent", item_kind: "system", json_body: reasoningItemBody({ item_id: "rs_2", summary: [], encrypted_content: "enc_2", provider_id: "openai", model_id: "gpt-5.6" }) },
				{ item_id: "msg_refused", item_kind: "assistant_output", text_body: "I can't help with that.", refusal: true },
			],
			terminal_at: at(2),
		});
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId, status: "completed",
			assistant: { conversation_id: "conversation_captain", text: "I can't help with that.", model_call_id: "model_reason" },
			terminal_at: at(2),
		});

		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing conversation page");
		const items = page.recent_turns[0]?.items ?? [];
		expect(page.recent_turns[0]?.input_item?.item_id).toBe("input_reason");
		// Produced items: the readable reasoning item, then the refusal; the summary-less item stays out of the page.
		expect(items.map((item) => item.item_id)).toEqual(["rs_visible", "msg_refused"]);
		const reasoning = items.find((item) => item.item_id === "rs_visible");
		expect(reasoning).toMatchObject({ item_kind: "system", reasoning: { summary: ["Plan the fix", "Check tests"] }, body: { kind: "none" } });
		expect(JSON.stringify(reasoning)).not.toContain("enc_1");
		expect(items.find((item) => item.item_id === "msg_refused")).toMatchObject({ item_kind: "assistant_output", refusal: true, body: { kind: "text", text: "I can't help with that." } });

		// The next Captain Turn replays both reasoning items in response order before the refusal message.
		const nextTurnId = admitConversationTurn(db, { commandId: "command_next", itemId: "input_next", turnId: "turn_next", text: "Try again.", at: at(3) });
		const history = readCaptainCausalHistory(db, "conversation_captain", nextTurnId);
		expect(history.map((item) => `${item.role}:${item.kind}`)).toEqual(["user:message", "assistant:reasoning", "assistant:reasoning", "assistant:message"]);
		expect(history[1]).toMatchObject({ kind: "reasoning", role: "assistant", text: "", reasoning: { item_id: "rs_1", encrypted_content: "enc_1", model_id: "gpt-5.6" } });
		expect(history[3]).toMatchObject({ kind: "message", role: "assistant", text: "I can't help with that." });
	});
});
