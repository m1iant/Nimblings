import { agentSpawnBackgroundSql } from "../../core";
import {
	parseEventDraft,
	type StoredEventDraft,
} from "../eventWriter";
import { TURN_STOPPED_BY_ANCESTOR, type TurnStoppedBy } from "../conversations/turnTerminalDiagnostics";
import { signalAgentSpawnNoticeAfterCommitInTx } from "../agents/agentSpawnNoticeSignal";
import { readExecutionScopeOperationsInTx, type ScopeShellReach } from "../operations/executionOperationScope";
import { updateOperationTerminalInTx } from "../operations/operationWriter";
import { encodeShellDiagnostics } from "../storagePolicy";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";
export type ExecutionClosure = { turn_ids: string[]; node_run_ids: string[] };

/**
 * How far a stop of one Turn reaches. There is no default: every caller names its scope.
 * - "this_turn_only": the Turn, and what it waits for in the foreground (its own calls, a foreground command, the spawn
 *   rounds it waits for, a graph.run call). Background work it started outlives it: a background round (a Nimbling or Teammate
 *   working in the background), a background command. Flows and reminders are never part of a Turn's scope.
 * - "turn_and_everything_started": the Turn and every Turn below it by parent_turn_id, with all their commands. For a
 *   replacement ("Send now"), or stopping one background round with what it started. A Flow's end does not use it: Flows and
 *   reminders are never part of a Turn's scope.
 */
export type TurnStopScope = "this_turn_only" | "turn_and_everything_started";

/** Exact lightweight Stop fence shared by ordinary Stop and atomic replacement. */
export function stopExactTurnInTx(
	tx: StorageTransaction,
	turnId: string,
	outcome: "cancelled" | "interrupted",
	at: string,
	scope: TurnStopScope,
	afterOwnerFence?: () => void,
	/** Who asked for the stop; recorded on the Turn's terminal event. */
	stoppedBy?: TurnStoppedBy,
) {
	const closure = readTurnClosure(tx, turnId, scope);
	const operations = readExecutionScopeOperationsInTx(
		tx,
		closure.turn_ids,
		closure.node_run_ids,
		shellReachOf(scope),
	);
	const changed = tx.sqlite
		.prepare(
			"UPDATE turns SET status=?,terminal_at=? WHERE turn_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')",
		)
		.run(outcome, at, turnId);
	if (changed.changes !== 1) throw new Error("turn_stop_stale");
	afterOwnerFence?.();
	prepareScopeOperationFence(tx, operations, outcome);
	const endedDescendants = terminalizeDescendantTurns(
		tx,
		closure.turn_ids.filter((id) => id !== turnId),
		outcome,
		at,
	);
	terminalizeScopeOperations(tx, operations, outcome, at);
	appendEventInTx(tx, {
		event_type: "turn.terminal",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: at,
		payload: { status: outcome, ...(stoppedBy ? { stopped_by: stoppedBy } : {}) },
	});
	// A stopped background child that no drain was running still owes its caller a notice.
	signalAgentSpawnNoticeAfterCommitInTx(tx, closure.turn_ids);
	// `turn_ids` is the whole closure (Turns that ended long before included); `ended_turn_ids` only the ones this stop ended.
	return { ...closure, operations, ended_turn_ids: [turnId, ...endedDescendants] };
}
function shellReachOf(scope: TurnStopScope): ScopeShellReach {
	return scope === "this_turn_only" ? "foreground_only" : "all";
}

/** Every Turn (and the Turns below them) and every Node of one Flow: what a Flow stop, restart or end reaches. */
export function readFlowRunClosure(
	tx: StorageReader,
	flowRunId: string,
): ExecutionClosure {
	const nodeRows = tx.sqlite
		.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=?")
		.all(flowRunId) as Array<{ node_run_id: string }>;
	const turnRows = tx.sqlite
		.prepare(`
			WITH RECURSIVE turn_scope(turn_id, node_run_id) AS (
			  SELECT turn_id, node_run_id FROM turns
			  WHERE node_run_id IN (SELECT node_run_id FROM node_runs WHERE flow_run_id=?)
			  UNION
			  SELECT child.turn_id, child.node_run_id
			  FROM turn_scope parent JOIN turns child ON child.parent_turn_id=parent.turn_id
			)
			SELECT turn_id, node_run_id FROM turn_scope
		`)
		.all(flowRunId) as Array<{ turn_id: string; node_run_id: string | null }>;
	return {
		turn_ids: unique(turnRows.map((row) => row.turn_id)),
		node_run_ids: unique([
			...nodeRows.map((row) => row.node_run_id),
			...turnRows.flatMap((row) => (row.node_run_id ? [row.node_run_id] : [])),
		]),
	};
}

function readTurnClosure(
	tx: StorageReader,
	turnId: string,
	scope: TurnStopScope,
): ExecutionClosure {
	// A background round is background work of its caller, not something the caller waits for: this scope neither stops it
	// nor looks below it.
	const rows = tx.sqlite
		.prepare(`
			WITH RECURSIVE turn_scope(turn_id, node_run_id) AS (
			  SELECT turn_id, node_run_id FROM turns WHERE turn_id=?
			  UNION
			  SELECT child.turn_id, child.node_run_id
			  FROM turn_scope parent JOIN turns child ON child.parent_turn_id=parent.turn_id
			  WHERE ?='turn_and_everything_started' OR NOT EXISTS (
			    SELECT 1 FROM agent_spawns spawn
			    WHERE spawn.child_turn_id=child.turn_id AND ${agentSpawnBackgroundSql("spawn")})
			)
			SELECT turn_id, node_run_id FROM turn_scope
		`)
		.all(turnId, scope) as Array<{ turn_id: string; node_run_id: string | null }>;
	return {
		turn_ids: rows.map((row) => row.turn_id),
		node_run_ids: unique(
			rows.flatMap((row) => (row.node_run_id ? [row.node_run_id] : [])),
		),
	};
}

export function terminalizeScopeOperations(
	tx: StorageTransaction,
	operations: Array<{
		operation_id: string;
		operation_kind: "model" | "tool" | "typescript" | "shell";
	}>,
	outcome: "cancelled" | "interrupted",
	at: string,
): void {
	const order = { shell: 0, tool: 1, typescript: 2, model: 3 } as const;
	for (const operation of [...operations].sort(
		(a, b) => order[a.operation_kind] - order[b.operation_kind],
	)) {
		const terminalAt = updateOperationTerminalInTx(tx, operation.operation_id, outcome, at, "finished");
		if (terminalAt === undefined) throw new Error(`operation_fence_lost: ${operation.operation_id}`);
		if (operation.operation_kind === "tool") {
			const input = tx.sqlite
				.prepare(
					"UPDATE input_requests SET status='cancelled' WHERE input_request_id=? AND status='pending'",
				)
				.run(operation.operation_id);
			if (input.changes === 1) {
				appendEventInTx(tx, {
					event_type: "input_request.cancelled",
					subject_kind: "input_request",
					subject_id: operation.operation_id,
					occurred_at: terminalAt,
					payload: {},
				});
			}
		}
		appendEventInTx(tx, {
			event_type: "operation.terminal",
			operation_id: operation.operation_id,
			occurred_at: terminalAt,
			payload: { operation_status: "finished", outcome },
		});
	}
}

export function prepareScopeOperationFence(
	tx: StorageTransaction,
	operations: Array<{
		operation_id: string;
		operation_kind: "model" | "tool" | "typescript" | "shell";
	}>,
	outcome: "cancelled" | "interrupted",
): void {
	const diagnostic = { code: `ancestor_${outcome}` } as const;
	const detail = stableJson(diagnostic);
	const shellDetail = encodeShellDiagnostics(diagnostic);
	for (const operation of operations) {
		switch (operation.operation_kind) {
			case "model":
				tx.sqlite
					.prepare("UPDATE model_calls SET error_json=? WHERE model_call_id=?")
					.run(detail, operation.operation_id);
				break;
			case "tool":
				tx.sqlite
					.prepare(
						"UPDATE tool_invocations SET error_json=? WHERE tool_invocation_id=?",
					)
					.run(detail, operation.operation_id);
				break;
			case "typescript":
				tx.sqlite
					.prepare(
						"UPDATE typescript_executions SET diagnostics_json=? WHERE typescript_execution_id=?",
					)
					.run(detail, operation.operation_id);
				break;
			case "shell":
				tx.sqlite
					.prepare(
						"UPDATE shell_processes SET diagnostics_json=? WHERE process_ref=?",
					)
					.run(shellDetail, operation.operation_id);
				break;
		}
	}
}

/**
 * Ends every Turn of `turnIds` that is still open, as stopped together with the scope above it (`stopped_by` kind system, reason
 * ancestor). Returns the ones it ended, in order; a Turn that had already ended is left alone and not returned.
 */
export function terminalizeDescendantTurns(
	tx: StorageTransaction,
	turnIds: string[],
	status: "cancelled" | "interrupted",
	at: string,
): string[] {
	const ended: string[] = [];
	for (const turnId of turnIds) {
		const changed = tx.sqlite
			.prepare(`
				UPDATE turns SET status=?, terminal_at=?
				WHERE turn_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')
			`)
			.run(status, at, turnId);
		if (changed.changes === 1) {
			ended.push(turnId);
			appendEventInTx(tx, {
				event_type: "turn.terminal",
				subject_kind: "turn",
				subject_id: turnId,
				occurred_at: at,
				// These Turns ended because the scope above them was stopped: say so, so their callers are not told (B4).
				payload: { status, stopped_by: TURN_STOPPED_BY_ANCESTOR },
			});
		}
	}
	return ended;
}

function unique(values: string[]) {
	return [...new Set(values)];
}
function appendEventInTx(
	tx: StorageTransaction,
	draft: StoredEventDraft,
) {
	const event = parseEventDraft(draft);
	tx.sqlite
		.prepare(
			"INSERT INTO events(event_type,occurred_at,operation_id,subject_kind,subject_id,caused_by_event_seq,payload_json) VALUES(?,?,?,?,?,?,?)",
		)
		.run(
			event.event_type,
			event.occurred_at,
			event.operation_id,
			event.subject_kind,
			event.subject_id,
			event.caused_by_event_seq,
			stableJson(event.payload),
		);
}
