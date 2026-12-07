import type { JsonValue } from "../../core";
import { markToolResultBatch, type ToolResultFollowupSnapshot } from "../../modelContext";
import { UNSETTLED_TOOL_CALL_OTHER_TEXT, UNSETTLED_TOOL_CALL_RESTART_TEXT, UNSETTLED_TOOL_CALL_STOPPED_TEXT } from "../../prompts";
import type { SessionDbHandle, StorageReader } from "../../storage";

/**
 * A call the model made that has no result Item: the schema keeps `result_item_id` empty when the call crashed or its outcome is
 * cancelled, interrupted or unknown (the host restarted while it ran, the user stopped or interrupted it). The model still has to see
 * that it made the call and that nothing is known about what it did, so its history carries a result made from the call itself and the
 * error the runtime stored. Nothing is written: the result is read again, the same way, each time.
 */
const UNSETTLED_TOOL_RESULT_PREFIX = "unsettled_call:";

type UnsettledToolCall = {
	/** Stands where a result Item's id would: `unsettled_call:` plus the ToolInvocation id. */
	resultItemId: string;
	callItemId: string;
	callItemOrdinal: number;
	snapshot: ToolResultFollowupSnapshot;
};

function isUnsettledToolResultId(itemId: string): boolean {
	return itemId.startsWith(UNSETTLED_TOOL_RESULT_PREFIX);
}

type Row = {
	tool_invocation_id: string;
	tool_id: string;
	source_model_call_id: string;
	source_tool_call_item_id: string;
	call_ordinal: number;
	call_json: string;
	error_json: string;
	outcome: string | null;
	terminal_at: string | null;
};

const SELECT = `
	SELECT tool.tool_invocation_id, tool.tool_id, tool.source_model_call_id, tool.source_tool_call_item_id,
	       call_item.item_ordinal AS call_ordinal, call_item.json_body AS call_json,
	       tool.error_json, operation.outcome, operation.terminal_at
	FROM tool_invocations tool
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
	JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
	WHERE tool.result_item_id IS NULL AND tool.error_json IS NOT NULL
	  AND operation.operation_status IN ('finished','crashed')`;

/** The Turn's calls that ended without a stored result, oldest call first. */
export function readUnsettledToolCalls(db: StorageReader, turnId: string): UnsettledToolCall[] {
	const rows = db.sqlite.prepare(`${SELECT} AND call.turn_id=? ORDER BY call_item.item_ordinal`).all(turnId) as Row[];
	return rows.map(unsettled);
}

/** One such call by the id its history row carries; undefined when the id is not one of these or the call has a result after all. */
export function readUnsettledToolCall(db: StorageReader, resultItemId: string): UnsettledToolCall | undefined {
	if (!isUnsettledToolResultId(resultItemId)) return undefined;
	const row = db.sqlite.prepare(`${SELECT} AND tool.tool_invocation_id=?`).get(resultItemId.slice(UNSETTLED_TOOL_RESULT_PREFIX.length)) as Row | undefined;
	return row ? unsettled(row) : undefined;
}

function unsettled(row: Row): UnsettledToolCall {
	const call = record(JSON.parse(row.call_json) as JsonValue);
	const error = record(JSON.parse(row.error_json) as JsonValue);
	const metadata = record(call.provider_metadata);
	const code = typeof error.code === "string" ? error.code : undefined;
	const message = typeof error.message === "string" && error.message.length > 0 ? error.message : undefined;
	const detail = record(error.detail_json);
	// Only the writer's structured marker distinguishes shutdown from a user's Stop/Interrupt.
	const hostClosing = detail.kind === "host_closing_tool_stopped" && (detail.stage === "started" || detail.stage === "before_execution");
	const text = hostClosing && message ? message : row.outcome === "cancelled" || row.outcome === "interrupted"
		? UNSETTLED_TOOL_CALL_STOPPED_TEXT
		: code === "process_loss_unknown" || code === "recovery_unknown" || code === "moved_call_lost_on_restart"
			? UNSETTLED_TOOL_CALL_RESTART_TEXT
			// Its outcome is known (nothing started), so its own text is the whole result, without the outcome-unknown wrapper.
			: code === "captain_graph_run_not_admitted" && message
				? message
				: UNSETTLED_TOOL_CALL_OTHER_TEXT(message);
	const resultItemId = `${UNSETTLED_TOOL_RESULT_PREFIX}${row.tool_invocation_id}`;
	return {
		resultItemId,
		callItemId: row.source_tool_call_item_id,
		callItemOrdinal: row.call_ordinal,
		snapshot: markToolResultBatch({
			resultItemId,
			toolInvocationId: row.tool_invocation_id,
			toolCallId: typeof call.model_tool_call_id === "string" && call.model_tool_call_id ? call.model_tool_call_id : undefined,
			toolId: row.tool_id,
			ok: false,
			summary: "The call has no result.",
			modelText: text,
			toolArguments: call.arguments_json,
			providerMetadata: {
				...metadata,
				provider_call_id: stringOf(metadata.provider_call_id) ?? stringOf(call.model_tool_call_id) ?? "",
				provider_tool_name: stringOf(metadata.provider_tool_name) ?? row.tool_id,
			},
		}, row.source_model_call_id, row.terminal_at ?? undefined),
	};
}

function record(value: JsonValue | undefined): Record<string, JsonValue> {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function stringOf(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}
