import type { FlowRunPauseReason } from "../flowRuns/flowPauseFacts";
import { hostRecoveryClosureSettledSql } from "./hostRecoveryClosure";
import { readRuntimeTurnCutSync } from "./sessionRuntimeLifecycle";
import { readNodeConversationInterruptSync, readOpenNodeConversationInterruptsSync } from "../flowRuns/nodeConversationInterrupt";
import { startNodeRunInTx } from "../flowRuns/nodeRunWriter";
import { agentSpawnBackgroundSql, agentSpawnForegroundSql, shellBackgroundCallSql } from "../../core";
import { insertEventInTx } from "../eventInsert";
import { readFlowRunBlockedRoomsSync } from "../conversations/conversationRoom";
import { namedAgentTurnSql } from "../conversations/namedAgentTurn";
import type { StorageTransaction, StorageReader } from "../types";

type DependencyStatus = "waiting_input" | "waiting_agent" | "waiting_tool";

type DependencyScope =
	| { kind: "turn"; id: string }
	| { kind: "node"; id: string }
	| { kind: "flow"; id: string };

export type ExecutionDependencyAnchor =
	| { turn_id: string; node_run_id?: never; flow_run_id?: never }
	| { turn_id?: never; node_run_id: string; flow_run_id?: never }
	| { turn_id?: never; node_run_id?: never; flow_run_id: string };

export type ExecutionDependencyRecomposeOptions = {
	/**
	 * The exact Event that released a durable dependency. When the Flow really
	 * leaves a waiting state, the aggregate owner records that transition once.
	 */
	continued_by_event_seq?: number;
};

/**
 * Internal owner composition. Callers invoke this only after creating or
 * settling a durable dependency in the same transaction. The order is part of
 * the protocol: Turn first, then its Node, then the Flow aggregate.
 */
export function recomposeExecutionDependenciesInTx(
	tx: StorageTransaction,
	anchor: ExecutionDependencyAnchor,
	at: string,
	options: ExecutionDependencyRecomposeOptions = {},
): void {
	const ownership = resolveDependencyOwnership(tx, anchor);
	if (ownership.turn_id) recomputeTurnDependencyInTx(tx, ownership.turn_id, at);
	if (ownership.node_run_id) {
		recomputeNodeDependencyInTx(tx, ownership.node_run_id, at);
	}
	if (ownership.flow_run_id) {
		recomputeFlowRunDependencyInTx(tx, ownership.flow_run_id, at, options);
	}
}

/**
 * A Turn ends only when everything it owns has ended, except the children of its background spawns: those
 * run on their own, and their results reach the caller later as notices (agent_spawn_deliveries).
 */
export function assertTurnClosureSettledInTx(
	tx: StorageReader,
	turnId: string,
): void {
	const unsettled = tx.sqlite
		.prepare(`
			WITH RECURSIVE scoped_turns(turn_id, node_run_id) AS (
			  SELECT turn_id, node_run_id FROM turns WHERE turn_id=?
			  UNION ALL
			  SELECT child.turn_id, child.node_run_id FROM turns child
			  JOIN scoped_turns parent ON child.parent_turn_id=parent.turn_id
			  WHERE NOT EXISTS (SELECT 1 FROM agent_spawns background
			    WHERE background.child_turn_id=child.turn_id AND ${agentSpawnBackgroundSql("background")})
			), scoped_nodes(node_run_id) AS (
			  SELECT DISTINCT node_run_id FROM scoped_turns WHERE node_run_id IS NOT NULL
			), owned_tools(tool_invocation_id) AS (
			  SELECT tool.tool_invocation_id FROM tool_invocations tool
			  LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			  WHERE call.turn_id IN (SELECT turn_id FROM scoped_turns)
			    OR tool.direct_turn_id IN (SELECT turn_id FROM scoped_turns)
			)
			SELECT 1 WHERE
			  EXISTS (
			    SELECT 1 FROM turns turn_row
			    WHERE turn_row.turn_id IN (SELECT turn_id FROM scoped_turns)
			      AND turn_row.turn_id<>?
			      AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
			  ) OR EXISTS (
			    SELECT 1 FROM model_calls call JOIN operations operation
			      ON operation.operation_id=call.model_call_id
			    WHERE call.turn_id IN (SELECT turn_id FROM scoped_turns)
			      AND (operation.operation_status NOT IN ('finished','crashed')
			        OR operation.outcome='unknown')
			  ) OR EXISTS (
			    SELECT 1 FROM operations operation
			    WHERE operation.operation_id IN (SELECT tool_invocation_id FROM owned_tools)
			      AND (operation.operation_status NOT IN ('finished','crashed')
			        OR operation.outcome='unknown')
			  ) OR EXISTS (
			    SELECT 1 FROM typescript_executions execution JOIN operations operation
			      ON operation.operation_id=execution.typescript_execution_id
			    WHERE execution.node_run_id IN (SELECT node_run_id FROM scoped_nodes)
			      AND (operation.operation_status NOT IN ('finished','crashed')
			        OR operation.outcome='unknown')
			  ) OR EXISTS (
			    SELECT 1 FROM agent_spawns spawn
			    JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			    JOIN turns child ON child.turn_id=spawn.child_turn_id
			    WHERE spawn.agent_spawn_id IN (SELECT tool_invocation_id FROM owned_tools)
			      AND (tool.result_item_id IS NULL OR (${agentSpawnForegroundSql("spawn")}
			        AND child.status NOT IN ('completed','failed','cancelled','interrupted')))
			  )
		`)
		.get(turnId, turnId);
	if (unsettled) throw new Error(`turn_closure_unsettled: ${turnId}`);
}

/**
 * Normalized Resume qualification of a named Agent's interrupted Turn (Captain's, or a Teammate's direct chat Turn). Without a recorded host cut, process-loss recovery may reissue only
 * one latest Model boundary whose response is durably unknown. Every other
 * operation in the Turn closure must already have a known terminal outcome,
 * and an older unresolved interruption cannot be resumed ahead of a
 * later one.
 */
export function namedAgentTurnHasExactRetryBoundaryInTx(
	tx: StorageReader,
	turnId: string,
): boolean {
	if (readRuntimeTurnCutSync(tx, turnId) && tx.sqlite.prepare(`SELECT 1 FROM turns t JOIN actors a ON a.actor_id=t.actor_id WHERE t.turn_id=? AND ${namedAgentTurnSql("t", "a")}`).get(turnId)) {
		return Boolean(tx.sqlite.prepare(`SELECT 1 FROM turns source WHERE source.turn_id=?
		  AND ${hostRecoveryClosureSettledSql("source.turn_id")}`).get(turnId));
	}
	return Boolean(
		tx.sqlite
			.prepare(`
				WITH RECURSIVE scoped_turns(turn_id, node_run_id) AS (
				  SELECT turn_id, node_run_id FROM turns WHERE turn_id=?
				  UNION ALL
				  SELECT child.turn_id, child.node_run_id FROM turns child
				  JOIN scoped_turns parent ON child.parent_turn_id=parent.turn_id
				  WHERE NOT EXISTS (SELECT 1 FROM agent_spawns background
				    WHERE background.child_turn_id=child.turn_id AND ${agentSpawnBackgroundSql("background")})
				), scoped_nodes(node_run_id) AS (
				  SELECT DISTINCT node_run_id FROM scoped_turns WHERE node_run_id IS NOT NULL
				), owned_tools(tool_invocation_id) AS (
				  SELECT tool.tool_invocation_id FROM tool_invocations tool
				  LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				  WHERE call.turn_id IN (SELECT turn_id FROM scoped_turns)
				    OR tool.direct_turn_id IN (SELECT turn_id FROM scoped_turns)
				), unknown_captain_model(model_call_id, call_ordinal) AS (
				  SELECT call.model_call_id, call.call_ordinal
				  FROM model_calls call
				  JOIN operations operation ON operation.operation_id=call.model_call_id
				  WHERE call.turn_id=? AND operation.operation_status='crashed'
				    AND operation.outcome='unknown'
				)
				SELECT 1 WHERE
				  EXISTS (
				    SELECT 1 FROM turns source
				    JOIN conversations conversation
				      ON conversation.conversation_id=source.conversation_id
				    JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
				    WHERE source.turn_id=? AND ${namedAgentTurnSql("source", "actor")}
				  )
				  AND (SELECT COUNT(*) FROM unknown_captain_model)=1
				  AND NOT EXISTS (
				    SELECT 1 FROM unknown_captain_model boundary
				    JOIN model_calls later ON later.turn_id=?
				      AND later.call_ordinal>boundary.call_ordinal
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM turns source
				    JOIN turns later ON later.conversation_id=source.conversation_id
				    WHERE source.turn_id=? AND later.turn_ordinal>source.turn_ordinal
				      AND later.status='interrupted'
				      AND EXISTS (
				        SELECT 1 FROM events retryable
				        WHERE retryable.event_type='turn.interrupted_retryable'
				          AND retryable.subject_kind='turn'
				          AND retryable.subject_id=later.turn_id
				          AND NOT EXISTS (
				            SELECT 1 FROM events retried
				            WHERE retried.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')
				              AND retried.caused_by_event_seq=retryable.event_seq
				          )
				      )
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM turns turn_row
				    WHERE turn_row.turn_id IN (SELECT turn_id FROM scoped_turns)
				      AND turn_row.turn_id<>?
				      AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM model_calls call
				    JOIN operations operation ON operation.operation_id=call.model_call_id
				    WHERE call.turn_id IN (SELECT turn_id FROM scoped_turns)
				      AND (
				        operation.operation_status NOT IN ('finished','crashed')
				        OR (
				          operation.outcome='unknown'
				          AND NOT (
				            call.turn_id=? AND operation.operation_status='crashed'
				            AND call.model_call_id IN (
				              SELECT model_call_id FROM unknown_captain_model
				            )
				          )
				        )
				      )
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM operations operation
				    WHERE operation.operation_id IN (SELECT tool_invocation_id FROM owned_tools)
				      AND (operation.operation_status NOT IN ('finished','crashed')
				        OR operation.outcome='unknown')
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM shell_processes shell
				    JOIN operations operation ON operation.operation_id=shell.process_ref
				    JOIN tool_invocations origin_tool
				      ON origin_tool.tool_invocation_id=shell.origin_tool_invocation_id
				    LEFT JOIN conversation_items origin_call
				      ON origin_call.item_id=origin_tool.source_tool_call_item_id
				    WHERE shell.origin_tool_invocation_id IN (
				      SELECT tool_invocation_id FROM owned_tools
				    ) AND NOT COALESCE(${shellBackgroundCallSql("origin_call", "origin_tool")}, 0)
				    AND (operation.operation_status NOT IN ('finished','crashed')
				      OR operation.outcome='unknown')
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM input_requests request
				    WHERE request.input_request_id IN (SELECT tool_invocation_id FROM owned_tools)
				      AND request.status='pending'
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM typescript_executions execution
				    JOIN operations operation
				      ON operation.operation_id=execution.typescript_execution_id
				    WHERE execution.node_run_id IN (SELECT node_run_id FROM scoped_nodes)
				      AND (operation.operation_status NOT IN ('finished','crashed')
				        OR operation.outcome='unknown')
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM agent_spawns spawn
				    JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
				    JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
				    JOIN turns child ON child.turn_id=spawn.child_turn_id
				    WHERE spawn.agent_spawn_id IN (SELECT tool_invocation_id FROM owned_tools)
				      AND ((${agentSpawnForegroundSql("spawn")}
				          AND child.status NOT IN ('completed','failed','cancelled','interrupted'))
				        OR operation.operation_status NOT IN ('finished','crashed')
				        OR operation.outcome='unknown' OR tool.result_item_id IS NULL)
				  )
			`)
			.get(turnId, turnId, turnId, turnId, turnId, turnId, turnId),
	);
}

export function assertNamedAgentTurnExactRetryBoundaryInTx(
	tx: StorageReader,
	turnId: string,
): void {
	if (!namedAgentTurnHasExactRetryBoundaryInTx(tx, turnId)) {
		throw new Error(`captain_retry_boundary_invalid: ${turnId}`);
	}
}

export function assertFlowRunClosureSettledInTx(
	tx: StorageReader,
	flowRunId: string,
): void {
	const unsettled = tx.sqlite
		.prepare(`
			WITH RECURSIVE flow_nodes(node_run_id) AS (
			  SELECT node_run_id FROM node_runs WHERE flow_run_id=?
			), retried_nodes(node_run_id) AS (
          SELECT old.node_run_id FROM events link JOIN node_runs old ON old.node_run_id=json_extract(link.payload_json,'$.previous_node_run_id')
          WHERE old.node_run_id IN (SELECT node_run_id FROM flow_nodes) AND link.event_type='node_run.attempt_linked'
          AND json_extract(link.payload_json,'$.kind')='host_reopen'
        ), historical_turns(turn_id) AS (
          SELECT turn_id FROM turns WHERE node_run_id IN (SELECT node_run_id FROM retried_nodes)
          UNION SELECT child.turn_id FROM turns child JOIN historical_turns parent ON parent.turn_id=child.parent_turn_id
          WHERE NOT EXISTS(SELECT 1 FROM agent_spawns background WHERE background.child_turn_id=child.turn_id AND ${agentSpawnBackgroundSql("background")})
        ), acknowledged_operations(operation_id) AS (
          SELECT value FROM json_each(?)
          UNION SELECT model_call_id FROM model_calls WHERE turn_id IN (SELECT turn_id FROM historical_turns)
          UNION SELECT tool.tool_invocation_id FROM tool_invocations tool LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
            WHERE call.turn_id IN (SELECT turn_id FROM historical_turns) OR tool.direct_turn_id IN (SELECT turn_id FROM historical_turns)
            OR tool.direct_node_run_id IN (SELECT node_run_id FROM retried_nodes)
          UNION SELECT typescript_execution_id FROM typescript_executions WHERE node_run_id IN (SELECT node_run_id FROM retried_nodes)
        ), flow_turns(turn_id) AS (
			  SELECT turn_id FROM turns WHERE node_run_id IN (SELECT node_run_id FROM flow_nodes)
			), owned_tools(tool_invocation_id) AS (
			  SELECT tool.tool_invocation_id FROM tool_invocations tool
			  LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			  WHERE call.turn_id IN (SELECT turn_id FROM flow_turns)
			    OR tool.direct_turn_id IN (SELECT turn_id FROM flow_turns)
			    OR tool.direct_node_run_id IN (SELECT node_run_id FROM flow_nodes)
			)
			SELECT 1 WHERE
			  EXISTS (
			    SELECT 1 FROM node_runs node
			    WHERE node.node_run_id IN (SELECT node_run_id FROM flow_nodes)
			      AND node.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  ) OR EXISTS (
			    SELECT 1 FROM turns turn_row
			    WHERE turn_row.turn_id IN (SELECT turn_id FROM flow_turns)
			      AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
			  ) OR EXISTS (
			    SELECT 1 FROM model_calls call JOIN operations operation
			      ON operation.operation_id=call.model_call_id
			    WHERE call.turn_id IN (SELECT turn_id FROM flow_turns)
			      AND (operation.operation_status NOT IN ('finished','crashed')
			        OR (operation.outcome='unknown' AND operation.operation_id NOT IN (SELECT operation_id FROM acknowledged_operations)))
			  ) OR EXISTS (
			    SELECT 1 FROM operations operation
			    WHERE operation.operation_id IN (SELECT tool_invocation_id FROM owned_tools)
			      AND (operation.operation_status NOT IN ('finished','crashed')
			        OR (operation.outcome='unknown' AND operation.operation_id NOT IN (SELECT operation_id FROM acknowledged_operations)))
			  ) OR EXISTS (
			    SELECT 1 FROM typescript_executions execution JOIN operations operation
			      ON operation.operation_id=execution.typescript_execution_id
			    WHERE execution.node_run_id IN (SELECT node_run_id FROM flow_nodes)
			      AND (operation.operation_status NOT IN ('finished','crashed')
			        OR (operation.outcome='unknown' AND operation.operation_id NOT IN (SELECT operation_id FROM acknowledged_operations)))
			  ) OR EXISTS (
			    SELECT 1 FROM agent_spawns spawn
			    JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			    JOIN turns child ON child.turn_id=spawn.child_turn_id
			    WHERE spawn.agent_spawn_id IN (SELECT tool_invocation_id FROM owned_tools)
			      AND spawn.agent_spawn_id NOT IN (SELECT operation_id FROM acknowledged_operations)
			      AND (child.status NOT IN ('completed','failed','cancelled','interrupted')
			        OR tool.result_item_id IS NULL)
			  )
		`)
		.get(flowRunId, JSON.stringify(settledNodeInterruptOperationIds(tx, { kind: "flow", id: flowRunId })));
	if (unsettled) throw new Error(`flow_closure_unsettled: ${flowRunId}`);
}

export function pauseTurnAtSafeBoundaryInTx(
	tx: StorageTransaction,
	turnId: string,
	at: string,
): { status: "pausing" | "paused" } {
	// A queued Turn has no active execution to drain. Keep its unset start time
	// while parking it; Continue returns it to the ordinary dispatch queue.
	const parked = tx.sqlite.prepare(`
		UPDATE turns SET status='paused'
		WHERE turn_id=? AND status='queued' AND started_at IS NULL
	`).run(turnId);
	if (parked.changes === 1) {
		insertEventInTx(tx, {
			event_type: "turn.paused",
			subject_kind: "turn",
			subject_id: turnId,
			occurred_at: at,
			payload: {},
		});
		return { status: "paused" };
	}
	const changed = tx.sqlite
		.prepare(`
			UPDATE turns SET status='pausing'
			WHERE turn_id=? AND status IN (
			  'queued','running','waiting_input','waiting_agent','waiting_tool'
			)
		`)
		.run(turnId);
	requireOne(changed.changes, `turn_pause_fenced: ${turnId}`);
	insertEventInTx(tx, {
		event_type: "turn.pausing",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: at,
		payload: {},
	});
	if (hasInFlightOperation(tx, { kind: "turn", id: turnId })) {
		return { status: "pausing" };
	}
	settleTurnPauseInTx(tx, turnId, at);
	return { status: "paused" };
}

export function settleTurnPauseInTx(
	tx: StorageTransaction,
	turnId: string,
	at: string,
): void {
	if (hasInFlightOperation(tx, { kind: "turn", id: turnId })) {
		throw new Error(`turn_pause_not_safe: ${turnId}`);
	}
	const changed = tx.sqlite
		.prepare(
			"UPDATE turns SET status='paused' WHERE turn_id=? AND status='pausing'",
		)
		.run(turnId);
	requireOne(changed.changes, `turn_pause_fenced: ${turnId}`);
	insertEventInTx(tx, {
		event_type: "turn.paused",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: at,
		payload: {},
	});
}

export function continueTurnFromPauseInTx(
	tx: StorageTransaction,
	turnId: string,
	at: string,
): "queued" | DependencyStatus {
	const current = tx.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(turnId) as { status: string } | null;
	if (current?.status !== "paused") {
		throw new Error(`turn_continue_fenced: ${turnId}`);
	}
	const dependency = dependencyStatus(tx, { kind: "turn", id: turnId });
	if (dependency) {
		const changed = tx.sqlite
			.prepare("UPDATE turns SET status=? WHERE turn_id=? AND status='paused'")
			.run(dependency, turnId);
		requireOne(changed.changes, `turn_continue_fenced: ${turnId}`);
		insertEventInTx(tx, {
			event_type: "turn.waiting",
			subject_kind: "turn",
			subject_id: turnId,
			occurred_at: at,
			payload: { status: dependency },
		});
	} else {
		const readyEventSeq = insertEventInTx(tx, {
			event_type: "turn.ready",
			subject_kind: "turn",
			subject_id: turnId,
			occurred_at: at,
			payload: {},
		}).event_seq;
		const changed = tx.sqlite
			.prepare(`
				UPDATE turns SET status='queued', ready_event_seq=?
				WHERE turn_id=? AND status='paused'
			`)
			.run(readyEventSeq, turnId);
		requireOne(changed.changes, `turn_continue_fenced: ${turnId}`);
	}
	insertEventInTx(tx, {
		event_type: "turn.continued",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: at,
		payload: { status: dependency ?? "queued" },
	});
	return dependency ?? "queued";
}

export function pauseFlowRunAtSafeBoundaryInTx(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
	reason: FlowRunPauseReason = { reason: "user_pause" },
	causeEventSeq?: number,
): { status: "pausing" | "paused" } {
	const changed = tx.sqlite
		.prepare(`
			UPDATE flow_runs SET status='pausing'
			WHERE flow_run_id=? AND status IN (
			  'queued','running','waiting_input','waiting_agent','waiting_tool'
			)
		`)
		.run(flowRunId);
	requireOne(changed.changes, `flow_pause_fenced: ${flowRunId}`);
	insertEventInTx(tx, {
		event_type: "flow_run.pausing",
		subject_kind: "flow_run",
		subject_id: flowRunId,
		occurred_at: at,
		payload: reason,
		...(causeEventSeq ? { caused_by_event_seq: causeEventSeq } : {}),
	});

	for (const turnId of flowRunTurnIds(tx, flowRunId)) {
		const turn = tx.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(turnId) as { status: string };
		if (
			[
				"queued",
				"running",
				"waiting_input",
				"waiting_agent",
				"waiting_tool",
			].includes(turn.status)
		) {
			pauseTurnAtSafeBoundaryInTx(tx, turnId, at);
		}
	}
	if (
		hasInFlightOperation(tx, { kind: "flow", id: flowRunId }) ||
		hasReadyNodeRun(tx, flowRunId)
	) {
		return { status: "pausing" };
	}
	settleFlowRunPauseInTx(tx, flowRunId, at);
	return { status: "paused" };
}

export function settleFlowRunPauseInTx(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
): void {
	if (
		hasInFlightOperation(tx, { kind: "flow", id: flowRunId }) ||
		hasReadyNodeRun(tx, flowRunId)
	) {
		throw new Error(`flow_pause_not_safe: ${flowRunId}`);
	}
	settleFlowRunPauseRowsInTx(tx, flowRunId, at);
}

/**
 * A ready Node whose admission facts are already durable is deliberately
 * parked when Pause wins the following running-start transaction. This exact
 * owner settles that Pause without rewriting or duplicating the ready attempt.
 */
export function settleFlowRunPauseWithParkedReadyNodeInTx(
	tx: StorageTransaction,
	flowRunId: string,
	nodeRunId: string,
	at: string,
): void {
	if (hasInFlightOperation(tx, { kind: "flow", id: flowRunId })) {
		throw new Error(`flow_pause_not_safe: ${flowRunId}`);
	}
	const parked = tx.sqlite
		.prepare(`
			SELECT 1 FROM node_runs
			WHERE node_run_id=? AND flow_run_id=? AND status='ready'
		`)
		.get(nodeRunId, flowRunId);
	if (!parked) {
		throw new Error(`flow_pause_ready_node_mismatch: ${flowRunId}/${nodeRunId}`);
	}
	settleFlowRunPauseRowsInTx(tx, flowRunId, at);
}

/**
 * Startup's Pause of a reopened Flow: nothing of the Flow is in flight after recovery, and its ready Nodes (any number, on parallel
 * branches) stay ready, parked as the single-Node case above parks one, until Continue lets the scheduler start them.
 */
export function settleFlowRunPauseWithParkedReadyNodesInTx(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
): void {
	if (hasInFlightOperation(tx, { kind: "flow", id: flowRunId })) {
		throw new Error(`flow_pause_not_safe: ${flowRunId}`);
	}
	settleFlowRunPauseRowsInTx(tx, flowRunId, at);
}

function settleFlowRunPauseRowsInTx(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
): void {
	for (const turnId of flowRunTurnIds(tx, flowRunId)) {
		const turn = tx.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(turnId) as { status: string };
		if (turn.status === "pausing") settleTurnPauseInTx(tx, turnId, at);
	}
	// A node whose Turn is parked is itself paused: the Teammate has left that
	// room and may chat elsewhere until Continue brings the Turn back.
	const pausedNodes = tx.sqlite
		.prepare(`
			SELECT node.node_run_id FROM node_runs node
			WHERE node.flow_run_id=?
			  AND node.status IN ('running','waiting_input','waiting_agent','waiting_tool')
			  AND EXISTS (
			    SELECT 1 FROM turns turn_row
			    WHERE turn_row.node_run_id=node.node_run_id AND turn_row.status='paused'
			  )
		`)
		.all(flowRunId) as { node_run_id: string }[];
	for (const node of pausedNodes) {
		tx.sqlite
			.prepare("UPDATE node_runs SET status='paused' WHERE node_run_id=? AND status IN ('running','waiting_input','waiting_agent','waiting_tool')")
			.run(node.node_run_id);
		insertEventInTx(tx, {
			event_type: "node_run.paused",
			subject_kind: "node_run",
			subject_id: node.node_run_id,
			occurred_at: at,
			payload: {},
		});
	}
	const changed = tx.sqlite
		.prepare(
			"UPDATE flow_runs SET status='paused' WHERE flow_run_id=? AND status='pausing'",
		)
		.run(flowRunId);
	requireOne(changed.changes, `flow_pause_fenced: ${flowRunId}`);
	const pauseSource = tx.sqlite.prepare("SELECT event_seq,payload_json FROM events WHERE event_type='flow_run.pausing' AND subject_id=? ORDER BY event_seq DESC LIMIT 1").get(flowRunId) as { event_seq: number; payload_json: string };
	const pausePayload = JSON.parse(pauseSource.payload_json);

	insertEventInTx(tx, {
		event_type: "flow_run.paused",
		subject_kind: "flow_run",
		subject_id: flowRunId,
		occurred_at: at,
		payload: pausePayload,
		caused_by_event_seq: pauseSource.event_seq,
	});
}

function hasReadyNodeRun(
	tx: StorageReader,
	flowRunId: string,
): boolean {
	return Boolean(
		tx.sqlite
			.prepare(
				"SELECT 1 FROM node_runs WHERE flow_run_id=? AND status='ready' LIMIT 1",
			)
			.get(flowRunId),
	);
}

export function continueFlowRunFromPauseInTx(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
): "queued" | "running" | DependencyStatus {
	const flowRun = tx.sqlite
		.prepare("SELECT status, started_at FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as { status: string; started_at: string | null } | null;
	if (flowRun?.status !== "paused") {
		throw new Error(`flow_continue_fenced: ${flowRunId}`);
	}
	for (const turnId of flowRunTurnIds(tx, flowRunId)) {
		const turn = tx.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(turnId) as { status: string };
		if (turn.status === "paused") continueTurnFromPauseInTx(tx, turnId, at);
	}
	for (const nodeRunId of flowRunNodeIds(tx, flowRunId)) {
		const resumed = tx.sqlite
			.prepare("UPDATE node_runs SET status='running' WHERE node_run_id=? AND status='paused'")
			.run(nodeRunId);
		if (resumed.changes === 1) {
			insertEventInTx(tx, {
				event_type: "node_run.running",
				subject_kind: "node_run",
				subject_id: nodeRunId,
				occurred_at: at,
				payload: {},
			});
		}
		recomputeNodeDependencyInTx(tx, nodeRunId, at);
	}
	const aggregate = flowRun.started_at
		? flowRunAggregateStatus(tx, flowRunId)
		: "queued";
	const changed = tx.sqlite
		.prepare(
			"UPDATE flow_runs SET status=? WHERE flow_run_id=? AND status='paused'",
		)
		.run(aggregate, flowRunId);
	requireOne(changed.changes, `flow_continue_fenced: ${flowRunId}`);
	insertEventInTx(tx, {
		event_type: "flow_run.continued",
		subject_kind: "flow_run",
		subject_id: flowRunId,
		occurred_at: at,
		payload: { status: aggregate },
	});
	return aggregate;
}

function recomputeNodeDependencyInTx(
	tx: StorageTransaction,
	nodeRunId: string,
	at: string,
): void {
	const row = tx.sqlite
		.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
		.get(nodeRunId) as { status: string } | null;
	if (
		!row ||
		["succeeded", "failed", "cancelled", "interrupted", "ready", "paused"].includes(
			row.status,
		)
	) {
		return;
	}
	const interrupted = readOpenNodeConversationInterruptsSync(tx, { includePausedPrepared: true }).find(fact => fact.node_run_id === nodeRunId);
	if (interrupted) {
		if (row.status !== "running") {
			const ready = insertEventInTx(tx, { event_type: "node_run.ready", subject_kind: "node_run", subject_id: nodeRunId, occurred_at: at, payload: {} }).event_seq;
			tx.sqlite.prepare("UPDATE node_runs SET status='ready',ready_event_seq=? WHERE node_run_id=?").run(ready, nodeRunId);
			startNodeRunInTx(tx, nodeRunId, at);
		}
		return;
	}
	const dependency = dependencyStatus(tx, { kind: "node", id: nodeRunId });
	if (row.status === "pending") {
		if (dependency) return;
		const readyEventSeq = insertEventInTx(tx, {
			event_type: "node_run.ready",
			subject_kind: "node_run",
			subject_id: nodeRunId,
			occurred_at: at,
			payload: {},
		}).event_seq;
		const changed = tx.sqlite
			.prepare(`
				UPDATE node_runs SET status='ready', ready_event_seq=?
				WHERE node_run_id=? AND status='pending'
			`)
			.run(readyEventSeq, nodeRunId);
		requireOne(changed.changes, `node_dependency_fenced: ${nodeRunId}`);
		return;
	}
	if (dependency) {
		if (row.status === dependency) return;
		const changed = tx.sqlite
			.prepare(`
				UPDATE node_runs SET status=? WHERE node_run_id=?
				  AND status IN ('running','waiting_input','waiting_agent','waiting_tool')
			`)
			.run(dependency, nodeRunId);
		requireOne(changed.changes, `node_dependency_fenced: ${nodeRunId}`);
		insertEventInTx(tx, {
			event_type: "node_run.waiting",
			subject_kind: "node_run",
			subject_id: nodeRunId,
			occurred_at: at,
			payload: { status: dependency },
		});
		return;
	}
	if (!row.status.startsWith("waiting_")) return;
	// The node's Turn is parked by a Flow Pause: the node stays waiting so the
	// pause can settle it to `paused`; Continue brings the Turn back.
	const parkedByFlowRunPause = tx.sqlite
		.prepare(`
			SELECT 1 FROM node_runs node
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			JOIN turns turn_row ON turn_row.node_run_id=node.node_run_id
			WHERE node.node_run_id=? AND flow.status IN ('pausing','paused')
			  AND turn_row.status IN ('pausing','paused')
			LIMIT 1
		`)
		.get(nodeRunId);
	if (parkedByFlowRunPause) return;
	const readyEventSeq = insertEventInTx(tx, {
		event_type: "node_run.ready",
		subject_kind: "node_run",
		subject_id: nodeRunId,
		occurred_at: at,
		payload: {},
	}).event_seq;
	const changed = tx.sqlite
		.prepare(`
			UPDATE node_runs SET status='ready', ready_event_seq=?
			WHERE node_run_id=? AND status IN ('waiting_input','waiting_agent','waiting_tool')
		`)
		.run(readyEventSeq, nodeRunId);
	requireOne(changed.changes, `node_dependency_fenced: ${nodeRunId}`);
}

function recomputeTurnDependencyInTx(
	tx: StorageTransaction,
	turnId: string,
	at: string,
): void {
	const row = tx.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(turnId) as { status: string } | null;
	if (
		!row ||
		["completed", "failed", "cancelled", "interrupted", "paused"].includes(
			row.status,
		)
	) {
		return;
	}
	if (row.status === "pausing") {
		if (!hasInFlightOperation(tx, { kind: "turn", id: turnId })) {
			settleTurnPauseInTx(tx, turnId, at);
		}
		return;
	}
	const dependency = dependencyStatus(tx, { kind: "turn", id: turnId });
	if (dependency) {
		if (row.status === dependency || row.status === "queued") return;
		const changed = tx.sqlite
			.prepare(`
				UPDATE turns SET status=? WHERE turn_id=?
				  AND status IN ('running','waiting_input','waiting_agent','waiting_tool')
			`)
			.run(dependency, turnId);
		requireOne(changed.changes, `turn_dependency_fenced: ${turnId}`);
		insertEventInTx(tx, {
			event_type: "turn.waiting",
			subject_kind: "turn",
			subject_id: turnId,
			occurred_at: at,
			payload: { status: dependency },
		});
		return;
	}
	if (!row.status.startsWith("waiting_")) return;
	// A Tool that straddles Session Pause retains its already-owned continuation
	// priority. True Input/Agent handoffs, and Tools started after Continue, still
	// acquire a new FIFO position below.
	const pause = row.status === "waiting_tool" ? tx.sqlite.prepare(`
		SELECT paused.event_seq FROM commands command
		JOIN events paused ON paused.subject_kind='command' AND paused.subject_id=command.command_id AND paused.event_type='command.applied'
		WHERE command.command_type='session.pause' AND command.status='applied'
		  AND paused.event_seq>(SELECT MAX(waiting.event_seq) FROM events waiting
		    WHERE waiting.subject_kind='turn' AND waiting.subject_id=? AND waiting.event_type='turn.waiting')
		ORDER BY paused.event_seq DESC LIMIT 1
	`).get(turnId) as { event_seq: number } | undefined : undefined;
	if (pause) {
		insertEventInTx(tx, { event_type: "turn.continued", subject_kind: "turn", subject_id: turnId, caused_by_event_seq: pause.event_seq, occurred_at: at, payload: { status: "queued" } });
		const continued = tx.sqlite.prepare("UPDATE turns SET status='queued' WHERE turn_id=? AND status='waiting_tool'").run(turnId);
		requireOne(continued.changes, `turn_dependency_fenced: ${turnId}`);
		return;
	}
	const readyEventSeq = insertEventInTx(tx, {
		event_type: "turn.ready",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: at,
		payload: {},
	}).event_seq;
	const changed = tx.sqlite
		.prepare(`
			UPDATE turns SET status='queued', ready_event_seq=?
			WHERE turn_id=? AND status IN ('waiting_input','waiting_agent','waiting_tool')
		`)
		.run(readyEventSeq, turnId);
	requireOne(changed.changes, `turn_dependency_fenced: ${turnId}`);
}

function recomputeFlowRunDependencyInTx(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
	options: ExecutionDependencyRecomposeOptions,
): void {
	const row = tx.sqlite
		.prepare("SELECT status, started_at FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as { status: string; started_at: string | null } | null;
	if (
		!row ||
		[
			"succeeded",
			"failed",
			"cancelled",
			"interrupted",
			"pausing",
			"paused",
		].includes(row.status)
	) {
		return;
	}
	const aggregate = row.started_at
		? flowRunAggregateStatus(tx, flowRunId)
		: "queued";
	if (aggregate === row.status) return;
	const changed = tx.sqlite
		.prepare(`
			UPDATE flow_runs SET status=? WHERE flow_run_id=?
			  AND status NOT IN ('succeeded','failed','cancelled','interrupted','pausing','paused')
		`)
		.run(aggregate, flowRunId);
	requireOne(changed.changes, `flow_dependency_fenced: ${flowRunId}`);
	if (
		options.continued_by_event_seq !== undefined &&
		row.status.startsWith("waiting_") &&
		!aggregate.startsWith("waiting_")
	) {
		insertEventInTx(tx, {
			event_type: "flow_run.continued",
			subject_kind: "flow_run",
			subject_id: flowRunId,
			caused_by_event_seq: options.continued_by_event_seq,
			occurred_at: at,
			payload: { status: aggregate },
		});
	}
}

function resolveDependencyOwnership(
	tx: StorageReader,
	anchor: ExecutionDependencyAnchor,
): {
	turn_id: string | null;
	node_run_id: string | null;
	flow_run_id: string | null;
} {
	if (anchor.turn_id) {
		const row = tx.sqlite
			.prepare(`
				SELECT turn_row.turn_id, turn_row.node_run_id, node.flow_run_id
				FROM turns turn_row
				LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
				WHERE turn_row.turn_id=?
			`)
			.get(anchor.turn_id) as {
			turn_id: string;
			node_run_id: string | null;
			flow_run_id: string | null;
		} | null;
		if (!row) throw new Error(`dependency_turn_missing: ${anchor.turn_id}`);
		return row;
	}
	if (anchor.node_run_id) {
		const row = tx.sqlite
			.prepare("SELECT flow_run_id FROM node_runs WHERE node_run_id=?")
			.get(anchor.node_run_id) as { flow_run_id: string } | null;
		if (!row) throw new Error(`dependency_node_missing: ${anchor.node_run_id}`);
		return {
			turn_id: null,
			node_run_id: anchor.node_run_id,
			flow_run_id: row.flow_run_id,
		};
	}
	const flowRun = tx.sqlite
		.prepare("SELECT flow_run_id FROM flow_runs WHERE flow_run_id=?")
		.get(anchor.flow_run_id) as { flow_run_id: string } | null;
	if (!flowRun) throw new Error(`dependency_flow_missing: ${anchor.flow_run_id}`);
	return { turn_id: null, node_run_id: null, flow_run_id: flowRun.flow_run_id };
}

function flowRunAggregateStatus(
	tx: StorageReader,
	flowRunId: string,
	schedulerIdle = false,
): "running" | DependencyStatus {
	// Parallel branches progress independently: a Flow waits only when none of
	// its NodeRuns can run, not while one branch's question is still pending. Once
	// the scheduler found nothing it can start, a ready node held back behind a
	// waiting Turn of its Teammate does not count.
	const progressing = !schedulerIdle && tx.sqlite
		.prepare(
			"SELECT 1 FROM node_runs WHERE flow_run_id=? AND status IN ('ready','running') LIMIT 1",
		)
		.get(flowRunId);
	if (progressing) return "running";
	const dependency = dependencyStatus(tx, { kind: "flow", id: flowRunId });
	if (dependency) return dependency;
	// An AINode that ended its reply in plain text waits for the user just as
	// one waiting on a questionnaire does.
	const rooms = readFlowRunBlockedRoomsSync(tx, flowRunId);
	if (rooms.some(room => room.kind === "interrupting")) return "waiting_tool";
	if (rooms.length > 0) return "waiting_input";
	return "running";
}

/**
 * The scheduler alone knows whether a Graph node can start now. A waiting Flow
 * with such a node runs again; a running Flow without one reports the
 * dependency its remaining branches wait on.
 */
export function reconcileFlowRunWaitingInTx(
	tx: StorageTransaction,
	flowRunId: string,
	hasStartableNode: boolean,
	at: string,
): void {
	if (!hasStartableNode) {
		const row = tx.sqlite
			.prepare("SELECT status, started_at FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { status: string; started_at: string | null } | null;
		if (!row?.started_at || !["running", "waiting_input", "waiting_agent", "waiting_tool"].includes(row.status)) return;
		tx.sqlite
			.prepare("UPDATE flow_runs SET status=? WHERE flow_run_id=? AND status=?")
			.run(flowRunAggregateStatus(tx, flowRunId, true), flowRunId, row.status);
		return;
	}
	tx.sqlite
		.prepare(`
			UPDATE flow_runs SET status='running' WHERE flow_run_id=?
			  AND status IN ('waiting_input','waiting_agent','waiting_tool')
		`)
		.run(flowRunId);
}

/** Only explicit prepared observations resolve a stopped invocation without a tool result. */
function settledNodeInterruptOperationIds(tx: StorageReader, scope: DependencyScope): string[] {
	const { cte, params } = dependencyScopeSql(scope);
	const interruptedTurns = tx.sqlite.prepare(`${cte} SELECT t.turn_id FROM turns t
		WHERE t.status='interrupted' AND t.node_run_id IN (SELECT node_run_id FROM scoped_nodes)`)
		.all(...params) as { turn_id: string }[];
	return interruptedTurns.flatMap(turn => {
		const fact = readNodeConversationInterruptSync(tx, turn.turn_id);
		return fact?.state === "prepared" ? fact.resolved_operation_ids : [];
	});
}

function dependencyStatus(
	tx: StorageReader,
	scope: DependencyScope,
): DependencyStatus | null {
	const { cte, params } = dependencyScopeSql(scope);
	// An interrupted spawn deliberately has no successful tool result. Once its
	// captured owner has confirmed cleanup, it must not hold a later reply on the
	// same NodeRun. Reuse the exact command/fence reader; absence is never success.
	const settledInterruptOperations = settledNodeInterruptOperationIds(tx, scope);
	const row = tx.sqlite
		.prepare(`
			${cte},
			owned_tools AS (
			  SELECT tool.tool_invocation_id, tool.tool_id, tool.result_item_id,
			    operation.operation_status
			  FROM tool_invocations tool
			  JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			  LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			  WHERE (call.turn_id IN (SELECT turn_id FROM scoped_turns)
			    OR tool.direct_turn_id IN (SELECT turn_id FROM scoped_turns)
			    OR tool.direct_node_run_id IN (SELECT node_run_id FROM scoped_nodes))
			    AND tool.tool_invocation_id NOT IN (SELECT value FROM json_each(?))
			)
			SELECT CASE
			  WHEN EXISTS (
			    SELECT 1 FROM owned_tools tool
			    JOIN input_requests request
			      ON request.input_request_id=tool.tool_invocation_id
			    WHERE request.status='pending'
			  ) THEN 'waiting_input'
			  WHEN EXISTS (
			    SELECT 1 FROM owned_tools tool
			    JOIN agent_spawns spawn ON spawn.agent_spawn_id=tool.tool_invocation_id
			    JOIN turns child ON child.turn_id=spawn.child_turn_id
			    -- A notify spawn's caller does not wait for its child.
			    WHERE ${agentSpawnForegroundSql("spawn")} AND (
			      child.status NOT IN ('completed','failed','cancelled','interrupted')
			      OR tool.operation_status NOT IN ('finished','crashed')
			      OR tool.result_item_id IS NULL)
			  ) THEN 'waiting_agent'
			  WHEN EXISTS (
			    SELECT 1 FROM owned_tools tool
			    WHERE tool.tool_id NOT IN ('tool:user.input_request','tool:agent.spawn')
			      AND tool.operation_status NOT IN ('finished','crashed')
			  ) THEN 'waiting_tool'
			  ELSE NULL
			END AS dependency_status
		`)
		.get(...params, JSON.stringify(settledInterruptOperations)) as { dependency_status: DependencyStatus | null };
	return row.dependency_status;
}

function hasInFlightOperation(
	tx: StorageReader,
	scope: DependencyScope,
): boolean {
	const { cte, params } = dependencyScopeSql(scope, true);
	return Boolean(
		tx.sqlite
			.prepare(`
				${cte},
				owned_tools AS (
				  SELECT tool.tool_invocation_id, tool.tool_id
				  FROM tool_invocations tool
				  LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				  WHERE call.turn_id IN (SELECT turn_id FROM scoped_turns)
				    OR tool.direct_turn_id IN (SELECT turn_id FROM scoped_turns)
				    OR tool.direct_node_run_id IN (SELECT node_run_id FROM scoped_nodes)
				),
				owned_operations AS (
				  SELECT call.model_call_id AS operation_id FROM model_calls call
				  WHERE call.turn_id IN (SELECT turn_id FROM scoped_turns)
				  UNION SELECT tool.tool_invocation_id FROM owned_tools tool
				    WHERE tool.tool_id <> 'tool:user.input_request'
				      AND (tool.tool_id <> 'tool:agent.spawn' OR NOT EXISTS (
				        SELECT 1 FROM agent_spawns spawn
				        WHERE spawn.agent_spawn_id=tool.tool_invocation_id
				      ))
				  UNION SELECT execution.typescript_execution_id
				    FROM typescript_executions execution
				    WHERE execution.node_run_id IN (SELECT node_run_id FROM scoped_nodes)
				)
				SELECT 1 FROM operations operation
				WHERE operation.operation_id IN (SELECT operation_id FROM owned_operations)
				  AND operation.operation_status IN ('starting','running')
				LIMIT 1
			`)
			.get(...params),
	);
}

function dependencyScopeSql(
	scope: DependencyScope,
	includeDescendantTurns = false,
): { cte: string; params: string[] } {
	if (scope.kind === "turn") {
		return {
			cte: includeDescendantTurns
				? `WITH RECURSIVE scoped_turns(turn_id, node_run_id) AS (
				    SELECT turn_id, node_run_id FROM turns WHERE turn_id=?
				    UNION ALL
				    SELECT child.turn_id, child.node_run_id FROM turns child
				    JOIN scoped_turns parent ON child.parent_turn_id=parent.turn_id
				  ), scoped_nodes(node_run_id) AS (
				    SELECT DISTINCT node_run_id FROM scoped_turns WHERE node_run_id IS NOT NULL
				  )`
				: `WITH scoped_turns(turn_id, node_run_id) AS (
				    SELECT turn_id, node_run_id FROM turns WHERE turn_id=?
				  ), scoped_nodes(node_run_id) AS (
				    SELECT node_run_id FROM scoped_turns WHERE node_run_id IS NOT NULL
				  )`,
			params: [scope.id],
		};
	}
	if (scope.kind === "node") {
		return {
			cte: includeDescendantTurns
				? `WITH RECURSIVE scoped_turns(turn_id, node_run_id) AS (
				    SELECT turn_id, node_run_id FROM turns WHERE node_run_id=?
				    UNION ALL
				    SELECT child.turn_id, child.node_run_id FROM turns child
				    JOIN scoped_turns parent ON child.parent_turn_id=parent.turn_id
				  ), scoped_nodes(node_run_id) AS (
				    SELECT ? UNION SELECT DISTINCT node_run_id FROM scoped_turns
				    WHERE node_run_id IS NOT NULL
				  )`
				: `WITH scoped_nodes(node_run_id) AS (SELECT ?),
				  scoped_turns(turn_id, node_run_id) AS (
				    SELECT turn_id, node_run_id FROM turns WHERE node_run_id=?
				  )`,
			params: [scope.id, scope.id],
		};
	}
	return {
		cte: includeDescendantTurns
			? `WITH RECURSIVE scoped_nodes(node_run_id) AS (
			    SELECT node_run_id FROM node_runs WHERE flow_run_id=?
			  ), scoped_turns(turn_id, node_run_id) AS (
			    SELECT turn_id, node_run_id FROM turns
			    WHERE node_run_id IN (SELECT node_run_id FROM scoped_nodes)
			    UNION ALL
			    SELECT child.turn_id, child.node_run_id FROM turns child
			    JOIN scoped_turns parent ON child.parent_turn_id=parent.turn_id
			  )`
			: `WITH scoped_nodes(node_run_id) AS (
			    SELECT node_run_id FROM node_runs WHERE flow_run_id=?
			  ), scoped_turns(turn_id, node_run_id) AS (
			    SELECT turn_id, node_run_id FROM turns
			    WHERE node_run_id IN (SELECT node_run_id FROM scoped_nodes)
			  )`,
		params: [scope.id],
	};
}

function flowRunTurnIds(tx: StorageReader, flowRunId: string): string[] {
	return (
		tx.sqlite
			.prepare(`
				WITH RECURSIVE scoped_turns(turn_id) AS (
				  SELECT turn_id FROM turns WHERE node_run_id IN (
				    SELECT node_run_id FROM node_runs WHERE flow_run_id=?
				  )
				  UNION ALL
				  SELECT child.turn_id FROM turns child
				  JOIN scoped_turns parent ON child.parent_turn_id=parent.turn_id
				)
				SELECT DISTINCT turn_id FROM scoped_turns ORDER BY turn_id
			`)
			.all(flowRunId) as Array<{ turn_id: string }>
	).map((row) => row.turn_id);
}

function flowRunNodeIds(tx: StorageReader, flowRunId: string): string[] {
	return (
		tx.sqlite
			.prepare(
				"SELECT node_run_id FROM node_runs WHERE flow_run_id=? ORDER BY node_run_id",
			)
			.all(flowRunId) as Array<{ node_run_id: string }>
	).map((row) => row.node_run_id);
}

function requireOne(changes: number, message: string): void {
	if (changes !== 1) throw new Error(message);
}
