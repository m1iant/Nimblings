import { isConversationReopenNoticePendingSync } from "./conversationReopenPolicy";
import { namedAgentTurnHasExactRetryBoundaryInTx } from "../sessions/executionDependencyFactOwner";
import { sessionExecutionAdmissionRejection } from "../sessions/sessionExecutionControl";
import { readCommandQueueStateSync, readQueueScopeOwnerSync } from "../commands/commandQueueState";
import { readCurrentRuntimeEpochSync, readRuntimeTurnCutSync } from "../sessions/sessionRuntimeLifecycle";
import { readUnresolvedRetryableTurnIdSync } from "./namedAgentTurn";
import { submitCommand } from "../commands/commandStore";
import type { StorageTransaction, SessionDbHandle, StorageReader } from "../types";
type RecoveryBlocker = {
	action: "resume" | "abandon";
	code: string;
	message: string;
};
/** Source-epoch facts, never the latest idle epoch's risk sample. No control writer is invoked. */
export function readConversationRecoveryFactsSync(source: StorageReader, conversationId: string) {
	const turnId = readUnresolvedRetryableTurnIdSync(source, conversationId);
	if (!turnId)
		return { pending_resume: undefined };
	const cut = readRuntimeTurnCutSync(source, turnId);
	const retryable = source.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=? ORDER BY event_seq DESC LIMIT 1").get(turnId) as {
		event_seq: number;
	};
	const epoch = cut ? source.sqlite.prepare("SELECT end_kind,boundary_had_work FROM session_runtime_epochs WHERE epoch_id=?").get(cut.epoch_id) as {
		end_kind: "closed" | "lost";
		boundary_had_work: number;
	} : undefined;
	const blockers: RecoveryBlocker[] = [];
	const admission = sessionExecutionAdmissionRejection(source, {
		command_type: "turn.retry_interrupted", client_command_id: "read_only_resume_capability",
		conversation_id: conversationId, turn_id: turnId,
	});
	if (admission)
		blockers.push({ action: "resume", ...admission });
	if (!namedAgentTurnHasExactRetryBoundaryInTx(source, turnId))
		blockers.push({
			action: "resume", code: "retry_boundary_invalid", message: "Retryable boundary no longer qualifies for this Turn.",
		});
	return { pending_resume: {
			source_turn_id: turnId, retryable_event_seq: retryable.event_seq, epoch_id: cut?.epoch_id,
			exit_kind: epoch?.end_kind, had_work: epoch?.boundary_had_work === 1,
			boundary_kind: cut?.boundary_kind ?? "model", can_resume: blockers.length === 0, can_abandon: true, blockers,
		} };
}
export function readConversationReopenStateSync(source: StorageReader, conversationId: string) {
	const epoch = readCurrentRuntimeEpochSync(source);
	const queueScope = `conversation:${conversationId}`;
	const queue = readCommandQueueStateSync(source, queueScope);
	const ordinary = queue.ordered_command_ids.filter(id => source.sqlite.prepare(`SELECT 1 FROM commands c WHERE c.command_id=? AND c.input_item_id IS NOT NULL
	  AND NOT EXISTS(SELECT 1 FROM captain_runtime_notice_deliveries d WHERE d.item_id=c.input_item_id)
	  AND NOT EXISTS(SELECT 1 FROM agent_spawn_deliveries d WHERE d.item_id=c.input_item_id)
	  AND NOT EXISTS(SELECT 1 FROM captain_flow_terminal_deliveries d WHERE d.item_id=c.input_item_id)`).get(id)).length;
	const created = source.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='conversation.created' AND subject_kind='conversation' AND subject_id=? ORDER BY event_seq LIMIT 1").get(conversationId) as {
		event_seq: number;
	} | undefined;
	const previous = epoch && source.sqlite.prepare("SELECT 1 FROM session_runtime_epochs WHERE opened_event_seq<? LIMIT 1").get(epoch.opened_event_seq);
	const blockers = readQueueScopeOwnerSync(source, queueScope) ? [] : [{
			code: "queue_scope_unavailable", message: "The queue owner is missing, terminal, closed or unsupported.",
		}];
	return {
		current_epoch_id: epoch?.epoch_id, opened_event_seq: epoch?.opened_event_seq,
		first_runtime: Boolean(epoch && !previous), new_conversation: Boolean(epoch && created && created.event_seq > epoch.opened_event_seq),
		notice_opening_pending: isConversationReopenNoticePendingSync(source, conversationId),
		pending_ordinary_count: ordinary, queue_held: queue.held, hold: queue.hold,
		can_release: queue.held && blockers.length === 0, blockers,
	};
}
export function abandonInterruptedTurn(db: SessionDbHandle, input: {
	client_command_id: string;
	conversation_id: string;
	turn_id: string;
	expected_retryable_event_seq: number;
}) {
	return submitCommand(db, { command_type: "turn.abandon_interrupted", ...input });
}
/** Request-local frame: after retained history, before the exact original input. */
export function readTurnHostResumeReportSync(source: StorageReader, turnId: string): string | undefined {
	if (source.sqlite.prepare("SELECT 1 FROM conversation_items WHERE producer_turn_id=? AND item_kind='system' AND json_extract(json_body,'$.kind')='reopen_report_section'").get(turnId)) return undefined;
	const turn = source.sqlite.prepare("SELECT retry_of_turn_id FROM turns WHERE turn_id=?").get(turnId) as {
		retry_of_turn_id: string | null;
	} | undefined;
	if (!turn?.retry_of_turn_id)
		return undefined;
	const cut = readRuntimeTurnCutSync(source, turn.retry_of_turn_id);
	if (!cut)
		return undefined;
	const epoch = source.sqlite.prepare("SELECT end_kind FROM session_runtime_epochs WHERE epoch_id=?").get(cut.epoch_id) as {
		end_kind: string;
	};
	const first = epoch.end_kind === 'closed' ? 'The host was shut down before your previous reply finished.' : 'The previous host stopped before your previous reply finished.';
	return `[Runtime report, not a user message] ${first} The user chose Resume. This is a new Turn for the same input; the recorded history is kept. Earlier actions may already have affected files or external systems, and an interrupted action's outcome may be unknown. No previous tool call was automatically retried. Check the recorded results and the current state before repeating an action.`;
}
