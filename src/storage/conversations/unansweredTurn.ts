import { AI_NODE_VISIT_FRAME_KIND, CONTEXT_CHECKPOINT_KIND } from "./historyKindConstants";
import type { StorageTransaction, StorageReader } from "../types";

/**
 * The Turn had a model call that ended successfully and was not a context compaction call.
 * Compaction calls write their own response Items (the summary, reasoning) under the Turn, so
 * Items alone do not show that the model ever answered the Turn's input. Compaction calls are
 * named `…_context_compaction…`, and every checkpoint names the call that wrote it.
 */
const MODEL_ANSWER_SQL = (turnColumn: string, fromCallOrdinal = "0") => `EXISTS (
	SELECT 1 FROM model_calls answer
	JOIN operations answer_operation ON answer_operation.operation_id=answer.model_call_id
	WHERE answer.turn_id=${turnColumn} AND answer_operation.outcome='success'
	  AND answer.call_ordinal>=${fromCallOrdinal}
	  AND answer.model_call_id NOT GLOB '*_context_compaction*'
	  AND NOT EXISTS (
	    SELECT 1 FROM conversation_items checkpoint
	    WHERE checkpoint.producer_turn_id=answer.turn_id AND checkpoint.item_kind='system'
	      AND json_extract(checkpoint.json_body,'$.checkpoint_kind')='${CONTEXT_CHECKPOINT_KIND}'
	      AND json_extract(checkpoint.json_body,'$.model_call_id')=answer.model_call_id))`;

/** A conditional report uses this same successful, non-compaction-answer fact in its Session schema carrier fence. */
export const turnModelAnsweredSql = (turnColumn: string): string => MODEL_ANSWER_SQL(turnColumn);

/**
 * A node Turn that "Send now" replaced with another Turn of the same NodeRun after its visit
 * started: its input is the message the visit works from, so it stays for the replacement.
 */
const REPLACED_NODE_VISIT_SQL = (alias: string) => `(${alias}.node_run_id IS NOT NULL AND EXISTS (
	SELECT 1 FROM events transition
	JOIN turns replacement ON replacement.turn_id=json_extract(transition.payload_json,'$.replacement_turn_id')
	WHERE transition.event_type='interrupt.transitioned'
	  AND json_extract(transition.payload_json,'$.old_turn_id')=${alias}.turn_id
	  AND replacement.node_run_id=${alias}.node_run_id)
	AND EXISTS (
	SELECT 1 FROM conversation_items frame
	WHERE frame.producer_turn_id=${alias}.turn_id AND frame.item_kind='system'
	  AND json_extract(frame.json_body,'$.context_kind')='${AI_NODE_VISIT_FRAME_KIND}'))`;

/**
 * SQL condition, for the `turns` row aliased `alias`, that the Turn belongs in later model requests.
 * A Turn that ended (failed, cancelled, interrupted) before any model call answered it is left out of
 * later requests, whether its input was refused before sending or the provider returned an error: a
 * message the model refuses, such as an image it cannot read or a message too large for the window,
 * would otherwise fail every later request the same way. Running Turns, completed Turns, and Turns
 * whose model answered before they failed (tools may have run) keep their history, and so does a node
 * Turn replaced by "Send now" within its visit: only its unanswered part is gone.
 */
export function turnKeepsHistorySql(alias: string): string {
	return `(${alias}.status NOT IN ('failed','cancelled','interrupted') OR ${MODEL_ANSWER_SQL(`${alias}.turn_id`)} OR ${REPLACED_NODE_VISIT_SQL(alias)})`;
}

/**
 * Whether a message added to a running Turn (a Guide) belongs in later requests. It entered the
 * call that delivered it; when the Turn then ended unsuccessfully, it stays only if that call or a
 * later one (a retry) ended successfully. A Guide that only ever rode in failed calls is left out for
 * the same reason as an unanswered Turn's own input. Turns still running keep every delivered Guide.
 */
export function appliedTurnInputAnswered(db: StorageReader, turnId: string, deliveringModelCallId: string): boolean {
	const row = db.sqlite.prepare(`
		SELECT turn.status NOT IN ('failed','cancelled','interrupted')
		    OR ${MODEL_ANSWER_SQL("turn.turn_id", "(SELECT call_ordinal FROM model_calls WHERE model_call_id=?)")} AS answered
		FROM turns turn WHERE turn.turn_id=?
	`).get(deliveringModelCallId, turnId) as { answered: number } | undefined;
	return row?.answered === 1;
}

/** Whether a model call answered this Turn (see `turnKeepsHistorySql`). */
export function turnModelAnswered(db: StorageReader, turnId: string): boolean {
	const row = db.sqlite.prepare(`SELECT ${MODEL_ANSWER_SQL("?")} AS answered`).get(turnId) as { answered: number } | undefined;
	return row?.answered === 1;
}
