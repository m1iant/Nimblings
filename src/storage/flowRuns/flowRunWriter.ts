import {
	assertSessionExecutionAllowedInTx,
} from "../sessions/sessionExecutionControl";
import {
	insertEventInTx,
} from "../eventInsert";
import {
	assertFlowRunClosureSettledInTx,
	reconcileFlowRunWaitingInTx,
	settleFlowRunPauseInTx,
	settleFlowRunPauseWithParkedReadyNodeInTx,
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
	buildFlowRunFailureRecord,
} from "./flowFailureRecord";
import {
	validateFlowRunInitialVariables,
} from "./flowVariablePolicy";
import {
	assertSuccessClosureInTx,
	parseStoredGraph,
} from "./flowSuccessPolicy";

export type CreateFlowRunInput = {
	flow_run_id?: string;
	graph_snapshot_id: string;
	/** The ended Run's attempt this Run continues from. */
	continued_from_node_run_id?: string;
	created_at?: string;
};

export function createFlowRun(
	db: SessionDbHandle,
	input: CreateFlowRunInput,
): { flow_run_id: string } {
	return graphFlowFactImmediate(db, (tx) => createFlowRunInTx(tx, input));
}

export function createFlowRunInTx(
	tx: StorageTransaction,
	input: CreateFlowRunInput,
): { flow_run_id: string } {
	const flowRunId = input.flow_run_id ?? newStorageId("flow");
	const createdAt = input.created_at ?? nowIso();
	tx.sqlite
		.prepare(`
			INSERT INTO flow_runs (
			  flow_run_id, graph_snapshot_id, status, created_at, started_at,
			  continued_from_node_run_id
			) VALUES (?, ?, 'queued', ?, NULL, ?)
		`)
		.run(flowRunId, input.graph_snapshot_id, createdAt, input.continued_from_node_run_id ?? null);
	insertEventInTx(tx, {
		event_type: "flow_run.created",
		subject_kind: "flow_run",
		subject_id: flowRunId,
		occurred_at: createdAt,
		payload: { graph_snapshot_id: input.graph_snapshot_id },
	});
	return { flow_run_id: flowRunId };
}

export function markFlowRunRunning(
	db: SessionDbHandle,
	flowRunId: string,
	startedAt = nowIso(),
): void {
	db.transaction((tx) => {
		assertSessionExecutionAllowedInTx(tx);
		const changed = tx.sqlite
			.prepare(`
				UPDATE flow_runs SET status='running', started_at=?
				WHERE flow_run_id=? AND status='queued'
			`)
			.run(startedAt, flowRunId);
		requireOne(changed.changes, `flow_dispatch_fenced: ${flowRunId}`);
		insertEventInTx(tx, {
			event_type: "flow_run.running",
			subject_kind: "flow_run",
			subject_id: flowRunId,
			occurred_at: startedAt,
			payload: {},
		});
	});
}

export function settleFlowRunPaused(
	db: SessionDbHandle,
	flowRunId: string,
	at = nowIso(),
): void {
	db.transaction((tx) => settleFlowRunPauseInTx(tx, flowRunId, at));
}

export function settleFlowRunPausedWithParkedReadyNode(
	db: SessionDbHandle,
	flowRunId: string,
	nodeRunId: string,
	at = nowIso(),
): void {
	db.transaction((tx) =>
		settleFlowRunPauseWithParkedReadyNodeInTx(tx, flowRunId, nodeRunId, at),
	);
}

export function reconcileFlowRunWaiting(
	db: SessionDbHandle,
	flowRunId: string,
	hasStartableNode: boolean,
	at = nowIso(),
): void {
	db.transaction((tx) =>
		reconcileFlowRunWaitingInTx(tx, flowRunId, hasStartableNode, at),
	);
}

/**
 * Starts the current-process Graph execution and materializes only the current
 * value of each variable declared by its immutable bound Snapshot.
 */
export function startFlowRun(
	db: SessionDbHandle,
	flowRunId: string,
	startedAt = nowIso(),
	/** A continued Run's start values, restored from its parent before this transaction. */
	continuation?: {
		variables: Record<string, JsonValue>;
		restored_from: ContinuationVariableSource;
		inherited_extra_node_run_ids?: readonly string[];
	},
): void {
	graphExecutionImmediate(db, (tx) => {
		assertSessionExecutionAllowedInTx(tx);
		const row = tx.sqlite
			.prepare(`
				SELECT snapshot.graph_json
				FROM flow_runs flow JOIN graph_snapshots snapshot
				  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
				WHERE flow.flow_run_id=? AND flow.status='queued'
			`)
			.get(flowRunId) as
			| { graph_json: string }
			| undefined;
		if (!row) throw new Error(`flow_dispatch_fenced: ${flowRunId}`);
		const graph = parseStoredGraph(row);
		// Run-level overrides travel on the durable Command that created this
		// FlowRun (graph.run or flow.restart); they were validated when applied.
		const creating = tx.sqlite
			.prepare("SELECT initial_variables_json FROM commands WHERE applied_flow_run_id=?")
			.get(flowRunId) as { initial_variables_json: string | null } | undefined;
		const requested =
			creating?.initial_variables_json == null
				? undefined
				: (JSON.parse(creating.initial_variables_json) as Record<string, JsonValue>);
		const continued = tx.sqlite
			.prepare("SELECT continued_from_node_run_id FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { continued_from_node_run_id: string | null };
		if (continued.continued_from_node_run_id && !continuation)
			throw new Error(`flow_continuation_variables_missing: ${flowRunId}`);
		const overrides = continuation?.variables ?? requested;
		validateFlowRunInitialVariables(graph, overrides, {
			allowScopedVariables: Boolean(continuation),
		});
		// The values this Run starts with are kept, so a later continuation can restore them.
		const startValues: Record<string, JsonValue> = {};
		for (const variable of graph.contract.variables) {
			const value =
				overrides && Object.hasOwn(overrides, variable.name)
					? overrides[variable.name]
					: variable.initial;
			if (value !== undefined) startValues[variable.name] = value;
			tx.sqlite
				.prepare(`
					INSERT INTO flow_variables (
					  flow_run_id, variable_name, is_set, value_json
					) VALUES (?, ?, ?, ?)
				`)
				.run(
					flowRunId,
					variable.name,
					value === undefined ? 0 : 1,
					value === undefined ? null : stableJson(value),
				);
		}
		const changed = tx.sqlite
			.prepare(`
				UPDATE flow_runs SET status='running', started_at=?, start_variables_json=?
				WHERE flow_run_id=? AND status='queued'
			`)
			.run(startedAt, stableJson(startValues), flowRunId);
		requireOne(changed.changes, `flow_dispatch_fenced: ${flowRunId}`);
		insertEventInTx(tx, {
			event_type: "flow_run.running",
			subject_kind: "flow_run",
			subject_id: flowRunId,
			occurred_at: startedAt,
			payload: continuation
				? {
						variables_restored_from: continuation.restored_from,
						...(continuation.inherited_extra_node_run_ids?.length
							? { inherited_extra_node_run_ids: [...continuation.inherited_extra_node_run_ids] }
							: {}),
					}
				: {},
		});
	});
}

/**
 * Where a continued Run's start variables came from: the parent's recorded
 * start values and writes, its final values (nothing wrote after the point),
 * or rerunning its TypeScript where a Run predates recorded writes.
 */
export type ContinuationVariableSource = "records" | "final_values" | "recomputation";

/** Owns the pre-dispatch failure of an unsupported bound GraphSnapshot. */
export function rejectQueuedFlowRun(
	db: SessionDbHandle,
	flowRunId: string,
	at = nowIso(),
	reason?: { code: string; message: string },
): void {
	graphExecutionImmediate(db, (tx) => {
		assertSessionExecutionAllowedInTx(tx);
		const started = tx.sqlite
			.prepare(`
				UPDATE flow_runs SET status='running', started_at=?
				WHERE flow_run_id=? AND status='queued'
				  AND NOT EXISTS (
				    SELECT 1 FROM node_runs WHERE flow_run_id=flow_runs.flow_run_id
				  )
			`)
			.run(at, flowRunId);
		requireOne(started.changes, `flow_preflight_fenced: ${flowRunId}`);
		insertEventInTx(tx, {
			event_type: "flow_run.running",
			subject_kind: "flow_run",
			subject_id: flowRunId,
			occurred_at: at,
			payload: {},
		});
		const failed = tx.sqlite
			.prepare(`
				UPDATE flow_runs SET status='failed', terminal_at=?
				WHERE flow_run_id=? AND status='running'
			`)
			.run(at, flowRunId);
		requireOne(failed.changes, `flow_preflight_fenced: ${flowRunId}`);
		insertEventInTx(tx, {
			event_type: "flow_run.terminal",
			subject_kind: "flow_run",
			subject_id: flowRunId,
			occurred_at: at,
			payload: { status: "failed", ...(reason ? { reason } : {}) },
		});
	});
}

export function terminalizeFlowRun(
	db: SessionDbHandle,
	input: {
		flow_run_id: string;
		status: "succeeded" | "failed";
		failed_node_run_id?: string;
		/** Why the scheduler failed the Flow, when no failed node says it (recorded as the event's `failure`). */
		failure?: { kind: string; message: string; where: string };
		terminal_at?: string;
	},
): void {
	graphExecutionImmediate(db, (tx) => {
		assertFlowRunClosureSettledInTx(tx, input.flow_run_id);
		if (input.status === "succeeded") {
			assertSuccessClosureInTx(tx, input.flow_run_id);
		}
		const cause = input.failed_node_run_id
			? (tx.sqlite
					.prepare(`
			SELECT event.event_seq FROM events event JOIN node_runs node
			 ON node.node_run_id=event.subject_id
			 WHERE event.event_type='node_run.terminal' AND event.subject_kind='node_run'
			 AND node.node_run_id=? AND node.flow_run_id=?
			 AND node.status IN ('failed','cancelled','interrupted')
			 ORDER BY event.event_seq DESC LIMIT 1
		`)
					.get(input.failed_node_run_id, input.flow_run_id) as
					| { event_seq: number }
					| undefined)
			: undefined;
		if (input.failed_node_run_id && (!cause || input.status !== "failed")) {
			throw new Error(
				`Flow failure node does not belong to its terminal boundary: ${input.failed_node_run_id}`,
			);
		}
		const at = input.terminal_at ?? nowIso();
		const changed = tx.sqlite
			.prepare(`
				UPDATE flow_runs SET status=?, terminal_at=?
				WHERE flow_run_id=? AND status='running'
			`)
			.run(input.status, at, input.flow_run_id);
		requireOne(changed.changes, `flow_terminal_fenced: ${input.flow_run_id}`);
		insertEventInTx(tx, {
			event_type: "flow_run.terminal",
			...(cause ? { caused_by_event_seq: cause.event_seq } : {}),
			subject_kind: "flow_run",
			subject_id: input.flow_run_id,
			occurred_at: at,
			payload: { status: input.status, ...(input.status === "failed" && input.failure ? { failure: buildFlowRunFailureRecord(input.failure) } : {}) },
		});
	});
}
