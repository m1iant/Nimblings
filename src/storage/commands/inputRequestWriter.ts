import { insertEventInTx } from "../eventInsert";
import type { SessionDbHandle, StorageTransaction } from "../types";
import {
	nowIso,
} from "../utils";
import {
	type StartToolInput,
	recomposeToolDependencyOwnersInTx,
	startToolInvocationInTx,
} from "../operations/toolInvocationWriter";
import {
	transitionOperationRunningInTx,
} from "../operations/operationWriter";

export function startInputRequest(
	db: SessionDbHandle,
	input: Omit<StartToolInput, "tool_id">,
): { input_request_id: string } {
	return db.transaction((tx) => {
		const tool = startToolInvocationInTx(tx, {
			...input,
			tool_id: "tool:user.input_request",
		});
		transitionOperationRunningInTx(
			tx,
			tool.tool_invocation_id,
			input.created_at,
		);
		return attachInputRequestInTx(tx, {
			input_request_id: tool.tool_invocation_id,
			created_at: input.created_at,
		});
	});
}

/** Adds the InputRequest shared-PK subtype after its Tool admission in one tx. */
export function attachInputRequestInTx(
	tx: StorageTransaction,
	input: { input_request_id: string; created_at?: string },
): { input_request_id: string } {
	const tool = tx.sqlite
		.prepare(`
			SELECT 1 FROM tool_invocations tool
			JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			WHERE tool.tool_invocation_id=? AND tool.tool_id='tool:user.input_request'
			  AND operation.operation_status='running'
		`)
		.get(input.input_request_id);
	if (!tool) {
		throw new Error(
			`input_request_admission_fenced: ${input.input_request_id}`,
		);
	}
	tx.sqlite
		.prepare(
			"INSERT INTO input_requests (input_request_id, status) VALUES (?, 'pending')",
		)
		.run(input.input_request_id);
	insertEventInTx(tx, {
		event_type: "input_request.created",
		subject_kind: "input_request",
		subject_id: input.input_request_id,
		occurred_at: input.created_at,
		payload: {},
	});
	recomposeToolDependencyOwnersInTx(
		tx,
		input.input_request_id,
		input.created_at ?? nowIso(),
	);
	return { input_request_id: input.input_request_id };
}

/** A questionnaire stopped before it was answered closes its question, so its Turn does not keep waiting on it. */
export function cancelPendingInputRequestInTx(
	tx: StorageTransaction,
	input: { input_request_id: string; at?: string },
): void {
	const changed = tx.sqlite
		.prepare("UPDATE input_requests SET status='cancelled' WHERE input_request_id=? AND status='pending'")
		.run(input.input_request_id);
	if (changed.changes !== 1) return;
	const at = input.at ?? nowIso();
	insertEventInTx(tx, {
		event_type: "input_request.cancelled",
		subject_kind: "input_request",
		subject_id: input.input_request_id,
		occurred_at: at,
		payload: {},
	});
	recomposeToolDependencyOwnersInTx(tx, input.input_request_id, at);
}
