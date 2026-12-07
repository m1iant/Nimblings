import {
	readInheritedAttemptCeilingSync,
} from "./flowContinuationSource";
import {
	assertSessionExecutionAllowedInTx,
} from "../sessions/sessionExecutionControl";
import {
	assertBoundFlowRunNodeInTx,
} from "../graphs/boundGraphSnapshotPolicy";
import {
	insertEventInTx,
} from "../eventInsert";
import {
	assertFlowRunClosureSettledInTx,
} from "../sessions/executionDependencyFactOwner";
import type {
	JsonValue,
} from "../../core";
import type {
	SessionDbHandle,
	StorageTransaction,
} from "../types";
import {
	newStorageId,
	nowIso,
	stableJson,
} from "../utils";
import {
	graphFlowFactImmediate,
	requireOne,
	graphExecutionImmediate,
} from "../writeChecks";
import {
	startTurnInTx,
	terminalizeAINodeGuardTurnInTx,
} from "../conversations/turnWriter";

export type CreateNodeRunInput = {
	node_run_id?: string;
	flow_run_id: string;
	graph_node_id: string;
	attempt?: number;
	status?: "pending" | "ready";
	created_at?: string;
};

export function createNodeRun(
	db: SessionDbHandle,
	input: CreateNodeRunInput,
): { node_run_id: string; ready_event_seq?: number } {
	return graphFlowFactImmediate(db, (tx) => createNodeRunInTx(tx, input));
}

export function createNodeRunInTx(
	tx: StorageTransaction,
	input: CreateNodeRunInput,
): { node_run_id: string; ready_event_seq?: number } {
	assertBoundFlowRunNodeInTx(tx, input.flow_run_id, input.graph_node_id);
	const nodeRunId = input.node_run_id ?? newStorageId("node");
	const createdAt = input.created_at ?? nowIso();
	const status = input.status ?? "pending";
	const attempt =
		input.attempt ??
		Math.max(
			(
				tx.sqlite
					.prepare(`
						SELECT COALESCE(MAX(attempt), 0) + 1 AS attempt
						FROM node_runs WHERE flow_run_id = ? AND graph_node_id = ?
					`)
					.get(input.flow_run_id, input.graph_node_id) as { attempt: number }
			).attempt,
			readInheritedAttemptCeilingSync(tx, input.flow_run_id, input.graph_node_id) + 1,
		);
	const ready =
		status === "ready"
			? insertEventInTx(tx, {
					event_type: "node_run.ready",
					subject_kind: "node_run",
					subject_id: nodeRunId,
					occurred_at: createdAt,
					payload: {},
				}).event_seq
			: undefined;
	tx.sqlite
		.prepare(`
			INSERT INTO node_runs (
			  node_run_id, flow_run_id, graph_node_id, attempt, status,
			  ready_event_seq, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?)
		`)
		.run(
			nodeRunId,
			input.flow_run_id,
			input.graph_node_id,
			attempt,
			status,
			ready ?? null,
			createdAt,
		);
	return { node_run_id: nodeRunId, ready_event_seq: ready };
}

export function startNodeRun(
	db: SessionDbHandle,
	nodeRunId: string,
	startedAt = nowIso(),
): void {
	db.transaction((tx) => startNodeRunInTx(tx, nodeRunId, startedAt));
}

export function startNodeRunInTx(
	tx: StorageTransaction,
	nodeRunId: string,
	startedAt = nowIso(),
): void {
	assertSessionExecutionAllowedInTx(tx);
	const changed = tx.sqlite
		.prepare(`
			UPDATE node_runs SET status = 'running',
			  started_at = COALESCE(started_at, ?)
			WHERE node_run_id = ? AND status = 'ready'
			  AND EXISTS (
			    SELECT 1 FROM flow_runs f
			    WHERE f.flow_run_id = node_runs.flow_run_id
			      AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  )
		`)
		.run(startedAt, nodeRunId);
	requireOne(changed.changes, `node_dispatch_fenced: ${nodeRunId}`);
	insertEventInTx(tx, {
		event_type: "node_run.running",
		subject_kind: "node_run",
		subject_id: nodeRunId,
		occurred_at: startedAt,
		payload: {},
	});
}

/** Creates only the ready NodeRun admitted at a Flow execution boundary. */
export function createReadyNodeRunForFlowRunExecution(
	tx: StorageTransaction,
	input: Omit<CreateNodeRunInput, "status">,
): { node_run_id: string; ready_event_seq?: number } {
	return createNodeRunInTx(tx, { ...input, status: "ready" });
}

/** Starts only a previously ready NodeRun at a Flow execution boundary. */
export function startReadyNodeRunForFlowRunExecution(
	tx: StorageTransaction,
	nodeRunId: string,
	startedAt = nowIso(),
): void {
	startNodeRunInTx(tx, nodeRunId, startedAt);
}

export function completeNodeWithoutResult(
	db: SessionDbHandle,
	nodeRunId: string,
	terminalAt = nowIso(),
): void {
	graphExecutionImmediate(db, (tx) => {
		completeNodeWithoutResultInTx(tx, nodeRunId, terminalAt);
	});
}

export function completeNodeWithoutResultInTx(
	tx: StorageTransaction,
	nodeRunId: string,
	terminalAt = nowIso(),
): void {
	terminalizeNodeInTx(tx, nodeRunId, "succeeded", undefined, terminalAt);
}

export function failNode(
	db: SessionDbHandle,
	input: { node_run_id: string; error: JsonValue; terminal_at?: string },
): void {
	graphExecutionImmediate(db, (tx) => {
		terminalizeNodeInTx(
			tx,
			input.node_run_id,
			"failed",
			input.error,
			input.terminal_at ?? nowIso(),
		);
	});
}

/**
 * Settles a denied Guard/Policy admission in the same transaction that creates
 * the ready attempt. The schema-visible running transition is recorded, but no
 * external Node execution begins before the terminal facts commit.
 */
export function rejectReadyNodeAdmissionInTx(
	tx: StorageTransaction,
	input: {
		node_run_id: string;
		error: JsonValue;
		terminal_at?: string;
		record_admission_facts?: () => void;
		continue_with_repair?: () => void;
		/** A node inside a parallel branch: its failure ends only the branch, so the Flow keeps running. */
		keep_flow_running?: boolean;
	},
): void {
	const at = input.terminal_at ?? nowIso();
	const owner = tx.sqlite
		.prepare(`
				SELECT node.flow_run_id, flow.status AS flow_status
				FROM node_runs node JOIN flow_runs flow
				  ON flow.flow_run_id=node.flow_run_id
				WHERE node.node_run_id=? AND node.status='ready'
				  AND flow.status='running'
			`)
		.get(input.node_run_id) as
		| { flow_run_id: string; flow_status: "running" }
		| undefined;
	if (!owner) {
		throw new Error(`node_admission_terminal_fenced: ${input.node_run_id}`);
	}
	startNodeRunInTx(tx, input.node_run_id, at);
	input.record_admission_facts?.();
	// Guard repair creates its Turn before admission; settle that owner with
	// the rejected Node so the ordinary Flow closure remains atomic.
	const repairTurns = tx.sqlite
		.prepare(`
				SELECT turn_id FROM turns WHERE node_run_id=? AND status='queued'
			`)
		.all(input.node_run_id) as { turn_id: string }[];
	for (const turn of repairTurns) {
		startTurnInTx(tx, turn.turn_id, at);
		terminalizeAINodeGuardTurnInTx(tx, {
			turn_id: turn.turn_id,
			terminal_at: at,
		});
	}
	const nodeChanged = tx.sqlite
		.prepare(`
				UPDATE node_runs SET status='failed', error_json=?, terminal_at=?
				WHERE node_run_id=? AND status='running'
			`)
		.run(stableJson(input.error), at, input.node_run_id);
	requireOne(
		nodeChanged.changes,
		`node_admission_terminal_fenced: ${input.node_run_id}`,
	);
	const failedNodeEvent = insertEventInTx(tx, {
		event_type: "node_run.terminal",
		subject_kind: "node_run",
		subject_id: input.node_run_id,
		occurred_at: at,
		payload: { status: "failed" },
	});
	if (input.continue_with_repair) {
		input.continue_with_repair();
		return;
	}
	if (input.keep_flow_running) return;
	assertFlowRunClosureSettledInTx(tx, owner.flow_run_id);
	const flowRunChanged = tx.sqlite
		.prepare(`
				UPDATE flow_runs SET status='failed', terminal_at=?
				WHERE flow_run_id=? AND status=?
			`)
		.run(at, owner.flow_run_id, owner.flow_status);
	requireOne(
		flowRunChanged.changes,
		`flow_admission_terminal_fenced: ${owner.flow_run_id}`,
	);
	insertEventInTx(tx, {
		event_type: "flow_run.terminal",
		caused_by_event_seq: failedNodeEvent.event_seq,
		subject_kind: "flow_run",
		subject_id: owner.flow_run_id,
		occurred_at: at,
		payload: { status: "failed" },
	});
}

export function terminalizeNodeInTx(
	tx: StorageTransaction,
	nodeRunId: string,
	status: "succeeded" | "failed",
	error: JsonValue | undefined,
	at: string,
): void {
	const changed = tx.sqlite
		.prepare(`
			UPDATE node_runs SET status=?, error_json=?, terminal_at=?
			WHERE node_run_id=? AND status='running'
			  AND EXISTS (
			    SELECT 1 FROM flow_runs flow
			    WHERE flow.flow_run_id=node_runs.flow_run_id
			      AND flow.status='running'
			  )
		`)
		.run(status, error === undefined ? null : stableJson(error), at, nodeRunId);
	requireOne(changed.changes, `node_terminal_fenced: ${nodeRunId}`);
	insertEventInTx(tx, {
		event_type: "node_run.terminal",
		subject_kind: "node_run",
		subject_id: nodeRunId,
		occurred_at: at,
		payload: { status },
	});
}
