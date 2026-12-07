import type { ModelRetryState } from "../../model";
import { parseEventDraft } from "../eventWriter";
import { modelRetryUpdatedSchema } from "./modelRetrySchemas";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";

export type TurnModelRetryState = ModelRetryState & { event_seq: number };

/** Last durable episode snapshot, including closed episodes for historical reads. */
export function readTurnModelRetryStateSync(
	db: StorageReader,
	turnId: string,
	throughEventSeq?: number,
): TurnModelRetryState | undefined {
	if (
		throughEventSeq !== undefined &&
		(!Number.isSafeInteger(throughEventSeq) || throughEventSeq < 0)
	)
		throw new Error("Invalid retry Event boundary.");
	const row = db.sqlite
		.prepare(
			`SELECT event_seq,payload_json FROM events WHERE subject_kind='turn' AND subject_id=? AND event_type='turn.model_retry_updated' ${throughEventSeq === undefined ? "" : "AND event_seq<=?"} ORDER BY event_seq DESC LIMIT 1`,
		)
		.get(turnId, ...(throughEventSeq === undefined ? [] : [throughEventSeq])) as
		| { event_seq: number; payload_json: string }
		| undefined;
	return row
		? {
				...modelRetryUpdatedSchema.parse(JSON.parse(row.payload_json)),
				event_seq: row.event_seq,
			}
		: undefined;
}

export function recordModelRetryStateInTx(
	tx: StorageTransaction,
	turnId: string,
	value: ModelRetryState,
	occurredAt?: string,
): void {
	const state = modelRetryUpdatedSchema.parse(value);
	const owner = tx.sqlite
		.prepare(`SELECT call.call_ordinal FROM model_calls call JOIN turns t ON t.turn_id=call.turn_id
		LEFT JOIN node_runs n ON n.node_run_id=t.node_run_id LEFT JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
		WHERE call.model_call_id=? AND call.turn_id=? AND t.status NOT IN ('completed','failed','cancelled','interrupted')
		AND (n.node_run_id IS NULL OR (n.status NOT IN ('succeeded','failed','cancelled','interrupted') AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')))
		AND NOT EXISTS (SELECT 1 FROM model_calls later WHERE later.turn_id=call.turn_id AND later.call_ordinal>call.call_ordinal)`)
		.get(state.current_model_call_id, turnId);
	if (!owner) return;
	const previous = readTurnModelRetryStateSync(tx, turnId);
	if (previous) {
		const { event_seq: _, ...snapshot } = previous;
		if (stableJson(snapshot) === stableJson(state)) return;
		if (
			previous.episode_id === state.episode_id &&
			(previous.phase === "closed" ||
				state.attempts_started < previous.attempts_started)
		)
			return;
	}
	const event = parseEventDraft({
		event_type: "turn.model_retry_updated",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: occurredAt,
		payload: state,
	});
	tx.sqlite
		.prepare(
			"INSERT INTO events(event_type,occurred_at,subject_kind,subject_id,payload_json) VALUES (?,?,?,?,?)",
		)
		.run(
			event.event_type,
			event.occurred_at,
			event.subject_kind,
			event.subject_id,
			stableJson(event.payload),
		);
}

/** Called in the actual ModelCall start transaction, after the real call exists. */
export function admitModelRetryAttemptInTx(
	tx: StorageTransaction,
	turnId: string,
	modelCallId: string,
	episodeId: string,
	occurredAt?: string,
): void {
	const previous = readTurnModelRetryStateSync(tx, turnId);
	if (
		!previous ||
		previous.episode_id !== episodeId ||
		previous.phase === "closed"
	)
		return;
	const { event_seq: _, retry_at: __, not_before: ___, ...state } = previous;
	recordModelRetryStateInTx(
		tx,
		turnId,
		{
			...state,
			current_model_call_id: modelCallId,
			attempts_started: state.attempts_started + 1,
			phase: "retrying",
		},
		occurredAt,
	);
}
