import { readAppliedTurnInputs, orderCausalTurnItems } from "../../execution";
import { REOPEN_REPORT_SECTION_KIND, reopenReportSectionItemText } from "../../storage";
import { readToolResultFollowups, readUnsettledToolCalls } from "../../execution";
import type { SessionDbHandle, StorageReader } from "../../storage";
import { HOSTED_SEARCH_KIND, hostedSearchItemText, parseReasoningItemBody, readAssistantMessagePhase, SESSION_STOP_SUMMARY_KIND, sessionStopSummaryItemText } from "../../storage";
import { noticeInputItemSql } from "../../storage";
import { runtimeNoticeCorrectionItemSql } from "../../storage";
import type { CaptainCausalHistoryItem } from "./captainCausalHistory";
import { readTurnInterruptCleanupNoteItemIdSync } from "../../storage";

/** Reconstruct settled model output and real call/result pairs in response order. */
export function readCaptainTurnProducedHistory(
	db: StorageReader,
	turnId: string,
	readyEventSeq: number,
	excludedItemIds: ReadonlySet<string> = new Set(),
): CaptainCausalHistoryItem[] {
	const excluded = new Set(excludedItemIds);
	for (const itemId of readCaptainCompactionItemIds(db, turnId)) excluded.add(itemId);
	const textRows = db.sqlite
		.prepare(`
		SELECT item_id, item_ordinal, item_kind, text_body, json_body FROM conversation_items
		WHERE producer_turn_id=? AND (item_kind='assistant_output'
		  OR (item_kind='system' AND json_extract(json_body, '$.kind')='reasoning')
		  OR (item_kind='system' AND json_extract(json_body, '$.context_kind')='${HOSTED_SEARCH_KIND}')
		  OR (item_kind='system' AND json_extract(json_body, '$.kind')='${SESSION_STOP_SUMMARY_KIND}')
		  OR (item_kind='system' AND json_extract(json_body, '$.kind') IN ('${REOPEN_REPORT_SECTION_KIND}','reopen_report_resume_note'))
		  OR (item_kind='system' AND text_body IS NOT NULL AND (${noticeInputItemSql("conversation_items.item_id")} OR ${runtimeNoticeCorrectionItemSql("conversation_items.item_id")} OR item_id=?)))
		ORDER BY item_ordinal
	`)
		.all(turnId, readTurnInterruptCleanupNoteItemIdSync(db, turnId) ?? null) as Array<{
		item_id: string;
		item_ordinal: number;
		item_kind: "assistant_output" | "system";
		text_body: string | null;
		json_body: string | null;
	}>;
	const resultRows = db.sqlite
		.prepare(`
		SELECT tool.result_item_id, result.item_ordinal, call.item_ordinal AS call_ordinal, call.item_id AS call_item_id
		FROM tool_invocations tool
		JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
		JOIN conversation_items result ON result.item_id=tool.result_item_id
		JOIN conversation_items call ON call.item_id=tool.source_tool_call_item_id
		WHERE model.turn_id=?
	`)
		.all(turnId) as Array<{
		result_item_id: string;
		item_ordinal: number;
		call_ordinal: number;
		call_item_id: string;
	}>;
	const resultIdentity = new Map(
		resultRows.map((row) => [row.result_item_id, row]),
	);
	const produced: Array<{ itemId: string; orderItemId?: string; deliveryEventSeq?: number; value: CaptainCausalHistoryItem }> = [];
	// Every produced Item ends with the same four fields, in this order.
	const producedItem = (
		fields: Omit<CaptainCausalHistoryItem, "itemId" | "itemOrdinal" | "turnId" | "turnStartedEventSeq">,
		itemId: string,
		itemOrdinal: number,
	): CaptainCausalHistoryItem => ({ ...fields, itemId, itemOrdinal, turnId, turnStartedEventSeq: readyEventSeq });
	for (const row of textRows) {
		if (excluded.has(row.item_id)) continue;
		if (row.item_kind === "system" && row.text_body !== null) {
			// A source-labelled runtime notice or this replacement Turn's own cleanup report.
			produced.push({ itemId: row.item_id, value: producedItem({
				role: "user", kind: "message", text: row.text_body,
			}, row.item_id, row.item_ordinal) });
			continue;
		}
		if (row.item_kind === "system") {
			const search = hostedSearchItemText(row.json_body);
			if (search !== undefined) {
				produced.push({ itemId: row.item_id, value: producedItem({
					role: "assistant", kind: "hosted_search", text: search,
				}, row.item_id, row.item_ordinal) });
				continue;
			}
			// The report a Session Stop or Kill hands to this real input: the model reads its text, as a message the runtime wrote.
			const stopSummary = sessionStopSummaryItemText(row.json_body) ?? reopenReportSectionItemText(row.json_body);
			if (stopSummary !== undefined) {
				produced.push({ itemId: row.item_id, value: producedItem({
					role: "user", kind: "message", text: stopSummary,
				}, row.item_id, row.item_ordinal) });
				continue;
			}
			const reasoning = parseReasoningItemBody(row.json_body);
			if (!reasoning) continue;
			produced.push({ itemId: row.item_id, value: producedItem({
				role: "assistant", kind: "reasoning", text: "", reasoning,
			}, row.item_id, row.item_ordinal) });
			continue;
		}
		if (row.text_body === null) continue;
		const messagePhase = readAssistantMessagePhase(db, row.item_id);
		produced.push({ itemId: row.item_id, value: producedItem({
			role: "assistant", kind: "message", text: row.text_body,
			...(messagePhase ? { message_phase: messagePhase } : {}),
		}, row.item_id, row.item_ordinal) });
	}
	for (const { resultItemId, snapshot } of readToolResultFollowups(
		db,
		turnId,
	)) {
		const identity = resultIdentity.get(resultItemId);
		if (!identity)
			throw new Error(`Captain Tool result ${resultItemId} has no call identity.`);
		produced.push({
			itemId: resultItemId, orderItemId: identity.call_item_id,
			value: producedItem({
				role: "tool",
				kind: "tool_result",
				toolResult: snapshot,
				text: JSON.stringify({
					tool: snapshot.toolId,
					arguments: snapshot.toolArguments,
					ok: snapshot.ok,
					output: snapshot.modelText ?? snapshot.structured ?? snapshot.summary,
				}),
			}, resultItemId, identity.item_ordinal),
		});
	}
	// A call that has no result Item (the host restarted while it ran, or it was stopped or interrupted) still stands in the history,
	// as a result that says nothing is known about what it did.
	for (const call of readUnsettledToolCalls(db, turnId)) {
		const { snapshot } = call;
		produced.push({
			itemId: call.resultItemId, orderItemId: call.callItemId,
			value: producedItem({
				role: "tool", kind: "tool_result", toolResult: snapshot,
				text: JSON.stringify({ tool: snapshot.toolId, arguments: snapshot.toolArguments, ok: false, output: snapshot.modelText }),
			}, call.resultItemId, call.callItemOrdinal),
		});
	}
	for (const user of readAppliedTurnInputs(db, turnId)) {
		if (excluded.has(user.itemId)) continue;
		produced.push({ itemId: user.itemId, deliveryEventSeq: user.deliveryEventSeq,
			value: producedItem({ role: "user", kind: "message", text: user.text, content: user.content },
				user.itemId, user.itemOrdinal) });
	}
	return orderCausalTurnItems(db, produced);
}

export type CaptainCompactionFacts = {
	modelCallIds: Set<string>;
	itemIds: Set<string>;
};

const COMPACTION_READ_BATCH_SIZE = 400;

/** Compaction calls and their output for each Turn, read once per page. */
export function readCaptainCompactionFacts(
	db: StorageReader,
	turnIds: readonly string[],
): Map<string, CaptainCompactionFacts> {
	const calls = readCaptainCompactionModelCallIdsForTurns(db, turnIds);
	const items = readCaptainCompactionItemIdsForTurns(db, calls);
	return new Map([...calls].map(([turnId, modelCallIds]) => [turnId, {
		modelCallIds, itemIds: items.get(turnId) ?? new Set<string>(),
	}]));
}

/** Internal checkpoint output remains durable but is not an ordinary Captain reply. */
function readCaptainCompactionItemIds(
	db: StorageReader,
	turnId: string,
	modelCallIds = readCaptainCompactionModelCallIds(db, turnId),
): Set<string> {
	return readCaptainCompactionItemIdsForTurns(db, new Map([[turnId, modelCallIds]]))
		.get(turnId) ?? new Set<string>();
}

function readCaptainCompactionItemIdsForTurns(
	db: StorageReader,
	callsByTurn: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
	const byTurn = new Map<string, Set<string>>();
	const ids = [...new Set([...callsByTurn.values()].flatMap((calls) => [...calls]))];
	for (let offset = 0; offset < ids.length; offset += COMPACTION_READ_BATCH_SIZE) {
		const batch = ids.slice(offset, offset + COMPACTION_READ_BATCH_SIZE);
		const responses = db.sqlite.prepare(`
			SELECT model.turn_id, model.model_call_id, item.item_id FROM model_calls model
			JOIN conversation_items first ON first.item_id=model.response_first_item_id
			JOIN conversation_items last ON last.item_id=model.response_last_item_id
			JOIN conversation_items item ON item.conversation_id=first.conversation_id
			 AND item.item_ordinal BETWEEN first.item_ordinal AND last.item_ordinal
			WHERE model.model_call_id IN (${batch.map(() => "?").join(",")})
		`).all(...batch) as Array<{ turn_id: string; model_call_id: string; item_id: string }>;
		for (const response of responses) {
			if (!callsByTurn.get(response.turn_id)?.has(response.model_call_id)) continue;
			let items = byTurn.get(response.turn_id);
			if (!items) { items = new Set<string>(); byTurn.set(response.turn_id, items); }
			items.add(response.item_id);
		}
	}
	return byTurn;
}

/**
 * Compaction calls are named `…_context_compaction_N[.retry_K]`; the name also covers a call that ended
 * before its checkpoint was stored.
 */
export function readCaptainCompactionModelCallIds(
	db: StorageReader,
	turnId: string,
): Set<string> {
	return readCaptainCompactionModelCallIdsForTurns(db, [turnId]).get(turnId) ?? new Set<string>();
}

function readCaptainCompactionModelCallIdsForTurns(
	db: StorageReader,
	turnIds: readonly string[],
): Map<string, Set<string>> {
	const idsByTurn = new Map([...new Set(turnIds)].map((turnId) => [turnId, new Set<string>()]));
	const ids = [...idsByTurn.keys()];
	for (let offset = 0; offset < ids.length; offset += COMPACTION_READ_BATCH_SIZE) {
		const batch = ids.slice(offset, offset + COMPACTION_READ_BATCH_SIZE);
		const calls = db.sqlite.prepare(`
			SELECT turn_id, model_call_id FROM model_calls
			WHERE turn_id IN (${batch.map(() => "?").join(",")}) AND model_call_id GLOB '*_context_compaction*'
		`).all(...batch) as Array<{ turn_id: string; model_call_id: string }>;
		for (const call of calls) idsByTurn.get(call.turn_id)?.add(call.model_call_id);
	}
	return idsByTurn;
}
