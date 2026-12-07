import { readAppliedTurnInputs, orderCausalTurnItems } from "../context/turnInputHistory";
import { readUnsettledToolCall, readUnsettledToolCalls } from "./unsettledToolCalls";
import type { ModelInputContentPart } from "../../core";
import { readAcceptedInputContentSync,
	HOSTED_SEARCH_KIND,
	hostedSearchItemText,
	SESSION_STOP_SUMMARY_KIND,
	sessionStopSummaryItemText,
	type StorageReader,
} from "../../storage";
import { renderToolResultFollowups } from "../../modelContext";
import { REOPEN_REPORT_SECTION_KIND, reopenReportSectionItemText } from "../../storage";
import {
	materializeToolResult,
	readNormalizedToolResultItemSync,
	type SessionDbHandle,
} from "../../storage";

type HistoricalItem = {
	item_id: string;
	item_kind: string;
	message_phase?: "commentary" | "final_answer";
	text_body: string | null;
	json_body: string | null;
	tool_id: string | null;
	call_json: string | null;
	order_item_id?: string | null;
};

export function readTurnHistoryItems(
	db: StorageReader,
	turnId: string,
	inputItemId: string,
): HistoricalItem[] {
	const items = db.sqlite
		.prepare(`
		SELECT item.item_id, item.item_kind, item.text_body, item.json_body,
		       (SELECT json_extract(published.payload_json, '$.phase') FROM events published
		        WHERE published.subject_kind='conversation_item' AND published.subject_id=item.item_id
		          AND published.event_type='conversation_item.published' LIMIT 1) AS message_phase,
		       tool.tool_id, call_item.json_body AS call_json, call_item.item_id AS order_item_id
		FROM conversation_items item
		LEFT JOIN tool_invocations tool ON tool.result_item_id=item.item_id
		LEFT JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		LEFT JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		WHERE item.item_id=? OR (item.producer_turn_id=?
		  AND (item.item_kind='assistant_output' OR (item.item_kind='system' AND item.text_body IS NOT NULL) OR
		    (item.item_kind='system' AND json_extract(item.json_body, '$.kind')='reasoning') OR
		    (item.item_kind='system' AND json_extract(item.json_body, '$.context_kind')='${HOSTED_SEARCH_KIND}') OR
		    (item.item_kind='system' AND json_extract(item.json_body, '$.kind')='${SESSION_STOP_SUMMARY_KIND}') OR
		    (item.item_kind='system' AND json_extract(item.json_body, '$.kind') IN ('${REOPEN_REPORT_SECTION_KIND}','reopen_report_resume_note')) OR
		    (item.item_kind='tool_result' AND operation.operation_status IN ('finished','crashed'))))
		ORDER BY CASE WHEN item.item_id=? THEN 0 ELSE 1 END, item.item_ordinal
	`)
		.all(inputItemId, turnId, inputItemId) as HistoricalItem[];
	const produced = items.filter((item) => item.item_id !== inputItemId).map((item) => ({
		itemId: item.item_id, orderItemId: item.order_item_id ?? undefined,
		deliveryEventSeq: undefined as number | undefined, value: item,
	}));
	// A call without a result Item still stands in the history; see unsettled-tool-calls.ts.
	for (const call of readUnsettledToolCalls(db, turnId)) produced.push({
		itemId: call.resultItemId, orderItemId: call.callItemId, deliveryEventSeq: undefined as number | undefined,
		value: { item_id: call.resultItemId, item_kind: "tool_result", text_body: null, json_body: null, tool_id: call.snapshot.toolId, call_json: null },
	});
	for (const user of readAppliedTurnInputs(db, turnId)) produced.push({
		itemId: user.itemId, orderItemId: undefined, deliveryEventSeq: user.deliveryEventSeq,
		value: { item_id: user.itemId, item_kind: "user_input", text_body: user.jsonBody ? null : user.text,
			json_body: user.jsonBody, tool_id: null, call_json: null },
	});
	// The NodeResult is not appended: it is the accepted ai_node.complete call's own arguments, already here.
	return [...items.filter((item) => item.item_id === inputItemId), ...orderCausalTurnItems(db, produced)];
}

/**
 * The Turn's published AINode result as a history row, for a Turn a context checkpoint covers: its complete
 * call is summarised away, so this is the one copy of the result left. AINode completion is owned by
 * NodeResult, and only the last Turn for that NodeRun can own it. Its id is the NodeResult id, which has no
 * Conversation ordinal, so the cut keeps it unless the checkpoint lists it in covered_result_ids.
 */
export function readTurnResultHandoff(db: StorageReader, turnId: string): HistoricalItem[] {
	const result = db.sqlite
		.prepare(`
		SELECT result.node_result_id AS item_id, 'result_handoff' AS item_kind,
		       result.text_body, result.json_body, NULL AS tool_id, NULL AS call_json
		FROM turns turn JOIN node_results result ON result.node_run_id=turn.node_run_id
		WHERE turn.turn_id=? AND turn.status='completed'
		  AND NOT EXISTS (SELECT 1 FROM turns later
		    WHERE later.node_run_id=turn.node_run_id AND later.turn_ordinal>turn.turn_ordinal)
	`)
		.get(turnId) as HistoricalItem | undefined;
	return result ? [result] : [];
}

export function historicalItemText(
	db: StorageReader,
	row: HistoricalItem,
	visibleToolIds?: ReadonlySet<string>,
): string | undefined {
	if (row.item_kind === "tool_result") {
		const unsettled = readUnsettledToolCall(db, row.item_id);
		if (unsettled) {
			return visibleToolIds && !visibleToolIds.has(unsettled.snapshot.toolId) ? undefined : JSON.stringify({
				tool_id: unsettled.snapshot.toolId, arguments_json: unsettled.snapshot.toolArguments, ok: false,
				summary: unsettled.snapshot.summary, output: unsettled.snapshot.modelText,
			});
		}
		if (
			!row.tool_id ||
			row.tool_id.startsWith("tool:graph.") ||
			(visibleToolIds && !visibleToolIds.has(row.tool_id))
		)
			return undefined;
		const result = materializeToolResult(
			db,
			readNormalizedToolResultItemSync(db, row.item_id),
		);
		const call = row.call_json ? JSON.parse(row.call_json) : {};
		const rendered = renderToolResultFollowups([
			{ toolId: row.tool_id, ...result, toolArguments: call.arguments_json },
		])[0]?.tool_result;
		return JSON.stringify({
			tool_id: row.tool_id,
			arguments_json: rendered?.toolArguments,
			ok: result.ok,
			summary: rendered?.summary,
			output: rendered?.modelText ?? result.structured,
			...(rendered?.contentRefs?.length
				? { content_refs: rendered.contentRefs }
				: {}),
		});
	}
	if (row.item_kind === "user_input" && row.json_body !== null) {
		const accepted = readAcceptedInputContentSync(db, row.item_id);
		if (accepted) return accepted.text;
	}
	if (row.text_body !== null) return row.text_body;
	if (row.json_body === null) return undefined;
	const search = row.item_kind === "system" ? hostedSearchItemText(row.json_body) : undefined;
	if (search !== undefined) return search;
	// The report a Session Stop or Kill hands to the next real input: the model reads its text, not the stored body.
	const stopSummary = row.item_kind === "system" ? sessionStopSummaryItemText(row.json_body) ?? reopenReportSectionItemText(row.json_body) : undefined;
	if (stopSummary !== undefined) return stopSummary;
	const value: unknown = JSON.parse(row.json_body);
	return typeof value === "string" ? value : JSON.stringify(value);
}

export function historicalItemContent(
	db: StorageReader,
	row: HistoricalItem,
): ModelInputContentPart[] | undefined {
	if (row.item_kind !== "user_input" || row.json_body === null) return undefined;
	return readAcceptedInputContentSync(db, row.item_id)?.parts;
}
