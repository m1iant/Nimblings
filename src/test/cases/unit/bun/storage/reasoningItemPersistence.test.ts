import { describe, expect, it } from "vitest";

import { prepareAINodeModelRequest } from "../../../../../execution/flowRuns/nodes/aiNodeModelHistory";
import { generateDurableModel, type ModelProviderAdapter, type ModelRequest } from "../../../../../model";
import { resolveModelLimits } from "../../../../../core";
import { writeConversationModelOverride } from "../../../../../config/conversationModelOverride";
import {
	completeModelCall,
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	materializeModelResponseSync,
	parseReasoningItemBody,
	publishContextCheckpoint,
	readConversationTranscriptPageSync,
	readLatestDurableModelResponse,
	startModelCall,
	startTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("reasoning item persistence and replay", () => {
	it("stores each reasoning item as a system Item in response order and replays it only to the same model", async () => {
		const db = await openTempSessionDb();
		startStorageModelOwner(db);
		const adapter: ModelProviderAdapter = {
			id: "reasoning-fixture",
			capabilities: () => ({}),
			async *stream() {
				yield { kind: "reasoning_summary_delta", text: "Plan ", item_id: "rs_1", summary_index: 0 } as const;
				yield { kind: "reasoning_summary_delta", text: "the fix", item_id: "rs_1", summary_index: 0 } as const;
				yield { kind: "reasoning_item_completed", item_id: "rs_1", summary: ["Plan the fix"], encrypted_content: "enc_1" } as const;
				yield { kind: "text_delta", text: "Done.", message_id: "msg_1", message_phase: "final_answer" } as const;
				yield { kind: "message_completed", text: "Done.", message_id: "msg_1", message_phase: "final_answer" } as const;
				yield { kind: "completed", response: { status: "completed", assistant_text: "Done.",
					usage: { input_tokens: 900, output_tokens: 20, cached_input_tokens: 800, reasoning_tokens: 12 } } } as const;
			},
		};
		await generateDurableModel({ request: storageModelRequest(), adapter,
			persistence: createStorageModelCallPersistence({ db }),
			execution: { model_call_id: "model_call_reasoning", operation_id: "model_call_reasoning", session_id: "session_test" } });

		const rows = db.sqlite.prepare(`
			SELECT item.item_kind, item.text_body, item.json_body
			FROM model_calls call
			JOIN conversation_items first_item ON first_item.item_id=call.response_first_item_id
			JOIN conversation_items last_item ON last_item.item_id=call.response_last_item_id
			JOIN conversation_items item ON item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
			WHERE call.model_call_id='model_call_reasoning' ORDER BY item.item_ordinal
		`).all() as Array<{ item_kind: string; text_body: string | null; json_body: string | null }>;
		expect(rows.map((row) => row.item_kind)).toEqual(["system", "assistant_output"]);
		expect(parseReasoningItemBody(rows[0]?.json_body)).toEqual({
			item_id: "rs_1", summary: ["Plan the fix"], encrypted_content: "enc_1", provider_id: "fake", model_id: "deterministic",
		});
		expect(rows[1]?.text_body).toBe("Done.");
		expect(materializeModelResponseSync(db, "model_call_reasoning")).toMatchObject({
			assistant_text: "Done.",
			output_parts: [
				{ kind: "reasoning", item_id: "rs_1", summary: ["Plan the fix"], encrypted_content: "enc_1" },
				{ kind: "assistant_text", text: "Done.", message_phase: "final_answer" },
			],
		});
		// Restart recovery reads the same durable response, reasoning item included and in order.
		expect(readLatestDurableModelResponse(db, "turn_service")?.response.output_parts).toEqual([
			{ kind: "reasoning", item_id: "rs_1", summary: ["Plan the fix"], encrypted_content: "enc_1" },
			{ kind: "assistant_text", text: "Done.", message_phase: "final_answer" },
		]);
		// The transcript keeps the row; the page layer decides how it is shown.
		expect(readConversationTranscriptPageSync(db, "conversation_service")?.turns[0]?.produced_items
			.map((item) => item.item_kind)).toEqual(["system", "assistant_output"]);

		// Same provider model: the Turn's input once, then the reasoning item right before its message.
		const sameModel = prepareAINodeModelRequest(db, "turn_service", storageModelRequest());
		const history = sameModel.input.filter((item) => item.layer === "owning_actor_history");
		expect(history.map((item) => item.kind)).toEqual(["history", "reasoning", "history"]);
		expect(history[0]).toMatchObject({ role_hint: "user", text: "Persist this model call through storage." });
		expect(history[1]?.reasoning).toMatchObject({ item_id: "rs_1", encrypted_content: "enc_1" });
		expect(history[2]).toMatchObject({ text: "Done.", message_phase: "final_answer" });

		// The rebuild keeps reasoning for every model; the final model selection drops foreign ones before dispatch.
		const otherModel = prepareAINodeModelRequest(db, "turn_service", {
			...storageModelRequest(), model: { provider_id: "fake", model_id: "other-model" },
		});
		expect(otherModel.input.filter((item) => item.kind === "reasoning")).toHaveLength(1);
		const selectionPersistence = createStorageModelCallPersistence({ db });
		const resolveSelection = selectionPersistence.resolveModelSelection?.bind(selectionPersistence);
		if (!resolveSelection) throw new Error("storage persistence must resolve the final model selection");
		const dispatched = resolveSelection(otherModel);
		expect(dispatched.input.filter((item) => item.kind === "reasoning")).toEqual([]);
		expect(dispatched.input.filter((item) => item.layer === "owning_actor_history" && item.kind === "history").map((item) => item.text)).toEqual(["Persist this model call through storage.", "Done."]);

		// A later context-compaction call never masquerades as the Turn's reply on restart.
		startModelCall(db, { model_call_id: "model_call_reasoning_context_compaction", turn_id: "turn_service", provider_id: "fake", model_id: "deterministic" });
		completeModelCall(db, { model_call_id: "model_call_reasoning_context_compaction",
			responses: [{ item_kind: "assistant_output", text_body: "CHECKPOINT: work is still pending" }] });
		expect(readLatestDurableModelResponse(db, "turn_service")?.modelCallId).toBe("model_call_reasoning");
		expect(readLatestDurableModelResponse(db, "turn_service", { includeContextCompaction: true })?.modelCallId).toBe("model_call_reasoning_context_compaction");
		// Automatic retries of a compaction call keep the compaction identity.
		startModelCall(db, { model_call_id: "model_call_reasoning_context_compaction.retry_2", turn_id: "turn_service", provider_id: "fake", model_id: "deterministic" });
		completeModelCall(db, { model_call_id: "model_call_reasoning_context_compaction.retry_2",
			responses: [{ item_kind: "assistant_output", text_body: "RETRY CHECKPOINT" }] });
		expect(readLatestDurableModelResponse(db, "turn_service")?.modelCallId).toBe("model_call_reasoning");
		// A compaction call with an arbitrary id is still recognised once its checkpoint Item points at it.
		startModelCall(db, { model_call_id: "model_call_summary_x", turn_id: "turn_service", provider_id: "fake", model_id: "deterministic" });
		completeModelCall(db, { model_call_id: "model_call_summary_x", responses: [{ item_kind: "assistant_output", text_body: "CHECKPOINT 2" }] });
		expect(readLatestDurableModelResponse(db, "turn_service")?.modelCallId).toBe("model_call_summary_x");
		publishContextCheckpoint(db, { conversation_id: "conversation_service", turn_id: "turn_service", model_call_id: "model_call_summary_x",
			checkpoint_text: "CHECKPOINT 2", source_item_ids: ["item_service_input"] });
		expect(readLatestDurableModelResponse(db, "turn_service")?.modelCallId).toBe("model_call_reasoning");
	});
});

describe("final model selection and tool-only reasoning rebuild", () => {
	it("re-resolves limits and drops foreign reasoning when a conversation override changes the final model", async () => {
		const db = await openTempSessionDb();
		startStorageModelOwner(db);
		const persistence = createStorageModelCallPersistence({ db });
		const resolveSelection = persistence.resolveModelSelection?.bind(persistence);
		if (!resolveSelection) throw new Error("storage persistence must resolve the final model selection");
		const request = {
			...storageModelRequest(),
			limits: resolveModelLimits({ provider_id: "fake", model_id: "deterministic" }, { deterministic: { context_window: 50_000 } }),
			input: [
				...storageModelRequest().input,
				{ kind: "reasoning", role_hint: "assistant", layer: "owning_actor_history", priority: 7, text: "",
					reasoning: { item_id: "rs_1", summary: ["x"], encrypted_content: "enc", provider_id: "fake", model_id: "deterministic" } },
			],
		} as ModelRequest;
		// No override: request passes through untouched.
		expect(resolveSelection(request)).toBe(request);
		expect(writeConversationModelOverride(db.session.db_path, "conversation_service", { expected_revision: 0, model_id: "other-model", reasoning_effort: null }).status).toBe("ok");
		const selected = resolveSelection(request);
		expect(selected.model.model_id).toBe("other-model");
		expect(selected.limits).toMatchObject({ matched_model_id: "other-model", source: "default_unknown", context_window: 128_000 });
		expect(selected.input.some((item) => item.kind === "reasoning")).toBe(false);
	});

	it("rebuilds the next request with this Turn's reasoning even when the model only called a tool", async () => {
		const db = await openTempSessionDb();
		startStorageModelOwner(db);
		const adapter: ModelProviderAdapter = {
			id: "tool-only-fixture",
			capabilities: () => ({}),
			async *stream() {
				yield { kind: "reasoning_item_completed", item_id: "rs_tool", summary: ["Read it first"], encrypted_content: "enc_tool" } as const;
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: "call_read", tool_id: "tool:file.read", arguments_json: { path: "a.txt" } } } as const;
				yield { kind: "completed", response: { status: "completed", assistant_text: "", stop_reason: "tool_calls" } } as const;
			},
		};
		await generateDurableModel({ request: storageModelRequest(), adapter, persistence: createStorageModelCallPersistence({ db }),
			execution: { model_call_id: "model_call_tool_only", operation_id: "model_call_tool_only", session_id: "session_test" } });
		const next = prepareAINodeModelRequest(db, "turn_service", storageModelRequest());
		const reasoning = next.input.filter((item) => item.kind === "reasoning");
		expect(reasoning.map((item) => item.reasoning?.item_id)).toEqual(["rs_tool"]);
	});
});

function startStorageModelOwner(db: SessionDbHandle): void {
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_service" });
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: "item_service_input", conversation_id: "conversation_service",
			item_kind: "user_input", text_body: "Persist this model call through storage.",
		});
		createTurnInTx(tx, {
			turn_id: "turn_service", conversation_id: "conversation_service",
			input_item_id: input.item_id, actor_id: "actor_captain",
		});
	});
	startTurn(db, "turn_service");
}
