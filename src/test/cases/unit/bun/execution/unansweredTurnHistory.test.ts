import { describe, expect, it } from "vitest";
import { readCaptainCausalHistory } from "../../../../../server/captain/captainCausalHistory";
import { prepareAINodeModelRequest } from "../../../../../execution/flowRuns/nodes/aiNodeModelHistory";
import {
	completeModelCall,
	ensureCaptainActorConversation,
	type SessionDbHandle,
	startModelCall,
	startTurn,
	terminalizeTurn,
	turnModelAnswered,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const MODEL = { provider_id: "fake", model_id: "unanswered-history" };

/**
 * One Conversation, in order: an answered Turn, a Turn refused before any model call (an image the
 * model cannot read), a Turn whose only model call failed, a Turn whose context compaction succeeded
 * before its own call was refused, a message stopped before any answer, a Turn whose model answered
 * before it failed, and the current Turn.
 */
function seedConversation(db: SessionDbHandle) {
	const owner = ensureCaptainActorConversation(db);
	const turn = (id: string, text: string) => {
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, { conversation_id: owner.conversation_id, item_kind: "user_input", text_body: text });
			createTurnInTx(tx, { turn_id: id, conversation_id: owner.conversation_id, actor_id: owner.actor_id, input_item_id: item.item_id });
		});
		startTurn(db, id);
		return id;
	};
	const answer = (turnId: string, text: string) => {
		startModelCall(db, { model_call_id: `model_${turnId}`, turn_id: turnId, ...MODEL });
		completeModelCall(db, { model_call_id: `model_${turnId}`, responses: [{ item_kind: "assistant_output", text_body: text }], stop_reason: "stop" });
	};
	const answered = turn("turn_answered", "ANSWERED_MESSAGE");
	answer(answered, "ANSWER_ONE");
	terminalizeTurn(db, { turn_id: answered, status: "completed" });
	const refused = turn("turn_refused", "REFUSED_IMAGE_MESSAGE");
	terminalizeTurn(db, { turn_id: refused, status: "failed" });
	const providerFailed = turn("turn_provider_failed", "PROVIDER_FAILED_MESSAGE");
	startModelCall(db, { model_call_id: "model_provider_failed", turn_id: providerFailed, ...MODEL });
	completeModelCall(db, { model_call_id: "model_provider_failed", outcome: "failure",
		error: { code: "provider_unavailable", message: "The service is down.", retryable: true } });
	terminalizeTurn(db, { turn_id: providerFailed, status: "failed" });
	// The compaction call writes its own summary under the Turn; that is not an answer to the input.
	const compactedThenRefused = turn("turn_compacted_then_refused", "COMPACTED_THEN_REFUSED_MESSAGE");
	startModelCall(db, { model_call_id: "model_compacted_context_compaction_1", turn_id: compactedThenRefused, ...MODEL });
	completeModelCall(db, { model_call_id: "model_compacted_context_compaction_1",
		responses: [{ item_kind: "assistant_output", text_body: "COMPACTION_SUMMARY" }], stop_reason: "stop" });
	terminalizeTurn(db, { turn_id: compactedThenRefused, status: "failed" });
	const stopped = turn("turn_stopped", "STOPPED_MESSAGE");
	terminalizeTurn(db, { turn_id: stopped, status: "cancelled" });
	const answeredThenFailed = turn("turn_answered_then_failed", "ANSWERED_THEN_FAILED_MESSAGE");
	answer(answeredThenFailed, "PARTIAL_ANSWER");
	terminalizeTurn(db, { turn_id: answeredThenFailed, status: "failed" });
	const current = turn("turn_current", "CURRENT_MESSAGE");
	return { owner, refused, providerFailed, compactedThenRefused, stopped, answeredThenFailed, current };
}

describe("Turns that ended before their model answered", () => {
	it("are left out of later Captain requests, while a Turn that answered before failing stays", async () => {
		const db = await openTempSessionDb();
		const seeded = seedConversation(db);
		const history = readCaptainCausalHistory(db, seeded.owner.conversation_id, seeded.current);
		expect(history.map((item) => item.text)).toEqual([
			"ANSWERED_MESSAGE", "ANSWER_ONE", "ANSWERED_THEN_FAILED_MESSAGE", "PARTIAL_ANSWER",
		]);
	});

	it("are left out of later AINode and Teammate requests built from the same Conversation", async () => {
		const db = await openTempSessionDb();
		const seeded = seedConversation(db);
		const request = prepareAINodeModelRequest(db, seeded.current, storageModelRequest());
		const texts = request.input.filter((item) => item.layer === "owning_actor_history").map((item) => item.text);
		expect(texts).toEqual(["ANSWERED_MESSAGE", "ANSWER_ONE", "ANSWERED_THEN_FAILED_MESSAGE", "PARTIAL_ANSWER", "CURRENT_MESSAGE"]);
	});

	it("are recognized by whether the model answered, not by how the Turn ended", async () => {
		const db = await openTempSessionDb();
		const seeded = seedConversation(db);
		expect([seeded.refused, seeded.providerFailed, seeded.compactedThenRefused, seeded.stopped].map((turnId) => turnModelAnswered(db, turnId)))
			.toEqual([false, false, false, false]);
		expect(turnModelAnswered(db, seeded.answeredThenFailed)).toBe(true);
	});
});
