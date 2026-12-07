import {
	startTurnInTx,
} from "../conversations/turnWriter";
import {
	completeModelCallInTx,
} from "../operations/modelCallWriter";
import {
	completeToolInvocationInTx,
} from "../operations/toolInvocationWriter";
import { insertEventInTx } from "../eventInsert";
import {
	completeTypeScriptExecutionInTx,
	settleManagedShellInTx,
} from "../operations/executionArtifactFactOwner";
import {
	assertFlowRunClosureSettledInTx,
	continueFlowRunFromPauseInTx,
	recomposeExecutionDependenciesInTx,
	settleFlowRunPauseInTx,
} from "./executionDependencyFactOwner";
import { readExecutionScopeOperationsInTx, type ExecutionScopeOperation } from "../operations/executionOperationScope";
import { buildFlowRunFailureRecord } from "../flowRuns/flowFailureRecord";
import { startNodeRunInTx } from "../flowRuns/nodeRunWriter";
import { prepareToolResultItemInTx } from "../operations/toolResultItemWriter";
import type { JsonValue } from "../../core";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { nowIso, stableJson } from "../utils";
import type { ToolError } from "../../tools";

export type RuntimeExceptionResult =
	| { kind: "failed" }
	| { kind: "already_terminal"; status: string };

/**
 * The sole current normalized owner for an unexpected runtime exception.
 */
export function failRuntimeException(
	db: SessionDbHandle,
	input: {
		flow_run_id: string;
		node_run_id?: string;
		turn_id?: string;
		error: JsonValue;
		/** The stage that caught the exception, recorded in the Flow's terminal event. */
		where?: string;
		terminal_at?: string;
		/** Immutable facts (for example the failed Guard check) recorded in the same transaction before the terminal rows. */
		before_terminal?: (tx: StorageTransaction, at: string) => void;
	},
): RuntimeExceptionResult {
	return immediate(db, (tx) => {
		const at = input.terminal_at ?? nowIso();
		const flowRun = tx.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(input.flow_run_id) as { status: string } | undefined;
		if (!flowRun) throw new Error(`flow_run_not_found: ${input.flow_run_id}`);
		if (isTerminalFlowRun(flowRun.status)) {
			return { kind: "already_terminal", status: flowRun.status };
		}

		const closure = readExceptionClosure(tx, input.flow_run_id);
		assertExactOwners(closure, input);
		input.before_terminal?.(tx, at);
		settleLiveOperationsInTx(tx, closure, input.error, at);
		normalizeFlowRunPauseOverlayInTx(tx, input.flow_run_id, at);

		for (const turn of closure.turns) {
			if (turn.turn_id === input.turn_id) continue;
			terminalizeTurnIfLiveInTx(tx, turn.turn_id, "interrupted", at);
		}
		for (const nodeRunId of closure.node_run_ids) {
			if (nodeRunId === input.node_run_id) continue;
			terminalizeNodeIfLiveInTx(tx, nodeRunId, "interrupted", undefined, at);
		}

		if (input.turn_id) {
			normalizeExactExecutionBoundaryInTx(
				tx,
				input.turn_id,
				input.node_run_id,
				at,
			);
			terminalizeTurnIfLiveInTx(tx, input.turn_id, "failed", at);
		}
		if (input.node_run_id) {
			normalizeExactNodeInTx(tx, input.node_run_id, at);
			terminalizeNodeIfLiveInTx(
				tx,
				input.node_run_id,
				"failed",
				input.error,
				at,
			);
		}

		assertFlowRunClosureSettledInTx(tx, input.flow_run_id);
		const changed = tx.sqlite
			.prepare(`
				UPDATE flow_runs SET status='failed',
				  terminal_at=?
				WHERE flow_run_id=?
				  AND status IN ('running','waiting_input','waiting_agent','waiting_tool')
			`)
			.run(at, input.flow_run_id);
		requireOne(changed.changes, `flow_exception_fenced: ${input.flow_run_id}`);
		const cause = input.node_run_id
			? (tx.sqlite
					.prepare(`
			SELECT event_seq FROM events WHERE event_type='node_run.terminal'
			 AND subject_kind='node_run' AND subject_id=?
			 ORDER BY event_seq DESC LIMIT 1
		`)
					.get(input.node_run_id) as { event_seq: number } | undefined)
			: undefined;
		insertEventInTx(tx, {
			...(cause ? { caused_by_event_seq: cause.event_seq } : {}),
			event_type: "flow_run.terminal",
			subject_kind: "flow_run",
			subject_id: input.flow_run_id,
			occurred_at: at,
			payload: { status: "failed", failure: flowRunFailureRecord(input.error, input.where) },
		});
		return { kind: "failed" };
	});
}

/** Only the error class/code and message are kept (never the stack or other fields). */
function flowRunFailureRecord(error: JsonValue, where: string | undefined) {
	const detail = error && typeof error === "object" && !Array.isArray(error) ? error : undefined;
	const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);
	return buildFlowRunFailureRecord({
		kind: detail ? (text(detail.code) ?? text(detail.name)) : undefined,
		message: detail ? text(detail.message) : typeof error === "string" ? error : undefined,
		where: where || (detail ? text(detail.graph_node_id) : undefined),
	});
}

/**
 * A node inside a parallel branch failed: only that node, its Turns and their
 * live operations end, the Flow keeps running and the branch's join reads the
 * failure. Everything else in the Flow is left as it is.
 */
export function failBranchNode(
	db: SessionDbHandle,
	input: {
		flow_run_id: string;
		node_run_id: string;
		turn_id?: string;
		error: JsonValue;
		terminal_at?: string;
		before_terminal?: (tx: StorageTransaction, at: string) => void;
	},
): RuntimeExceptionResult | { kind: "failed"; turn_ids: string[] } {
	return immediate(db, (tx) => {
		const at = input.terminal_at ?? nowIso();
		const flowRun = tx.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(input.flow_run_id) as { status: string } | undefined;
		if (!flowRun) throw new Error(`flow_run_not_found: ${input.flow_run_id}`);
		if (isTerminalFlowRun(flowRun.status)) {
			return { kind: "already_terminal", status: flowRun.status };
		}
		const closure = readNodeClosure(tx, input.node_run_id);
		assertExactOwners(closure, input);
		input.before_terminal?.(tx, at);
		settleLiveOperationsInTx(tx, closure, input.error, at);
		for (const turn of closure.turns) {
			if (turn.turn_id === input.turn_id) continue;
			terminalizeTurnIfLiveInTx(tx, turn.turn_id, "interrupted", at);
		}
		if (input.turn_id) {
			normalizeExactExecutionBoundaryInTx(tx, input.turn_id, input.node_run_id, at);
			terminalizeTurnIfLiveInTx(tx, input.turn_id, "failed", at);
		}
		normalizeExactNodeInTx(tx, input.node_run_id, at);
		terminalizeNodeIfLiveInTx(tx, input.node_run_id, "failed", input.error, at);
		// The caller stops these Turns' running model calls, which now can no longer write.
		return { kind: "failed", turn_ids: closure.turns.map((turn) => turn.turn_id) };
	});
}

/** The node's Turns (with the Turns they started) and the node itself. */
function readNodeClosure(
	tx: StorageReader,
	nodeRunId: string,
): ExceptionClosure {
	const turns = tx.sqlite
		.prepare(`
			WITH RECURSIVE scoped(turn_id, node_run_id, depth) AS (
			  SELECT turn_id, node_run_id, 0 FROM turns WHERE node_run_id=?
			  UNION ALL
			  SELECT child.turn_id, child.node_run_id, parent.depth + 1
			  FROM scoped parent JOIN turns child ON child.parent_turn_id=parent.turn_id
			)
			SELECT turn_id, node_run_id, depth FROM scoped
			ORDER BY depth DESC, turn_id
		`)
		.all(nodeRunId) as ExceptionClosure["turns"];
	return { turns, node_run_ids: [nodeRunId] };
}

function normalizeFlowRunPauseOverlayInTx(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
): void {
	let status = (
		tx.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { status: string }
	).status;
	if (status === "pausing") {
		settleFlowRunPauseInTx(tx, flowRunId, at);
		status = "paused";
	}
	if (status === "paused") continueFlowRunFromPauseInTx(tx, flowRunId, at);
}

type ExceptionClosure = {
	turns: Array<{ turn_id: string; node_run_id: string | null; depth: number }>;
	node_run_ids: string[];
};

function readExceptionClosure(
	tx: StorageReader,
	flowRunId: string,
): ExceptionClosure {
	const turns = tx.sqlite
		.prepare(`
			WITH RECURSIVE scoped(turn_id, node_run_id, depth) AS (
			  SELECT turn_id, node_run_id, 0 FROM turns
			  WHERE node_run_id IN (
			    SELECT node_run_id FROM node_runs WHERE flow_run_id=?
			  )
			  UNION ALL
			  SELECT child.turn_id, child.node_run_id, parent.depth + 1
			  FROM scoped parent JOIN turns child ON child.parent_turn_id=parent.turn_id
			)
			SELECT turn_id, node_run_id, depth FROM scoped
			ORDER BY depth DESC, turn_id
		`)
		.all(flowRunId) as ExceptionClosure["turns"];
	const nodes = tx.sqlite
		.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=?")
		.all(flowRunId) as Array<{ node_run_id: string }>;
	return {
		turns,
		node_run_ids: unique([
			...nodes.map((row) => row.node_run_id),
			...turns.flatMap((row) => (row.node_run_id ? [row.node_run_id] : [])),
		]),
	};
}

function assertExactOwners(
	closure: ExceptionClosure,
	input: { node_run_id?: string; turn_id?: string },
): void {
	if (input.node_run_id && !closure.node_run_ids.includes(input.node_run_id)) {
		throw new Error(
			`runtime_exception_node_owner_mismatch: ${input.node_run_id}`,
		);
	}
	if (
		input.turn_id &&
		!closure.turns.some(
			(turn) =>
				turn.turn_id === input.turn_id &&
				(!input.node_run_id || turn.node_run_id === input.node_run_id),
		)
	) {
		throw new Error(`runtime_exception_turn_owner_mismatch: ${input.turn_id}`);
	}
}

function settleLiveOperationsInTx(
	tx: StorageTransaction,
	closure: ExceptionClosure,
	error: JsonValue,
	at: string,
): void {
	// The same selection a Stop uses: every live Operation of the closure's Turns and Nodes, background commands included.
	const live = readExecutionScopeOperationsInTx(
		tx,
		closure.turns.map((turn) => turn.turn_id),
		closure.node_run_ids,
		"all",
	);
	const idsOfKind = (kind: ExecutionScopeOperation["operation_kind"]) =>
		live.filter((operation) => operation.operation_kind === kind).map((operation) => operation.operation_id);

	for (const processRef of idsOfKind("shell")) {
		// The process has not exited, so there is no exit code to record a failed run with: it is interrupted.
		settleManagedShellInTx(tx, {
			process_ref: processRef,
			outcome: "interrupted",
			diagnostics: error,
			terminal_at: at,
		});
	}
	for (const toolInvocationId of idsOfKind("tool")) {
		const modelOrigin = Boolean(
			(
				tx.sqlite
					.prepare("SELECT source_model_call_id FROM tool_invocations WHERE tool_invocation_id=?")
					.get(toolInvocationId) as { source_model_call_id: string | null }
			).source_model_call_id,
		);
		const pendingInput = Boolean(
			tx.sqlite
				.prepare(
					"SELECT 1 FROM input_requests WHERE input_request_id=? AND status='pending'",
				)
				.get(toolInvocationId),
		);
		const toolError = modelOrigin ? runtimeToolError(error) : undefined;
		const preparedResultItem =
			modelOrigin && !pendingInput
				? prepareToolResultItemInTx(tx, {
						tool_invocation_id: toolInvocationId,
						result: {
							ok: false,
							summary: (toolError as ToolError).message,
							modelText: stableJson(toolError as unknown as JsonValue),
							structured: toolError as unknown as JsonValue,
							error: toolError as ToolError,
						},
						created_at: at,
					})
				: undefined;
		completeToolInvocationInTx(tx, {
			tool_invocation_id: toolInvocationId,
			outcome: pendingInput ? "interrupted" : "failure",
			error: (toolError as unknown as JsonValue | undefined) ?? error,
			prepared_result_item: preparedResultItem,
			terminal_at: at,
		});
		if (pendingInput) cancelInputRequestInTx(tx, toolInvocationId, at);
	}
	for (const modelCallId of idsOfKind("model")) {
		completeModelCallInTx(tx, {
			model_call_id: modelCallId,
			outcome: "failure",
			error,
			stop_reason: "runtime_exception",
			terminal_at: at,
		});
	}
	for (const typescriptExecutionId of idsOfKind("typescript")) {
		completeTypeScriptExecutionInTx(tx, {
			typescript_execution_id: typescriptExecutionId,
			outcome: "failure",
			diagnostics: error,
			terminal_at: at,
		});
	}
	for (const turn of closure.turns) {
		recomposeExecutionDependenciesInTx(tx, { turn_id: turn.turn_id }, at);
	}
}

function runtimeToolError(error: JsonValue): ToolError {
	if (error && typeof error === "object" && !Array.isArray(error)) {
		const code = typeof error.code === "string" ? error.code : undefined;
		const message =
			typeof error.message === "string" ? error.message : undefined;
		if (code && message) {
			return {
				code,
				message,
				...(typeof error.retryable === "boolean"
					? { retryable: error.retryable }
					: {}),
				...(error.detail_json !== undefined
					? { detail_json: error.detail_json }
					: {}),
			};
		}
	}
	return {
		code: "runtime_exception",
		message: typeof error === "string" ? error : stableJson(error),
		retryable: false,
		detail_json: error,
	};
}

function cancelInputRequestInTx(
	tx: StorageTransaction,
	toolInvocationId: string,
	at: string,
): void {
	const changed = tx.sqlite
		.prepare(`
			UPDATE input_requests SET status='cancelled'
			WHERE input_request_id=? AND status='pending'
		`)
		.run(toolInvocationId);
	if (changed.changes !== 1) return;
	insertEventInTx(tx, {
		event_type: "input_request.cancelled",
		subject_kind: "input_request",
		subject_id: toolInvocationId,
		occurred_at: at,
		payload: {},
	});
}

function normalizeExactExecutionBoundaryInTx(
	tx: StorageTransaction,
	turnId: string,
	nodeRunId: string | undefined,
	at: string,
): void {
	recomposeExecutionDependenciesInTx(tx, { turn_id: turnId }, at);
	if (nodeRunId) normalizeExactNodeInTx(tx, nodeRunId, at);
	const turn = tx.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(turnId) as { status: string } | undefined;
	if (!turn || isTerminalTurn(turn.status) || turn.status === "running") return;
	if (turn.status !== "queued") {
		throw new Error(
			`runtime_exception_turn_unsettled: ${turnId}/${turn.status}`,
		);
	}
	startTurnInTx(tx, turnId, at);
}

function normalizeExactNodeInTx(
	tx: StorageTransaction,
	nodeRunId: string,
	at: string,
): void {
	recomposeExecutionDependenciesInTx(tx, { node_run_id: nodeRunId }, at);
	const node = tx.sqlite
		.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
		.get(nodeRunId) as { status: string } | undefined;
	if (!node || isTerminalNode(node.status) || node.status === "running") return;
	if (node.status !== "ready") {
		throw new Error(
			`runtime_exception_node_unsettled: ${nodeRunId}/${node.status}`,
		);
	}
	startNodeRunInTx(tx, nodeRunId, at);
}

function terminalizeTurnIfLiveInTx(
	tx: StorageTransaction,
	turnId: string,
	status: "failed" | "interrupted",
	at: string,
): void {
	const changed = tx.sqlite
		.prepare(`
			UPDATE turns SET status=?, terminal_at=?
			WHERE turn_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')
		`)
		.run(status, at, turnId);
	if (changed.changes !== 1) return;
	insertEventInTx(tx, {
		event_type: "turn.terminal",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: at,
		payload: { status },
	});
}

function terminalizeNodeIfLiveInTx(
	tx: StorageTransaction,
	nodeRunId: string,
	status: "failed" | "interrupted",
	error: JsonValue | undefined,
	at: string,
): void {
	const changed = tx.sqlite
		.prepare(`
			UPDATE node_runs SET status=?, error_json=?, terminal_at=?
			WHERE node_run_id=? AND status NOT IN ('succeeded','failed','cancelled','interrupted')
		`)
		.run(status, error === undefined ? null : stableJson(error), at, nodeRunId);
	if (changed.changes !== 1) return;
	insertEventInTx(tx, {
		event_type: "node_run.terminal",
		subject_kind: "node_run",
		subject_id: nodeRunId,
		occurred_at: at,
		payload: { status },
	});
}

function isTerminalFlowRun(status: string): boolean {
	return ["succeeded", "failed", "cancelled", "interrupted"].includes(status);
}

function isTerminalNode(status: string): boolean {
	return ["succeeded", "failed", "cancelled", "interrupted"].includes(status);
}

function isTerminalTurn(status: string): boolean {
	return ["completed", "failed", "cancelled", "interrupted"].includes(status);
}

function unique(values: string[]): string[] {
	return [...new Set(values)];
}

function immediate<T>(
	db: SessionDbHandle,
	fn: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate) {
		throw new Error(
			"Normalized runtime exception settlement requires BEGIN IMMEDIATE authority.",
		);
	}
	return db.transactionImmediate(fn);
}

function requireOne(changes: number, message: string): void {
	if (changes !== 1) throw new Error(message);
}
