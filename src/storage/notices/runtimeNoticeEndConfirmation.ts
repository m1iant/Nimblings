import { firstLineWithin, SHELL_EXIT_NOTICE_ID_PREFIX } from "../../core";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import { readShellProcessEndConfirmationSync } from "../operations/shellProcessEndConfirmation";
import { appliedTurnInputAnswered, turnKeepsHistorySql } from "../conversations/unansweredTurn";
import { readTurnSteerSync } from "../conversations/turnSteerState";
import type { SessionDbHandle, StorageTransaction } from "../types";
import { nowIso } from "../utils";

const PREFIX = "item_shell_end_confirmation_";
export const SHELL_NOTICE_STOP_UNCONFIRMED_TEXT = "it is not confirmed that the process has exited";
export const SHELL_NOTICE_HOST_CLOSED_TEXT = "was ended because the host was shut down. The runtime confirmed that the process ended; this does not mean the command finished its task successfully. The command was not restarted";
export const SHELL_NOTICE_LOST_TEXT = "was lost: the runtime no longer holds it";
const USER = "The user confirmed it had ended; this does not confirm that the stop attempt succeeded.";
const USER_LOST = "The user confirmed it had ended.";
const LOST_CONFIRMED = "The user has confirmed that the process is no longer running.";
const SYSTEM = "Its end after the stop was confirmed.";
type Source = Pick<StorageTransaction, "sqlite">;

/** Not a read receipt: this only recognizes the old renderer's uncertainty in a trusted delivery's own paragraph. */
function uncertainHeader(text: string, processRef: string): string | undefined {
	return text.split("\n").find(line => line.startsWith(`[Runtime notice, not a user message] Your background command ${processRef} `)
		&& (line.includes(SHELL_NOTICE_STOP_UNCONFIRMED_TEXT) || (line.includes(SHELL_NOTICE_LOST_TEXT) && !line.includes(LOST_CONFIRMED))));
}

/** Called inside the Item/delivery transaction; source rows and the first durable confirmation share its snapshot. */
export function runtimeNoticeTextWithEndConfirmation(source: Source, notice: {
	source_kind: string; process_ref?: string; model_tool_call_id?: string | null; stopped_by_agent_kind?: string | null; stopped_by_teammate_id?: string | null; cleanup_reason?: string | null;
}, text: string): string {
	if (notice.source_kind !== "shell_exit" || !notice.process_ref) return text;
	const old = uncertainHeader(text.split("\n")[0] ?? "", notice.process_ref);
	if (!old) return text;
	const fact = readShellProcessEndConfirmationSync(source, notice.process_ref);
	if (!fact) return text;
	const identity = `[Runtime notice, not a user message] Your background command ${notice.process_ref}${notice.model_tool_call_id ? ` (your tool call ${notice.model_tool_call_id})` : ""}`;
	const lines = text.split("\n"), index = lines.indexOf(old);
	if (old.includes(SHELL_NOTICE_LOST_TEXT)) {
		lines[index] = `${identity} ${SHELL_NOTICE_LOST_TEXT} (for example after a host restart), so it is not known whether it finished or how it ended. ${LOST_CONFIRMED} Look at what it wrote before relying on it; nothing was rerun.`;
		return lines.join("\n");
	}
	// A close fence records an intent, not a successful stop. This exact process's fence and explicit
	// system confirmation are read inside the delivery transaction, including when the initial scan was stale.
	if (notice.cleanup_reason === "session_close" && fact.confirmed_by === "system" && fact.reason === "stop_succeeded"
		&& source.sqlite.prepare(`SELECT 1 FROM shell_processes process JOIN operations operation ON operation.operation_id=process.process_ref
			WHERE process.process_ref=? AND operation.operation_status='finished' AND operation.outcome='cancelled'
			  AND json_extract(process.diagnostics_json,'$.observation_kind')='stop_fence'
			  AND json_extract(process.diagnostics_json,'$.cleanup_reason')='session_close'
			  AND EXISTS (SELECT 1 FROM events confirmation WHERE confirmation.operation_id=process.process_ref
			    AND confirmation.event_type='shell_process.end_confirmed'
			    AND json_extract(confirmation.payload_json,'$.stopped_by')='system'
			    AND json_extract(confirmation.payload_json,'$.reason')='stop_succeeded')`).get(notice.process_ref)) {
		lines[index] = `${identity} ${SHELL_NOTICE_HOST_CLOSED_TEXT}.`;
		if (lines.at(-1) === "No output was captured in this notice. Check the process for final output.") lines[lines.length - 1] = "No output was captured.";
		return lines.join("\n");
	}
	lines[index] = `${identity}: ${fact.reason === "user_confirmed_ended" ? USER : SYSTEM}`;
	const by = notice.stopped_by_agent_kind === "captain" ? "Captain" : notice.stopped_by_agent_kind === "teammate" && notice.stopped_by_teammate_id ? `Teammate ${notice.stopped_by_teammate_id}` : undefined;
	if (by) lines.splice(index + 2, 0, `Stop requested by: ${by}`);
	return lines.join("\n");
}

/** A correction is authenticated by its original delivery and process confirmation, without creating another delivery. */
export function runtimeNoticeCorrectionItemSql(itemExpr: string): string {
	return `EXISTS (SELECT 1 FROM captain_runtime_notice_deliveries correction_delivery
		JOIN shell_processes correction_process ON correction_delivery.notice_id='${SHELL_EXIT_NOTICE_ID_PREFIX}' || correction_process.origin_tool_invocation_id
		JOIN events correction_fact ON correction_fact.operation_id=correction_process.process_ref AND correction_fact.event_type='shell_process.end_confirmed'
		JOIN conversation_items correction_item ON correction_item.item_id=${itemExpr}
		JOIN conversation_items correction_original ON correction_original.item_id=correction_delivery.item_id
		WHERE correction_item.item_kind='system' AND correction_item.text_body IS NOT NULL
		  AND correction_item.conversation_id=correction_original.conversation_id
		  AND correction_item.item_id='${PREFIX}' || correction_delivery.delivery_id || '_' || correction_fact.event_seq || '_' || correction_item.producer_turn_id
		  AND NOT EXISTS (SELECT 1 FROM events earlier_confirmation WHERE earlier_confirmation.operation_id=correction_fact.operation_id
		    AND earlier_confirmation.event_type='shell_process.end_confirmed' AND earlier_confirmation.event_seq<correction_fact.event_seq))`;
}

export function readRuntimeNoticeCorrectionItemIdsSync(source: Source, turnId: string): string[] {
	return (source.sqlite.prepare(`SELECT item_id FROM conversation_items WHERE producer_turn_id=? AND ${runtimeNoticeCorrectionItemSql("conversation_items.item_id")} ORDER BY item_ordinal`)
		.all(turnId) as Array<{ item_id: string }>).map(row => row.item_id);
}

/**
 * Append to a real, live request's Turn, never to a new input or an old terminal Turn. Queued future/cancelled inputs are
 * excluded: only this Turn's input/produced Items and retained earlier history can supply a correction. First confirmation wins.
 * No delivery is written and no old body changes. A failed, historyless attempt may be carried by a later legal Turn.
 */
export function appendRuntimeNoticeEndCorrectionsInTx(tx: StorageTransaction, turnId: string, at = nowIso()): string[] {
	const candidates = tx.sqlite.prepare(`
		SELECT d.delivery_id,d.notice_id,d.item_id,original.text_body,process.process_ref,process.command,
		       json_extract(call_item.json_body,'$.model_tool_call_id') AS model_tool_call_id,
		       confirmation.event_seq,confirmation.payload_json,carrier.turn_id AS carrier_turn_id,
		       carrier.input_item_id AS carrier_input_item_id,original.producer_turn_id,guide.command_id AS guide_command_id
		FROM turns current JOIN captain_runtime_notice_deliveries d
		JOIN conversation_items original ON original.item_id=d.item_id AND original.conversation_id=current.conversation_id
		JOIN shell_processes process ON d.notice_id='${SHELL_EXIT_NOTICE_ID_PREFIX}' || process.origin_tool_invocation_id
		JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		JOIN events confirmation ON confirmation.operation_id=process.process_ref AND confirmation.event_type='shell_process.end_confirmed'
		LEFT JOIN commands guide ON guide.input_item_id=original.item_id AND guide.command_type='turn.steer'
		LEFT JOIN turns carrier ON carrier.input_item_id=original.item_id OR carrier.turn_id=original.producer_turn_id OR carrier.turn_id=guide.target_turn_id
		WHERE current.turn_id=? AND current.status NOT IN ('completed','failed','cancelled','interrupted')
		  AND (carrier.turn_id=current.turn_id OR (carrier.status IN ('completed','failed','cancelled','interrupted') AND ${turnKeepsHistorySql("carrier")}))
		  AND NOT EXISTS (SELECT 1 FROM events earlier WHERE earlier.operation_id=confirmation.operation_id AND earlier.event_type='shell_process.end_confirmed' AND earlier.event_seq<confirmation.event_seq)
		ORDER BY original.item_ordinal,d.delivery_id
	`).all(turnId) as Array<{ delivery_id: number; notice_id: string; item_id: string; text_body: string | null; process_ref: string; command: string; model_tool_call_id: string | null; event_seq: number; payload_json: string;
		carrier_turn_id: string; carrier_input_item_id: string; producer_turn_id: string | null; guide_command_id: string | null }>;
	const turn = tx.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(turnId) as { conversation_id: string } | undefined;
	if (!turn) return [];
	const appended: string[] = [];
	for (const row of candidates) {
		if (row.carrier_input_item_id !== row.item_id && row.producer_turn_id !== row.carrier_turn_id) {
			const guide = row.guide_command_id ? readTurnSteerSync(tx, row.guide_command_id) : null;
			if (!guide || guide.target_turn_id !== row.carrier_turn_id) continue;
			if (guide.target_turn_id === turnId ? !["pending", "applied"].includes(guide.status)
				: !guide.application || !appliedTurnInputAnswered(tx, guide.target_turn_id, guide.application.model_call_id)) continue;
		}
		const oldHeader = row.text_body && uncertainHeader(row.text_body, row.process_ref);
		if (!oldHeader) continue;
		const base = `${PREFIX}${row.delivery_id}_${row.event_seq}_`;
		const previous = tx.sqlite.prepare(`SELECT 1 FROM conversation_items item JOIN turns producer ON producer.turn_id=item.producer_turn_id
			WHERE item.item_id=? || producer.turn_id AND item.conversation_id=? AND ${turnKeepsHistorySql("producer")}`).get(base, turn.conversation_id);
		if (previous) continue;
		const fact = JSON.parse(row.payload_json) as { stopped_by?: string; reason?: string };
		const statement = oldHeader.includes(SHELL_NOTICE_LOST_TEXT) ? USER_LOST
			: fact.reason === "user_confirmed_ended" || (!fact.reason && fact.stopped_by !== "system") ? USER : SYSTEM;
		const text = ["[Runtime notice correction, not a user message]",
			`Correction to the earlier runtime notice about your background command ${row.process_ref}${row.model_tool_call_id ? ` (your tool call ${row.model_tool_call_id})` : ""}.`,
			`Command: ${firstLineWithin(row.command, 300)}`, statement,
			"This updates the earlier uncertainty about whether the process has ended; it does not change the recorded command result.",
		].join("\n");
		const item = appendAcceptedItemInTx(tx, { item_id: `${base}${turnId}`, conversation_id: turn.conversation_id,
			item_kind: "system", text_body: text, producer_turn_id: turnId, created_at: at });
		appended.push(item.item_id);
	}
	return appended;
}

/** Retry refresh uses the same owner as ordinary pre-request delivery, without scanning or dispatching queued work. */
export function appendRuntimeNoticeEndCorrectionsForTurn(db: SessionDbHandle, turnId: string, at?: string): void {
	db.transaction(tx => { appendRuntimeNoticeEndCorrectionsInTx(tx, turnId, at); });
}
