import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readConversationPage } from "../../../../../server";
import { readConversationTurnPage } from "../../../../../server/conversations/conversationTurnPages";
import {
	completeModelCall,
	completeTurnWithAssistantOutput,
	startModelCall,
	startTurn,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import { ConversationTurnFailureRow } from "../../../../../webUI/conversations/conversationTurnLifecycleRow";
import { admitConversationTurn, freshConversationContext } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const LEGACY_FALLBACK = "I couldn't complete this request because the model call failed. Please try again.";

function startCaptainTurn(db: SessionDbHandle, suffix = "failure") {
	const turnId = admitConversationTurn(db, {
		commandId: `command_${suffix}`,
		itemId: `input_${suffix}`,
		turnId: `turn_${suffix}`,
		text: "Please complete this request.",
		at: "2026-09-12T01:00:00.000Z",
	});
	startTurn(db, turnId, "2026-09-12T01:00:01.000Z");
	return turnId;
}

function modelCall(db: SessionDbHandle, turnId: string, suffix: string, response: { errorCode: string } | { text: string }) {
	const modelCallId = `model_${suffix}`;
	startModelCall(db, { model_call_id: modelCallId, turn_id: turnId, provider_id: "fixture", model_id: "fixture", created_at: "2026-09-12T01:00:02.000Z" });
	completeModelCall(db, {
		model_call_id: modelCallId,
		...("errorCode" in response
			? { error: { code: response.errorCode, message: "RAW_PROVIDER_SECRET", recovery_hint: "RAW_RECOVERY_SECRET", provider_status: 403, provider_error_code: "SECRET_PROVIDER_CODE" }, outcome: "failure" as const }
			: { responses: [{ item_kind: "assistant_output" as const, item_id: `output_${suffix}`, text_body: response.text }] }),
		terminal_at: "2026-09-12T01:00:03.000Z",
	});
	return modelCallId;
}

describe("Captain failure feedback projection", () => {
	it("keeps an explicit context preflight failure over an earlier model failure and after reopen", async () => {
		let { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db, "context_preflight");
		modelCall(db, turnId, "earlier_context", { errorCode: "provider_context_length" });
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId, status: "failed",
			diagnostics: { code: "MODEL_CONTEXT_FIXED_INPUT_TOO_LARGE", message: "Required instructions exceed the application context budget.", details: { protected_tokens: 70000, budget_tokens: 64000 } },
		});
		const page = await readConversationTurnPage(context, "conversation_captain", turnId);
		if (page?.status !== "ok") throw new Error("Missing Turn page.");
		expect(page.turn.failure).toMatchObject({
			category: "provider_context_length",
			message: "Required instructions exceed the application context budget.",
			recovery_hint: expect.stringContaining("Shorten the required instructions"),
		});
		db = await reopenTempSessionDb(db);
		context = { ...context, db };
		expect(await readConversationTurnPage(context, "conversation_captain", turnId)).toEqual(page);
	});

	it("shows persisted runtime diagnostics as recorded after a successful ModelCall and preserves them on reopen", async () => {
		let { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db, "runtime_diagnostic");
		modelCall(db, turnId, "runtime_success", { text: "The model completed its request." });
		const message = `Runtime failed: api_key=PRIVATE_CREDENTIAL; Authorization: Bearer PRIVATE_BEARER\n${"x".repeat(2000)}`;
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId, status: "failed", diagnostics: { code: "captain_user_message_failed", message },
		});
		const page = await readConversationTurnPage(context, "conversation_captain", turnId);
		if (page?.status !== "ok") throw new Error("Missing Turn page.");
		expect(page.turn.failure).toMatchObject({ category: "runtime_error", message: expect.stringContaining("Runtime failed: api_key=PRIVATE_CREDENTIAL; Authorization: Bearer PRIVATE_BEARER") });
		expect(page.turn.failure?.message.length).toBeLessThanOrEqual(1200);
		// The model answered before the Turn failed: its input stays in later requests.
		expect(page.turn.failure?.recovery_hint).not.toContain("later requests leave it out");
		const stored = db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turnId) as { payload_json: string };
		expect(JSON.parse(stored.payload_json).diagnostics.message).toBe(message);
		db = await reopenTempSessionDb(db);
		context = { ...context, db };
		expect(await readConversationTurnPage(context, "conversation_captain", turnId)).toEqual(page);
		const summary = await readConversationPage(context, "conversation_captain");
		if (summary?.status !== "ok") throw new Error("Missing Conversation page.");
		expect(summary.recent_turns[0]?.failure).toEqual(page.turn.failure);
	});

	it("uses the actual provider category with the message the Turn recorded", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db, "provider_diagnostic");
		modelCall(db, turnId, "provider_diagnostic", { errorCode: "provider_auth_failed" });
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId, status: "failed", diagnostics: { code: "captain_user_message_failed", message: "Generic fallback PRIVATE_PROVIDER" },
		});
		const page = await readConversationTurnPage(context, "conversation_captain", turnId);
		if (page?.status !== "ok") throw new Error("Missing Turn page.");
		expect(page.turn.failure?.category).toBe("provider_auth_failed");
		expect(page.turn.failure?.message).toBe("Generic fallback PRIVATE_PROVIDER");
	});

	it("names a request refused before any model call and says it was not sent", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db, "refused_image");
		const refusal = "The selected model text-only does not accept images according to its model definition. Remove the image or choose a model that reads images; if this model does, set models.limits.text-only.image_input to true.";
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId, status: "failed",
			diagnostics: { code: "captain_user_message_failed", message: refusal, details: { model_error_code: "adapter_configuration_error" } },
		});
		const page = await readConversationTurnPage(context, "conversation_captain", turnId);
		if (page?.status !== "ok") throw new Error("Missing Turn page.");
		expect(page.turn.failure).toEqual({
			category: "adapter_configuration_error",
			message: refusal,
			recovery_hint: "This message was refused before it was sent to the model, so later requests leave it out. Correct the cause and send it again. Check the model provider configuration before trying again.",
		});
		const html = renderToStaticMarkup(createElement(ConversationTurnFailureRow, { turn: page.turn }));
		expect(html).toContain("does not accept images");
		expect(html).not.toContain("Please try again");
	});

	it("shows a diagnostic message as it is, even when it is the sentence older versions wrote", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db, "old_sentence_diagnostic");
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId, status: "failed", diagnostics: { code: "captain_user_message_failed", message: LEGACY_FALLBACK },
		});
		const page = await readConversationTurnPage(context, "conversation_captain", turnId);
		if (page?.status !== "ok") throw new Error("Missing Turn page.");
		expect(page.turn.failure?.message).toBe(LEGACY_FALLBACK);
		expect(page.turn.failure?.message).not.toContain("did not record the reason");
	});

	it("does not call a message unsent when only its compaction call ran and failed", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db, "compaction_only");
		// The compaction request carries the current input, so it was sent even though nothing answered it.
		modelCall(db, turnId, "compaction_only_context_compaction_1", { errorCode: "provider_unavailable" });
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId, status: "failed",
			diagnostics: { code: "CAPTAIN_CONTEXT_COMPACTION_INSUFFICIENT", message: "The provider was unavailable during compaction." },
		});
		const page = await readConversationTurnPage(context, "conversation_captain", turnId);
		if (page?.status !== "ok") throw new Error("Missing Turn page.");
		expect(page.turn.failure?.recovery_hint).toMatch(/^No model call answered this message, so later requests leave it out\./);
		expect(page.turn.failure?.recovery_hint).not.toContain("refused before it was sent");
	});

	it.each([
		["provider_unavailable", "unavailable", "proxy or VPN"],
		["provider_timeout", "timed out", "connection"],
		["provider_auth_failed", "rejected authorization", "model access"],
		["provider_rate_limited", "limiting requests", "Wait before"],
		["provider_context_length", "context limit", "shorter request"],
		["provider_content_filter", "content rules", "Review your request"],
		["provider_bad_request", "could not accept", "request settings"],
		["adapter_configuration_error", "not configured correctly", "provider configuration"],
		["provider_stream_protocol_error", "could not be read completely", "Try again"],
		["cancelled", "was cancelled", "already recorded"],
		["interrupted", "was interrupted", "already recorded"],
		["unknown", "could not be completed", "already recorded"],
	])("projects safe %s feedback through page and Turn routes", async (code, message, hint) => {
		const { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db);
		modelCall(db, turnId, "failure", { errorCode: code });
		terminalizeTurn(db, { turn_id: turnId, status: "failed", terminal_at: "2026-09-12T01:00:04.000Z" });
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing Conversation page");
		const turn = page.recent_turns[0];
		expect(turn?.failure?.category).toBe(code);
		expect(turn?.failure?.message).toContain(message);
		expect(turn?.failure?.recovery_hint).toContain(hint);
		// The call was sent and failed: say no call answered it, not that it was never sent.
		expect(turn?.failure?.recovery_hint).toMatch(/^No model call answered this message, so later requests leave it out\./);
		expect(turn?.items).toEqual([]);
		const detail = await readConversationTurnPage(context, "conversation_captain", turnId);
		if (detail?.status !== "ok") throw new Error("Missing Turn page");
		expect(detail.turn).toEqual(turn);
		const serialized = JSON.stringify(page);
		expect(serialized).not.toMatch(/RAW_PROVIDER_SECRET|RAW_RECOVERY_SECRET|SECRET_PROVIDER_CODE|provider_status/);
	});

	it("keeps every assistant item of a failed Turn on the page, also one that carries the sentence older versions wrote", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db);
		modelCall(db, turnId, "actual", { text: LEGACY_FALLBACK });
		modelCall(db, turnId, "progress", { text: "The first step completed." });
		const failedModelCallId = modelCall(db, turnId, "last", { errorCode: "provider_unavailable" });
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId,
			status: "failed",
			assistant: { conversation_id: "conversation_captain", item_id: "old_runtime_sentence", model_call_id: failedModelCallId, text: LEGACY_FALLBACK },
			terminal_at: "2026-09-12T01:00:04.000Z",
		});
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing Conversation page");
		const turn = page.recent_turns[0];
		if (!turn) throw new Error("Missing Turn");
		expect(turn.items.map((item) => item.item_id)).toEqual(["output_actual", "output_progress", "old_runtime_sentence"]);
		expect(turn.failure?.category).toBe("provider_unavailable");
	});

	it("uses the final ModelCall category and never borrows an earlier or another Turn's failure", async () => {
		const { db, context } = await freshConversationContext();
		const earlierTurn = startCaptainTurn(db, "earlier");
		modelCall(db, earlierTurn, "earlier", { errorCode: "provider_auth_failed" });
		terminalizeTurn(db, { turn_id: earlierTurn, status: "failed" });
		const currentTurn = startCaptainTurn(db, "current");
		modelCall(db, currentTurn, "retry_first", { errorCode: "provider_auth_failed" });
		modelCall(db, currentTurn, "retry_final", { errorCode: "provider_rate_limited" });
		terminalizeTurn(db, { turn_id: currentTurn, status: "failed" });
		const recoveredModelTurn = startCaptainTurn(db, "tool_failure");
		modelCall(db, recoveredModelTurn, "recovered_first", { errorCode: "provider_unavailable" });
		modelCall(db, recoveredModelTurn, "recovered_last", { text: "The connection recovered; work continued." });
		terminalizeTurn(db, { turn_id: recoveredModelTurn, status: "failed" });
		const noModelTurn = startCaptainTurn(db, "no_model");
		terminalizeTurn(db, { turn_id: noModelTurn, status: "failed" });
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing Conversation page");
		const categories = new Map(page.recent_turns.map((turn) => [turn.turn_id, turn.failure?.category]));
		expect(categories.get(earlierTurn)).toBe("provider_auth_failed");
		expect(categories.get(currentTurn)).toBe("provider_rate_limited");
		expect(categories.get(recoveredModelTurn)).toBe("unknown");
		expect(categories.get(noModelTurn)).toBe("unknown");
	});

	it.each(["cancelled", "interrupted"] as const)("does not attach an earlier provider failure to a %s Turn", async (status) => {
		const { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db);
		modelCall(db, turnId, "failure", { errorCode: "provider_unavailable" });
		terminalizeTurn(db, { turn_id: turnId, status });
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing Conversation page");
		expect(page.recent_turns[0]?.failure).toBeUndefined();
	});

	it("does not publish an unrecognized provider error code or use its prose", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = startCaptainTurn(db);
		modelCall(db, turnId, "failure", { errorCode: "SECRET_UNKNOWN_CODE" });
		terminalizeTurn(db, { turn_id: turnId, status: "failed" });
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing Conversation page");
		expect(page.recent_turns[0]?.failure?.category).toBe("unknown");
		expect(JSON.stringify(page)).not.toMatch(/SECRET|provider_status/);
	});
});
