import { parseStoredConversationInput } from "../../core";
import { applyTurnAbandon, assertCaptainTurnTarget } from "../commands/commandTurnRetry";
import { CommandAdmissionRejectedError } from "../commands/commandStore";
import { readUnresolvedRetryableTurnIdSync } from "../conversations/namedAgentTurn";
import type { CommandRequest } from "../commands/commandTypes";
import type { StorageReader, StorageTransaction } from "../types";
export function assertCaptainReportBoundarySync(source: StorageReader, conversationId: string, turnId: string, seq: number): void {
    const pending = readUnresolvedRetryableTurnIdSync(source, conversationId);
    const boundary = source.sqlite.prepare(`SELECT 1 FROM events WHERE event_seq=? AND subject_id=? AND event_type='turn.interrupted_retryable' AND NOT EXISTS(SELECT 1 FROM events r WHERE r.caused_by_event_seq=events.event_seq AND r.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned'))`).get(seq, turnId);
    if (pending !== turnId || !boundary)
        throw new CommandAdmissionRejectedError('captain_pending_boundary_stale', 'The pending Captain retryable boundary changed or was already handled; refresh the report and choose its exact boundary again.');
    assertCaptainTurnTarget(source, conversationId, turnId);
}
/** Abandon and accepted report input are one normalized command transaction. Resume claims at queue application. */
export function claimCaptainReportPendingInTx(tx: StorageTransaction, request: CommandRequest, at: string): void {
    if (request.command_type !== 'captain.send_message')
        return;
    const choice = request.captain_pending_turn;
    const json = request.input.json;
    const hasReport = !!json && typeof json === 'object' && !Array.isArray(json) && 'parts' in json && parseStoredConversationInput(json).parts.some(part => part.type === 'restart_report');
    if (!hasReport) {
        if (choice)
            throw new CommandAdmissionRejectedError('captain_report_required', 'A pending-reply choice requires a reopen report attachment.');
        return;
    }
    if (!choice) {
        if (readUnresolvedRetryableTurnIdSync(tx, request.conversation_id))
            throw new CommandAdmissionRejectedError('captain_pending_choice_required', 'Captain has a pending retryable reply. Choose its exact boundary: abandon_and_send (default) or resume_with_report.');
        return;
    }
    assertCaptainReportBoundarySync(tx, request.conversation_id, choice.turn_id, choice.expected_retryable_event_seq);
    if (choice.choice === 'abandon_and_send')
        applyTurnAbandon(tx, { conversation_id: request.conversation_id, ...choice }, at);
}
