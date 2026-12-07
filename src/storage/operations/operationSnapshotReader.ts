import type { OperationDetailReadOptions } from "./operationDetailFactReader";
import {
	type OperationDetailFacts,
	type OperationDetailOperation,
	readOperationDetailFactsForBoundarySync,
} from "./operationDetailFactReader";
import { operationDetailFactError } from "./operationDetailFactErrors";
import { readLatestEventSeqSync } from "../repositoryReaders/timeline";
import type { JsonObject } from "../../core";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { parseJsonValue } from "../utils";
import { isRegisteredEventPayload } from "../eventWriter";
import { foldOperationLifecycle } from "../repositoryReaders/lifecycleAtEvent";

export async function readOperationDetailSnapshot(
	db: SessionDbHandle,
	operationId: string,
	eventSeq: number,
	options: OperationDetailReadOptions = {},
): Promise<OperationDetailFacts | null> {
	return db.transaction((tx) =>
		readOperationDetailSnapshotSync(tx, operationId, eventSeq, options),
	);
}

/**
 * Materializes one Operation at an inclusive normalized Event boundary. Parent
 * membership, lifecycle and terminal-publication decisions are all made in
 * the caller's SQLite snapshot.
 */
export function readOperationDetailSnapshotSync(
	tx: StorageReader,
	operationId: string,
	eventSeq: number,
	options: OperationDetailReadOptions = {},
): OperationDetailFacts | null {
	assertSnapshotEventSeq(tx, eventSeq);
	const operation = readOperationLifecycleAtEventSeqSync(
		tx,
		operationId,
		eventSeq,
	);
	if (!operation) return null;
	return readOperationDetailFactsForBoundarySync(
		tx,
		operationId,
		operation,
		{ kind: "event_snapshot", event_seq: eventSeq },
		options,
		(childOperationId) =>
			readOperationLifecycleAtEventSeqSync(tx, childOperationId, eventSeq),
	);
}

export function readOperationLifecycleAtEventSeqSync(
	tx: StorageReader,
	operationId: string,
	eventSeq: number,
): OperationDetailOperation | null {
	assertSnapshotEventSeq(tx, eventSeq);
	const parent = tx.sqlite
		.prepare("SELECT operation_kind FROM operations WHERE operation_id=?")
		.get(operationId) as
		| { operation_kind: OperationDetailOperation["operation_kind"] }
		| undefined;
	const rows = tx.sqlite
		.prepare(`
			SELECT event_seq, event_type, occurred_at, payload_json
			FROM events
			WHERE operation_id=? AND event_seq<=?
			  AND event_type IN (
			    'operation.starting', 'operation.running', 'operation.terminal'
			  )
			ORDER BY event_seq
		`)
		.all(operationId, eventSeq) as OperationLifecycleEventRow[];
	if (rows.length === 0) return null;
	if (!parent) {
		return operationDetailFactError(
			"operation_snapshot_invalid",
			`Operation ${operationId} has lifecycle Events without a parent.`,
		);
	}
	const starts = rows.filter((row) => row.event_type === "operation.starting");
	const running = rows.filter((row) => row.event_type === "operation.running");
	const terminal = rows.filter(
		(row) => row.event_type === "operation.terminal",
	);
	if (
		starts.length !== 1 ||
		rows[0]?.event_type !== "operation.starting" ||
		running.length > 1 ||
		terminal.length > 1 ||
		(terminal.length === 1 && rows.at(-1)?.event_type !== "operation.terminal")
	) {
		return operationDetailFactError(
			"operation_lifecycle_invalid",
			`Operation ${operationId} has an invalid lifecycle Event sequence.`,
		);
	}
	for (const row of starts) {
		if (!isRegisteredEventPayload("operation.starting", parseJsonValue(row.payload_json))) {
			operationDetailFactError("operation_lifecycle_invalid", `Operation lifecycle Event ${row.event_seq} has an invalid payload.`);
		}
	}
	for (const row of running) assertEmptyPayload(row);
	const ended = terminal[0];
	if (ended) terminalPayload(ended);
	const folded = foldOperationLifecycle(rows);
	if (!ended) {
		return {
			operation_id: operationId,
			operation_kind: parent.operation_kind,
			operation_status: folded.operation_status,
			created_at: folded.created_at,
			started_at: folded.started_at,
			updated_at: folded.updated_at,
		};
	}
	return {
		operation_id: operationId,
		operation_kind: parent.operation_kind,
		operation_status: folded.operation_status,
		outcome: folded.outcome,
		created_at: folded.created_at,
		started_at: folded.started_at,
		updated_at: folded.updated_at,
		terminal_at: folded.terminal_at,
	};
}

function assertSnapshotEventSeq(
	tx: StorageReader,
	eventSeq: number,
): void {
	if (!Number.isSafeInteger(eventSeq) || eventSeq < 0) {
		operationDetailFactError(
			"operation_snapshot_out_of_range",
			"Operation snapshot Event sequence must be a nonnegative safe integer.",
		);
	}
	if (eventSeq > readLatestEventSeqSync(tx)) {
		operationDetailFactError(
			"operation_snapshot_out_of_range",
			"Operation snapshot is newer than the current Session.",
		);
	}
}

function assertEmptyPayload(row: OperationLifecycleEventRow): void {
	const payload = parseJsonValue(row.payload_json);
	if (!isRegisteredEventPayload("operation.running", payload)) {
		operationDetailFactError(
			"operation_lifecycle_invalid",
			`Operation lifecycle Event ${row.event_seq} has an invalid payload.`,
		);
	}
}

function terminalPayload(row: OperationLifecycleEventRow): {
	operation_status: "finished" | "crashed";
	outcome:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted"
		| "unknown";
} {
	const payload = parseJsonValue(row.payload_json);
	if (!isRegisteredEventPayload("operation.terminal", payload)) {
		return operationDetailFactError(
			"operation_lifecycle_invalid",
			`Operation terminal Event ${row.event_seq} has an invalid payload.`,
		);
	}
	return payload as ReturnType<typeof terminalPayload>;
}

type OperationLifecycleEventRow = {
	event_seq: number;
	event_type: "operation.starting" | "operation.running" | "operation.terminal";
	occurred_at: string;
	payload_json: string;
};
