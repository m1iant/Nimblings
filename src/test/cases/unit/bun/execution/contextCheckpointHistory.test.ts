import { describe, expect, it } from "vitest";

import { applyContextCheckpointToModelItems, applyContextCheckpointToOwningHistory } from "../../../../../execution/context/contextCheckpointHistory";
import type { ModelInputItem } from "../../../../../modelContext";
import { completeModelCall, ensureCaptainActorConversation, publishContextCheckpoint, readContextCompactionFacts, startModelCall, startTurn } from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("context checkpoint cut for rendered Agent history", () => {
	it("drops summarised tool results by their durable Item id and keeps later or in-memory results", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_cut" });
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, { item_id: "item_input", conversation_id: "conversation_cut", item_kind: "user_input", text_body: "Task" });
			createTurnInTx(tx, { turn_id: "turn_cut", conversation_id: "conversation_cut", input_item_id: input.item_id, actor_id: "actor_captain" });
		});
		startTurn(db, "turn_cut");
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, { item_id: "item_old_result", conversation_id: "conversation_cut", item_kind: "system", text_body: "old result", producer_turn_id: "turn_cut" });
			appendAcceptedItemInTx(tx, { item_id: "item_old_reply", conversation_id: "conversation_cut", item_kind: "assistant_output", text_body: "old reply", producer_turn_id: "turn_cut" });
		});
		// The checkpoint must point at a real compaction ModelCall of this Turn.
		startModelCall(db, { model_call_id: "model_cut_compaction", turn_id: "turn_cut", provider_id: "fake", model_id: "deterministic" });
		completeModelCall(db, { model_call_id: "model_cut_compaction", responses: [{ item_kind: "assistant_output", text_body: "Checkpoint of the old work." }] });
		publishContextCheckpoint(db, { conversation_id: "conversation_cut", turn_id: "turn_cut", model_call_id: "model_cut_compaction",
			checkpoint_text: "Checkpoint of the old work.", source_item_ids: ["item_old_result", "item_old_reply"] });
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, { item_id: "item_new_result", conversation_id: "conversation_cut", item_kind: "system", text_body: "new result", producer_turn_id: "turn_cut" });
		});
		const toolResult = (ref: string | undefined, callId: string): ModelInputItem => ({
			kind: "tool_result", role_hint: "tool", layer: "owning_actor_history", priority: 8, text: "", title: "Tool result",
			tool_result: { toolId: "tool:file.read", toolCallId: callId, ok: true, summary: "ok", modelText: "ok" } as never,
			...(ref ? { provenance: { component: "messages", ref } } : {}),
		});
		const items: ModelInputItem[] = [
			toolResult("item_old_result", "call_old"),
			{ kind: "history", role_hint: "assistant", layer: "owning_actor_history", priority: 8, text: "old reply", provenance: { component: "messages", ref: "item_old_reply" } },
			toolResult("item_new_result", "call_new"),
			toolResult(undefined, "call_live"),
		];
		const cut = applyContextCheckpointToModelItems(db, "conversation_cut", "turn_cut", items);
		// The checkpoint text carries its own title line, so the rendered item has no separate title.
		expect(cut.map((item) => item.kind === "tool_result" ? item.tool_result?.toolCallId : item.title ?? item.text.split("\n")[0])).toEqual([
			"Earlier context checkpoint", "call_new", "call_live",
		]);
		expect(cut[0]?.text).toContain("Checkpoint of the old work.");
	});

	it("leaves out the reply of a compaction call whose checkpoint was never stored", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_unstored" });
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, { item_id: "item_task", conversation_id: "conversation_unstored", item_kind: "user_input", text_body: "Task" });
			createTurnInTx(tx, { turn_id: "turn_unstored", conversation_id: "conversation_unstored", input_item_id: input.item_id, actor_id: "actor_captain" });
		});
		startTurn(db, "turn_unstored");
		startModelCall(db, { model_call_id: "turn_unstored_work_1", turn_id: "turn_unstored", provider_id: "fake", model_id: "deterministic" });
		completeModelCall(db, { model_call_id: "turn_unstored_work_1", responses: [{ item_id: "item_work_reply", item_kind: "assistant_output", text_body: "Work reply" }] });
		// The process stopped after the compaction reply was stored and before its checkpoint was: a retry attempt too.
		startModelCall(db, { model_call_id: "turn_unstored_context_compaction_2.retry_2", turn_id: "turn_unstored", provider_id: "fake", model_id: "deterministic" });
		completeModelCall(db, { model_call_id: "turn_unstored_context_compaction_2.retry_2", responses: [{ item_id: "item_summary", item_kind: "assistant_output", text_body: "Unstored summary" }] });
		const facts = readContextCompactionFacts(db, "conversation_unstored", "turn_unstored");
		expect([...facts.modelCallIds]).toEqual(["turn_unstored_context_compaction_2.retry_2"]);
		expect([...facts.itemIds]).toEqual(["item_summary"]);
		const reply = (ref: string, text: string): ModelInputItem => ({ kind: "history", role_hint: "assistant", layer: "owning_actor_history", priority: 8, text, provenance: { component: "messages", ref } });
		const cut = applyContextCheckpointToModelItems(db, "conversation_unstored", "turn_unstored", [reply("item_work_reply", "Work reply"), reply("item_summary", "Unstored summary")]);
		expect(cut.map((item) => item.text)).toEqual(["Work reply"]);
	});
});

// B3: exercise both public projections before sharing their keep/drop predicate.
// Each row fixes its expectation independently of the production implementation.
const checkpointCases: Array<{ name: string; ref?: string; retained?: "item" | "invocation" | "call"; covered?: boolean; noCheckpoint?: boolean; noCompaction?: boolean; keep: boolean }> = [
	{ name: "drops an ordinal below the bound", ref: "before", keep: false },
	{ name: "drops an ordinal equal to the bound", ref: "boundary", keep: false },
	{ name: "keeps an ordinal above the bound", ref: "after", keep: true },
	{ name: "keeps an unresolved durable ref", ref: "unknown", keep: true },
	{ name: "keeps an in-memory entry without a ref", keep: true },
	{ name: "retains an old Item id", ref: "before", retained: "item", keep: true },
	{ name: "retains an old tool invocation id", ref: "before", retained: "invocation", keep: true },
	{ name: "retains an old provider call id", ref: "before", retained: "call", keep: true },
	{ name: "covered result wins over retained Item id", ref: "before", retained: "item", covered: true, keep: false },
	{ name: "covered result wins over retained tool invocation", ref: "before", retained: "invocation", covered: true, keep: false },
	{ name: "covered result wins over retained provider call", ref: "before", retained: "call", covered: true, keep: false },
	{ name: "covered result wins even without an ordinal", ref: "unknown", covered: true, keep: false },
	{ name: "drops compaction output newer than the bound", ref: "summary", keep: false },
	{ name: "compaction output wins over retained Item id", ref: "summary", retained: "item", keep: false },
	{ name: "compaction output wins over retained invocation", ref: "summary", retained: "invocation", keep: false },
	{ name: "compaction output wins over retained provider call", ref: "summary", retained: "call", keep: false },
	{ name: "drops output that is both compaction and covered", ref: "summary", covered: true, keep: false },
	{ name: "drops output that is compaction, covered and retained", ref: "summary", covered: true, retained: "item", keep: false },
	{ name: "without a checkpoint keeps old history despite compaction facts", ref: "before", noCheckpoint: true, keep: true },
	{ name: "without a checkpoint keeps an unknown ordinal despite compaction facts", ref: "unknown", noCheckpoint: true, keep: true },
	{ name: "without a checkpoint still drops compaction output", ref: "summary", noCheckpoint: true, keep: false },
	{ name: "without compaction or checkpoint keeps old history", ref: "before", noCheckpoint: true, noCompaction: true, keep: true },
	{ name: "without compaction or checkpoint keeps in-memory history", noCheckpoint: true, noCompaction: true, keep: true },
];

describe.each(["owning history", "rendered model items"] as const)("B3 checkpoint public entry: %s", (entry) => {
	it.each(checkpointCases.map((row) => [row.name, row] as const))("%s", async (ignoredName, row) => {
		const db = await openTempSessionDb();
		const owner = ensureCaptainActorConversation(db);
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, { conversation_id: owner.conversation_id, item_kind: "user_input", text_body: "Task" });
			createTurnInTx(tx, { turn_id: "turn_matrix", ...owner, input_item_id: input.item_id });
		});
		startTurn(db, "turn_matrix");
		const append = (id: string) => db.transaction((tx) => appendAcceptedItemInTx(tx, {
			item_id: id, conversation_id: owner.conversation_id, producer_turn_id: "turn_matrix", item_kind: "system", text_body: id,
		}));
		append("before");
		append("boundary");
		if (!row.noCompaction) {
			startModelCall(db, { model_call_id: "turn_matrix_context_compaction", turn_id: "turn_matrix", provider_id: "fake", model_id: "deterministic" });
			completeModelCall(db, { model_call_id: "turn_matrix_context_compaction", responses: [{ item_id: "summary", item_kind: "assistant_output", text_body: "Earlier work" }] });
		}
		const { ref, keep } = row;
		const retained = "retained" in row ? row.retained : undefined;
		const hasCheckpoint = !("noCheckpoint" in row && row.noCheckpoint);
		if (hasCheckpoint) publishContextCheckpoint(db, {
			item_id: "checkpoint", conversation_id: owner.conversation_id, turn_id: "turn_matrix", model_call_id: "turn_matrix_context_compaction",
			checkpoint_text: "Earlier work", source_item_ids: ["before", "boundary"],
			retained_item_ids: retained ? [retained === "item" ? ref! : retained === "invocation" ? "invocation_kept" : "call_kept"] : [],
			covered_result_ids: "covered" in row && row.covered ? [ref!] : [],
		});
		append("after");
		// These entry points accept history projections. A projection's identity, not
		// its presentation kind, determines the durable ordinal and compaction cut.
		const toolResult = { toolId: "tool:file.read", toolInvocationId: "invocation_kept", toolCallId: "call_kept", ok: true, summary: "Result", modelText: "Result" };
		if (entry === "owning history") {
			const item = { turnId: "turn_matrix", role: "tool" as const, text: "Result", ...(ref ? { itemId: ref } : {}), toolResult };
			const actual = applyContextCheckpointToOwningHistory(db, owner.conversation_id, "turn_matrix", [item]);
			expect(actual.map((value) => value.itemId)).toEqual([...(hasCheckpoint ? ["checkpoint"] : []), ...(keep ? [ref] : [])]);
			if (keep) expect(actual.at(-1)).toBe(item);
		} else {
			const item: ModelInputItem = { kind: "tool_result", layer: "owning_actor_history", role_hint: "tool", text: "Result", priority: 8,
				...(ref ? { provenance: { component: "messages", ref } } : {}), tool_result: toolResult };
			const actual = applyContextCheckpointToModelItems(db, owner.conversation_id, "turn_matrix", [item]);
			expect(actual.map((value) => value.provenance?.ref)).toEqual([...(hasCheckpoint ? ["checkpoint"] : []), ...(keep ? [ref] : [])]);
			if (keep) expect(actual.at(-1)).toBe(item);
		}
	});
});
