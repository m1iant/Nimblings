import { reopenReportActorLabel } from "./reopenReportActorLabel";
import type { JsonValue } from "../../core";
import { reopenReportSectionText } from "../../prompts";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import { readReopenHandBackSync } from "./reopenHandbackFactOwner";
import { handBackItemKey } from "./reopenHandbackPlan";
import { MAX_NOTICE_DELIVERIES } from "../sqlite/schema/schemaNoticeCarrier";
import type { SessionDbHandle, StorageReader, StorageTransaction } from "../types";
import { turnModelAnswered } from "../conversations/unansweredTurn";
import { nowIso } from "../utils";

export const REOPEN_REPORT_SECTION_KIND = "reopen_report_section";
export function reopenReportSectionItemText(body: unknown): string | undefined {
	const value = typeof body === "string" ? JSON.parse(body) as unknown : body;
	return value && typeof value === "object" && "kind" in value && (value.kind === REOPEN_REPORT_SECTION_KIND || value.kind === "reopen_report_resume_note") && "text" in value && typeof value.text === "string" ? value.text : undefined;
}

/** Called by the actual queued-to-running owner, within the same transaction and without adding a wait. */
export function attachReopenReportSectionInTx(tx: StorageTransaction, turnId: string, at = nowIso()): string | undefined {
	const turn = tx.sqlite.prepare(`SELECT turn.conversation_id,turn.node_run_id,turn.status,turn.retry_of_turn_id,
	 (SELECT MIN(event_seq) FROM events WHERE subject_id=turn.turn_id AND event_type='turn.running') AS first_started_seq
	 FROM turns turn WHERE turn_id=?`).get(turnId) as { conversation_id: string; node_run_id: string | null; status: string; retry_of_turn_id: string | null; first_started_seq: number | null } | null;
	if (!turn || turn.node_run_id || turn.status !== "running" || !turn.first_started_seq) return undefined;
	const handoffs = tx.sqlite.prepare(`SELECT handoff.report_id,handoff.action_id FROM reopen_report_handoffs handoff
	 JOIN session_runtime_epochs epoch ON epoch.epoch_id=handoff.execution_epoch_id
	 WHERE handoff.conversation_id=? AND epoch.ended_event_seq IS NULL AND epoch.close_started_event_seq IS NULL
	 AND handoff.after_event_seq<? ORDER BY handoff.report_id`).all(turn.conversation_id, turn.first_started_seq) as Array<{ report_id: number; action_id: string }>;
	const pending = handoffs.filter(handoff => {
		const carriers = tx.sqlite.prepare(`SELECT turn.turn_id,turn.status FROM reopen_report_section_deliveries delivery
		 JOIN conversation_items item ON item.item_id=delivery.item_id JOIN turns turn ON turn.turn_id=item.producer_turn_id
		 WHERE delivery.report_id=? AND delivery.conversation_id=?`).all(handoff.report_id, turn.conversation_id) as Array<{ turn_id: string; status: string }>;
		return carriers.length < MAX_NOTICE_DELIVERIES && !carriers.some(carrier => turnModelAnswered(tx, carrier.turn_id) || !["completed", "failed", "cancelled", "interrupted"].includes(carrier.status));
	});
	if (!pending.length) return undefined;
	const text = pending.map(handoff => {
		const action = readReopenHandBackSync(tx, handoff.action_id)!;
		const section = action.scope.sections.find(section => section.report_id === handoff.report_id && section.conversation_id === turn.conversation_id)!;
		const outcomes = (conversationId: string) => action.scope.steps.filter(step => step.conversation_id === conversationId).map(step => {
			const result = action.steps.find(result => result.step_key === step.step_key);
			return { action: ({ handoff: "Hand this report to its conversation", resume: "Resume the interrupted reply", continue: "Continue the paused Flow", release: "Release the reopen Hold" })[step.stage], result: result?.result, ...(typeof result?.detail.message === "string" ? { reason: result.detail.message } : {}) };
		});
		const others = [...new Map(action.scope.sections.filter(other => other.conversation_id !== turn.conversation_id).map(other => [other.conversation_id,
			{ name: (action.requested_by.conversation_labels as Record<string, string> | undefined)?.[other.conversation_id] ?? reopenReportActorLabel(tx, other.actor.actor_id), steps: outcomes(other.conversation_id) }])).values()];
		return reopenReportSectionText({ reopenedAt: section.reopened_at, conversation: section.conversation_id, note: (action.requested_by.conversation_notes as Record<string, string[]> | undefined)?.[turn.conversation_id]?.join("\n") ?? action.note, initiator: (action.requested_by.kind === "captain" || action.requested_by.kind === "teammate") ? String(action.requested_by.actor_label ?? reopenReportActorLabel(tx, String(action.requested_by.actor_id))) : undefined, resumed: Boolean(turn.retry_of_turn_id),
			items: section.items.map(item => ({ kind: item.kind, id: item.object_id, source: item.initiator.first_line,
				// A later hand-back may Resume this reply before the first handoff is delivered.
				// The carrier itself proves this item was included, without rewriting the frozen scope.
				excluded: section.excluded_item_keys.includes(handBackItemKey(item)) && !(item.kind === "interrupted_turn" && item.object_id === turn.retry_of_turn_id), resolved: item.current.state === "resolved",
				unknown: item.at_generation.external_outcome === "unknown", notAttempted: item.at_generation.runtime_fact === "not_attempted_host_reopened", failedBeforeReopen: item.at_generation.runtime_fact === "failed_before_host_reopened" })), steps: outcomes(turn.conversation_id), others });
	}).join("\n\n");
	const item = appendAcceptedItemInTx(tx, { conversation_id: turn.conversation_id, producer_turn_id: turnId, item_kind: "system",
		json_body: { kind: REOPEN_REPORT_SECTION_KIND, report_ids: pending.map(handoff => handoff.report_id), action_id: pending[pending.length - 1]!.action_id, text } as JsonValue, created_at: at });
	for (const handoff of pending) tx.sqlite.prepare("INSERT INTO reopen_report_section_deliveries(report_id,conversation_id,item_id,created_at) VALUES(?,?,?,?)").run(handoff.report_id, turn.conversation_id, item.item_id, at);
	return item.item_id;
}

export const attachReopenReportSectionForTurn = (db: SessionDbHandle, turnId: string, at?: string) => db.transaction(tx => attachReopenReportSectionInTx(tx, turnId, at));
export function turnHasReopenReportSection(source: StorageReader, turnId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 FROM conversation_items WHERE producer_turn_id=? AND item_kind='system' AND json_extract(json_body,'$.kind')=?`).get(turnId, REOPEN_REPORT_SECTION_KIND));
}
