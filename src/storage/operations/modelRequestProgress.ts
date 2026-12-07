import {
	modelRequestProgressSchema,
	type ModelRequestProgress,
} from "../../core";
import { parseEventDraft } from "../eventWriter";
import { readOperationStateAtEventSync } from "../repositoryReaders/conversationHistoryAtEvent";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";

export type ModelRequestProgressSnapshot = {
	model_call_id: string;
	progress: ModelRequestProgress;
	phase_since: string;
	/** Last durable behavioral observation, not a heartbeat or token timestamp. */
	last_observed_at: string;
	event_seq: number;
};

export function recordModelRequestProgressInTx(
	tx: StorageTransaction,
	input: { model_call_id: string; progress: unknown; occurred_at?: string },
): number | undefined {
	const progress = modelRequestProgressSchema.parse(input.progress);
	if (!activeOwner(tx, input.model_call_id)) return undefined;
	const previous = latestProgressEvents(tx, input.model_call_id).at(-1);
	if (
		previous &&
		stableJson(JSON.parse(previous.payload_json).progress) ===
			stableJson(progress)
	)
		return undefined;
	const event = parseEventDraft({
		event_type: "model_call.progress",
		operation_id: input.model_call_id,
		occurred_at: input.occurred_at,
		payload: { progress },
	});
	return Number(
		tx.sqlite
			.prepare(
				"INSERT INTO events(event_type, occurred_at, operation_id, payload_json) VALUES (?, ?, ?, ?)",
			)
			.run(
				event.event_type,
				event.occurred_at,
				event.operation_id,
				stableJson(event.payload),
			).lastInsertRowid,
	);
}

/** Exact current call and active owner, evaluated at the requested publication boundary. */
export function readModelRequestProgressSync(
	tx: StorageReader,
	modelCallId: string,
	throughEventSeq?: number,
): ModelRequestProgressSnapshot | undefined {
	if (
		throughEventSeq !== undefined &&
		(!Number.isSafeInteger(throughEventSeq) || throughEventSeq < 0)
	)
		throw new Error("Invalid progress event boundary.");
	const owner = activeOwner(tx, modelCallId, throughEventSeq);
	if (!owner) return undefined;
	let snapshot: ModelRequestProgressSnapshot = {
		model_call_id: modelCallId,
		progress: {
			phase: "preparing_provider_request",
			evidence: "model_call_started",
		},
		phase_since: owner.occurred_at,
		last_observed_at: owner.occurred_at,
		event_seq: owner.event_seq,
	};
	for (const event of latestProgressEvents(tx, modelCallId, throughEventSeq)) {
		const progress = modelRequestProgressSchema.parse(
			JSON.parse(event.payload_json).progress,
		);
		const samePhase =
			progress.phase === snapshot.progress.phase &&
			(progress.phase !== "tool_arguments" ||
				(snapshot.progress.phase === "tool_arguments" &&
					progress.tool_call_id === snapshot.progress.tool_call_id));
		snapshot = {
			model_call_id: modelCallId,
			progress,
			phase_since: samePhase ? snapshot.phase_since : event.occurred_at,
			last_observed_at: event.occurred_at,
			event_seq: event.event_seq,
		};
	}
	return snapshot;
}

type ProgressEvent = {
	event_seq: number;
	occurred_at: string;
	payload_json: string;
};
function latestProgressEvents(
	tx: StorageReader,
	id: string,
	cutoff?: number,
): ProgressEvent[] {
	return tx.sqlite
		.prepare(
			`SELECT event_seq, occurred_at, payload_json FROM events WHERE operation_id=? AND event_type='model_call.progress' ${cutoff === undefined ? "" : "AND event_seq<=?"} ORDER BY event_seq`,
		)
		.all(id, ...(cutoff === undefined ? [] : [cutoff])) as ProgressEvent[];
}

function activeOwner(
	tx: StorageReader,
	id: string,
	cutoff?: number,
): { event_seq: number; occurred_at: string } | undefined {
	const owner = tx.sqlite
		.prepare(`
		SELECT call.turn_id, call.call_ordinal, turn_row.node_run_id, node.flow_run_id,
		       operation.operation_status, turn_row.status AS turn_status, node.status AS node_status, flow.status AS flow_status,
		       started.event_seq, started.occurred_at
		FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id
		JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
		LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		JOIN events started ON started.operation_id=call.model_call_id AND started.event_type='operation.starting'
		WHERE call.model_call_id=? ${cutoff === undefined ? "" : "AND started.event_seq<=?"}
	`)
		.get(id, ...(cutoff === undefined ? [] : [cutoff])) as ActiveOwnerRow | undefined;
	if (!owner) return undefined;
	if (
		tx.sqlite
			.prepare(
				`SELECT 1 FROM model_calls next_call JOIN events started ON started.operation_id=next_call.model_call_id AND started.event_type='operation.starting' WHERE next_call.turn_id=? AND next_call.call_ordinal>? ${cutoff === undefined ? "" : "AND started.event_seq<=?"} LIMIT 1`,
			)
			.get(
				owner.turn_id,
				owner.call_ordinal,
				...(cutoff === undefined ? [] : [cutoff]),
			)
	)
		return undefined;
	if (cutoff === undefined ? ownerEndedNow(owner) : ownerEndedAtEvent(tx, id, owner, cutoff))
		return undefined;
	return owner;
}

type ActiveOwnerRow = {
	turn_id: string;
	call_ordinal: number;
	node_run_id: string | null;
	flow_run_id: string | null;
	operation_status: string;
	turn_status: string;
	node_status: string | null;
	flow_status: string | null;
	event_seq: number;
	occurred_at: string;
};

/** Current state: the call, its Turn, NodeRun or FlowRun has already ended. */
function ownerEndedNow(owner: ActiveOwnerRow): boolean {
	return (
		["finished", "crashed"].includes(owner.operation_status) ||
		["completed", "failed", "cancelled", "interrupted"].includes(
			owner.turn_status,
		) ||
		(owner.node_status !== null &&
			["succeeded", "failed", "cancelled", "interrupted"].includes(
				owner.node_status,
			)) ||
		(owner.flow_status !== null &&
			["succeeded", "failed", "cancelled", "interrupted"].includes(
				owner.flow_status,
			))
	);
}

/** As of an Event position: the call had ended, or a terminal Event of its Turn, NodeRun or FlowRun was already written. */
function ownerEndedAtEvent(
	tx: StorageReader,
	id: string,
	owner: ActiveOwnerRow,
	cutoff: number,
): boolean {
	const state = readOperationStateAtEventSync(tx, id, cutoff);
	if (
		!state ||
		state.operation_status === "finished" ||
		state.operation_status === "crashed"
	)
		return true;
	if (
		tx.sqlite
			.prepare(
				`SELECT 1 FROM events WHERE event_seq<=? AND ((event_type='turn.terminal' AND subject_id=?) OR (event_type='node_run.terminal' AND subject_id=?) OR (event_type='flow_run.terminal' AND subject_id=?)) LIMIT 1`,
			)
			.get(cutoff, owner.turn_id, owner.node_run_id, owner.flow_run_id)
	)
		return true;
	return false;
}
