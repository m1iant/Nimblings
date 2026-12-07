import {
	assertInterruptOperationStartAllowedInTx,
} from "../conversations/turnInterruptState";
import {
	assertSessionOperationStartAllowedInTx,
} from "../sessions/sessionExecutionControl";
import { insertEventInTx } from "../eventInsert";
import type {
	StorageTransaction,
} from "../types";
import {
	nowIso,
} from "../utils";
type OperationOutcome =
	| "success"
	| "failure"
	| "denied"
	| "invalid"
	| "cancelled"
	| "interrupted"
	| "unknown";

export function transitionOperationRunningInTx(
	tx: StorageTransaction,
	operationId: string,
	startedAt = nowIso(),
): void {
	assertSessionOperationStartAllowedInTx(tx, operationId);
	assertInterruptOperationStartAllowedInTx(tx, operationId);
	const operation = tx.sqlite
		.prepare(`
			UPDATE operations SET operation_status='running',
			  started_at=MAX(updated_at,?), updated_at=MAX(updated_at,?)
			WHERE operation_id=? AND operation_status='starting'
			RETURNING started_at
		`)
		.get(startedAt, startedAt, operationId) as { started_at: string } | undefined;
	if (!operation) throw new Error(`operation_start_fenced: ${operationId}`);
	insertEventInTx(tx, {
		event_type: "operation.running",
		operation_id: operationId,
		occurred_at: operation.started_at,
		payload: {},
	});
}

export function insertOperationParent(
	tx: StorageTransaction,
	id: string,
	kind: "model" | "tool" | "typescript" | "shell",
	at: string,
): void {
	assertSessionOperationStartAllowedInTx(tx, id);
	assertInterruptOperationStartAllowedInTx(tx, id);
	tx.sqlite
		.prepare(`
			INSERT INTO operations (
			  operation_id, operation_kind, operation_status, created_at, updated_at
			) VALUES (?, ?, 'starting', ?, ?)
		`)
		.run(id, kind, at, at);
}

export function terminalizeOperation(
	tx: StorageTransaction,
	id: string,
	outcome: OperationOutcome,
	at: string,
	status: "finished" | "crashed" = outcome === "unknown"
		? "crashed"
		: "finished",
): void {
	const terminalAt = updateOperationTerminalInTx(tx, id, outcome, at, status);
	if (terminalAt === undefined) throw new Error(`operation_completion_fenced: ${id}`);
	insertEventInTx(tx, {
		event_type: "operation.terminal",
		operation_id: id,
		occurred_at: terminalAt,
		payload: { operation_status: status, outcome },
	});
}

/** Record terminal time against the durable lower bound before publishing events. */
export function updateOperationTerminalInTx(
	tx: StorageTransaction,
	id: string,
	outcome: OperationOutcome,
	at: string,
	status: "finished" | "crashed",
): string | undefined {
	const operation = tx.sqlite
		.prepare(`
			UPDATE operations SET operation_status=?, outcome=?,
			  updated_at=MAX(updated_at,?), terminal_at=MAX(updated_at,?)
			WHERE operation_id=? AND operation_status NOT IN ('finished','crashed')
			RETURNING terminal_at
		`)
		.get(status, outcome, at, at, id) as { terminal_at: string } | undefined;
	return operation?.terminal_at;
}
