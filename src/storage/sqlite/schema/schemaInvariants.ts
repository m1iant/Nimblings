import { agentSpawnForegroundSql, shellBackgroundCallSql } from "../../../core";
import { namedAgentTurnSql } from "../../conversations/namedAgentTurn";
import { ORDINARY_AI_NODE_OWNER_SQL } from "../ordinaryAINodeOwnerSql";
import { nodeUserInterruptBoundarySql } from "../../flowRuns/flowReopenPolicy";

/**
 * The Attempt link of a NodeRun: one link per new attempt, one recheck per rechecked attempt, and the link's exact predecessor and
 * cause (a Guard repair's recorded Guard check, a Guard recheck's published producer result). Written by `linkFlowAttemptInTx`.
 */
export const ATTEMPT_LINK_INVARIANT_SQL = `
CREATE UNIQUE INDEX events_one_attempt_link_idx ON events(subject_id)
 WHERE event_type='node_run.attempt_linked' AND subject_kind='node_run';
CREATE UNIQUE INDEX events_one_guard_recheck_idx ON events(json_extract(payload_json,'$.previous_node_run_id'))
 WHERE event_type='node_run.attempt_linked' AND json_extract(payload_json,'$.kind')='guard_recheck';
CREATE TRIGGER events_validate_attempt_link_after_insert
AFTER INSERT ON events WHEN NEW.event_type='node_run.attempt_linked'
BEGIN
 -- The previous attempt is in the same Run, or a successful attempt a continued
 -- Run inherited from an earlier ended Run of its Graph (the exact inherited set
 -- follows the continuation point and is chosen by the writer).
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM node_runs fresh JOIN node_runs previous ON previous.node_run_id=json_extract(NEW.payload_json,'$.previous_node_run_id')
  JOIN events cause ON cause.event_seq=NEW.caused_by_event_seq
  WHERE NEW.subject_kind='node_run' AND fresh.node_run_id=NEW.subject_id
   AND (fresh.flow_run_id=previous.flow_run_id OR (previous.status='succeeded' AND EXISTS (
     SELECT 1 FROM flow_runs later_flow
     JOIN graph_snapshots later_snapshot ON later_snapshot.graph_snapshot_id=later_flow.graph_snapshot_id
     JOIN flow_runs earlier ON earlier.flow_run_id=previous.flow_run_id
     JOIN graph_snapshots earlier_snapshot ON earlier_snapshot.graph_snapshot_id=earlier.graph_snapshot_id
     WHERE later_flow.flow_run_id=fresh.flow_run_id AND later_flow.continued_from_node_run_id IS NOT NULL
      AND earlier.status IN ('succeeded','failed','cancelled','interrupted') AND earlier.created_at<=later_flow.created_at
      AND earlier_snapshot.graph_id=later_snapshot.graph_id)))
   AND fresh.graph_node_id=previous.graph_node_id AND previous.attempt+1=fresh.attempt
   AND ((json_extract(NEW.payload_json,'$.kind')='guard_repair' AND cause.event_type='guard_check.recorded'
     AND cause.subject_id=json_extract(NEW.payload_json,'$.guard_check_id'))
    OR (json_extract(NEW.payload_json,'$.kind')='host_reopen' AND cause.event_type='flow_run.paused' AND cause.subject_id=fresh.flow_run_id AND json_extract(cause.payload_json,'$.reason')='host_reopen')
    OR (json_extract(NEW.payload_json,'$.kind')='guard_recheck' AND cause.event_type='node_result.published'
     AND cause.subject_id=json_extract(NEW.payload_json,'$.producer_node_result_id')))
 ) THEN RAISE(ABORT,'attempt link requires its exact same-node predecessor and cause') END;
END;
`;


/** Immutable pause members are the authority; no mutable retry ledger or terminal revival. */
export const FLOW_REOPEN_INVARIANT_SQL = `
CREATE UNIQUE INDEX events_one_host_reopen_successor ON events(json_extract(payload_json,'$.previous_node_run_id'))
 WHERE event_type='node_run.attempt_linked' AND subject_kind='node_run' AND json_extract(payload_json,'$.kind')='host_reopen';
CREATE TRIGGER events_validate_host_reopen_pause BEFORE INSERT ON events
 WHEN NEW.event_type='flow_run.paused' AND json_extract(NEW.payload_json,'$.reason')='host_reopen' BEGIN
 SELECT CASE WHEN NEW.subject_kind<>'flow_run'
 OR json_type(NEW.payload_json,'$.retry_node_run_ids') IS NOT 'array'
 OR NOT EXISTS(SELECT 1 FROM session_runtime_epochs epoch JOIN events cut ON cut.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq)
 JOIN events initiating ON initiating.event_seq=NEW.caused_by_event_seq
 WHERE epoch.epoch_id=json_extract(NEW.payload_json,'$.epoch_id') AND epoch.ended_event_seq IS NOT NULL
 AND initiating.caused_by_event_seq=cut.event_seq)
 OR NOT EXISTS(SELECT 1 FROM events initiating JOIN flow_runs f ON f.flow_run_id=NEW.subject_id
 WHERE initiating.event_seq=NEW.caused_by_event_seq AND initiating.event_type='flow_run.pausing'
 AND initiating.subject_id=NEW.subject_id AND initiating.payload_json=NEW.payload_json AND f.status='paused')
 OR (SELECT COUNT(*) FROM json_each(NEW.payload_json,'$.retry_node_run_ids'))<>(SELECT COUNT(DISTINCT value) FROM json_each(NEW.payload_json,'$.retry_node_run_ids'))
 THEN RAISE(ABORT,'host reopen pause requires its exact initiating cause and unique members') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.retry_node_run_ids') member WHERE NOT EXISTS(
 SELECT 1 FROM node_runs old JOIN session_runtime_epochs epoch ON epoch.epoch_id=json_extract(NEW.payload_json,'$.epoch_id')
 JOIN events cut ON cut.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq)
 JOIN events initiating ON initiating.event_seq=NEW.caused_by_event_seq
 JOIN events terminal ON terminal.event_type='node_run.terminal' AND terminal.subject_id=old.node_run_id
 WHERE old.node_run_id=member.value AND member.type='text' AND old.flow_run_id=NEW.subject_id AND old.status='interrupted'
 AND epoch.ended_event_seq IS NOT NULL AND initiating.caused_by_event_seq=cut.event_seq AND terminal.caused_by_event_seq=cut.event_seq
 AND json_extract(terminal.payload_json,'$.status')='interrupted'
 AND EXISTS(SELECT 1 FROM json_each(cut.payload_json,'$.node_run_ids') sampled WHERE sampled.value=old.node_run_id)
 AND NOT ${nodeUserInterruptBoundarySql("old.node_run_id")}
 AND NOT EXISTS(SELECT 1 FROM node_results r WHERE r.node_run_id=old.node_run_id)))
 THEN RAISE(ABORT,'host reopen member requires its exact cut and exclusive unfinished attempt') END;
END;
CREATE TRIGGER events_validate_host_reopen_link BEFORE INSERT ON events
 WHEN NEW.event_type='node_run.attempt_linked' AND json_extract(NEW.payload_json,'$.kind')='host_reopen' BEGIN
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM node_runs fresh JOIN node_runs old ON old.node_run_id=json_extract(NEW.payload_json,'$.previous_node_run_id')
 JOIN flow_runs f ON f.flow_run_id=fresh.flow_run_id JOIN events pause ON pause.event_seq=NEW.caused_by_event_seq
 JOIN session_runtime_epochs epoch ON epoch.epoch_id=json_extract(pause.payload_json,'$.epoch_id')
 WHERE NEW.subject_kind='node_run' AND fresh.node_run_id=NEW.subject_id AND fresh.flow_run_id=old.flow_run_id
 AND fresh.graph_node_id=old.graph_node_id AND fresh.attempt=old.attempt+1 AND old.status='interrupted'
 AND fresh.status='ready' AND f.status='paused' AND fresh.ready_event_seq>pause.event_seq
 AND fresh.ready_event_seq>(SELECT MAX(opened_event_seq) FROM session_runtime_epochs)
 AND pause.event_type='flow_run.paused' AND pause.subject_id=f.flow_run_id AND json_extract(pause.payload_json,'$.reason')='host_reopen'
 AND EXISTS(SELECT 1 FROM json_each(pause.payload_json,'$.retry_node_run_ids') member WHERE member.value=old.node_run_id)
 AND NOT ${nodeUserInterruptBoundarySql("old.node_run_id")})
 THEN RAISE(ABORT,'host reopen successor requires its exact paused member and source epoch') END;
END;
`;


/** A stored provider reasoning item is part of the model response that produced it. */
export const REASONING_RESPONSE_ITEM_SQL = `AND NOT (item.item_kind = 'system' AND json_extract(item.json_body, '$.kind') = 'reasoning')`;
export const ADDITIONAL_INVARIANT_SQL = `${ATTEMPT_LINK_INVARIANT_SQL}
${FLOW_REOPEN_INVARIANT_SQL}

CREATE UNIQUE INDEX tool_invocations_one_source_item_idx
  ON tool_invocations(source_tool_call_item_id)
  WHERE source_tool_call_item_id IS NOT NULL;
CREATE UNIQUE INDEX tool_invocations_one_result_item_idx
  ON tool_invocations(result_item_id)
  WHERE result_item_id IS NOT NULL;
CREATE UNIQUE INDEX events_one_captain_retryable_per_turn_idx
  ON events(subject_id)
  WHERE event_type = 'turn.interrupted_retryable' AND subject_kind = 'turn';

CREATE TRIGGER commands_validate_parentless_ainode_after_insert
AFTER INSERT ON commands WHEN NEW.command_type = 'ainode.send_message'
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM conversations conversation
    LEFT JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
    WHERE conversation.conversation_id = NEW.target_conversation_id
      AND (
        actor.actor_kind IN ('teammate','nimbling')
        OR conversation.owner_discriminator = 'actor_default_ai_node'
        OR ${ORDINARY_AI_NODE_OWNER_SQL}
      )
  ) THEN RAISE(ABORT, 'AINode Command requires a Teammate or AINode Conversation target') END;
END;

CREATE TRIGGER commands_queueable_initial_state_before_insert
BEFORE INSERT ON commands
WHEN (
  NEW.command_type IN ('captain.send_message', 'graph.run', 'turn.steer', 'steer.retarget_as_queue')
  OR NEW.command_type = 'ainode.send_message'
) AND NEW.status <> 'queued'
BEGIN
  SELECT RAISE(ABORT, 'queueable Command must start queued');
END;

CREATE TRIGGER commands_fifo_and_time_before_update
BEFORE UPDATE ON commands
BEGIN
  SELECT CASE WHEN NEW.updated_at < OLD.updated_at
    THEN RAISE(ABORT, 'Command updated_at cannot move backward') END;
  SELECT CASE WHEN OLD.status = 'queued' AND NEW.status = 'applied'
    AND NEW.command_type IN ('captain.send_message','steer.retarget_as_queue','ainode.send_message') AND EXISTS (
      SELECT 1 FROM turns interrupted
      WHERE interrupted.conversation_id = NEW.target_conversation_id
        AND interrupted.status = 'interrupted'
        AND EXISTS (
          SELECT 1 FROM events retryable
          WHERE retryable.event_type = 'turn.interrupted_retryable'
            AND retryable.subject_kind = 'turn'
            AND retryable.subject_id = interrupted.turn_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM events retryable
          JOIN events retried ON retried.caused_by_event_seq = retryable.event_seq
          WHERE retryable.event_type = 'turn.interrupted_retryable'
            AND retryable.subject_kind = 'turn'
            AND retryable.subject_id = interrupted.turn_id
            AND retried.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')
            AND retried.subject_kind = 'turn'
            AND retried.subject_id = interrupted.turn_id
        )
    ) THEN RAISE(ABORT, 'A message waits for the unresolved interrupted chain') END;
END;

CREATE TRIGGER graphs_updated_at_before_update
BEFORE UPDATE ON graphs WHEN NEW.updated_at < OLD.updated_at
BEGIN SELECT RAISE(ABORT, 'Graph updated_at cannot move backward'); END;

CREATE TRIGGER actors_updated_at_before_update
BEFORE UPDATE ON actors WHEN NEW.updated_at < OLD.updated_at
BEGIN SELECT RAISE(ABORT, 'Actor updated_at cannot move backward'); END;

CREATE TRIGGER operations_initial_state_before_insert
BEFORE INSERT ON operations WHEN NEW.operation_status <> 'starting'
BEGIN SELECT RAISE(ABORT, 'Operation must start in starting state'); END;

CREATE TRIGGER operations_time_authority_before_update
BEFORE UPDATE ON operations
BEGIN
  SELECT CASE WHEN OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at
    THEN RAISE(ABORT, 'Operation started_at is immutable once set') END;
  SELECT CASE WHEN NEW.updated_at < OLD.updated_at
    THEN RAISE(ABORT, 'Operation updated_at cannot move backward') END;
END;

CREATE TRIGGER input_requests_initial_pending_before_insert
BEFORE INSERT ON input_requests WHEN NEW.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'InputRequest must start pending'); END;

CREATE TRIGGER node_results_reject_result_artifact_after_insert
AFTER INSERT ON node_results
WHEN NEW.value_kind IN ('text', 'json') AND EXISTS (
  SELECT 1 FROM artifact_links link
  WHERE link.node_result_id = NEW.node_result_id AND link.role = 'result'
)
BEGIN SELECT RAISE(ABORT, 'text or JSON NodeResult cannot have a result Artifact link'); END;

CREATE TRIGGER events_validate_captain_retry_after_insert
AFTER INSERT ON events
WHEN NEW.event_type IN ('turn.interrupted_retryable', 'turn.interrupted_retried')
BEGIN
  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND NOT EXISTS (
    SELECT 1 FROM turns source
    JOIN conversations conversation ON conversation.conversation_id = source.conversation_id
    JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
    WHERE source.turn_id = NEW.subject_id AND source.status = 'interrupted'
      AND ${namedAgentTurnSql("source", "actor")}
  ) THEN RAISE(ABORT, 'retryable Event requires an interrupted Turn of a named Agent') END;
  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retried' AND NOT EXISTS (
    SELECT 1 FROM events retryable
    JOIN turns child ON child.retry_of_turn_id = retryable.subject_id
    WHERE retryable.event_seq = NEW.caused_by_event_seq
      AND retryable.event_type = 'turn.interrupted_retryable'
      AND retryable.subject_kind = 'turn'
      AND retryable.subject_id = NEW.subject_id
      AND json_type(NEW.payload_json, '$.retry_turn_id') = 'text'
      AND child.turn_id = json_extract(NEW.payload_json, '$.retry_turn_id')
  ) THEN RAISE(ABORT, 'retried Event must resolve its exact source and one retry child') END;
END;

CREATE TRIGGER events_validate_captain_retry_chain_after_insert
AFTER INSERT ON events
WHEN NEW.event_type IN ('turn.interrupted_retryable', 'turn.interrupted_retried')
BEGIN
  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM turns source
    JOIN turns later ON later.conversation_id = source.conversation_id
    JOIN actors later_actor ON later_actor.actor_id = later.actor_id
    WHERE source.turn_id = NEW.subject_id AND later.turn_ordinal > source.turn_ordinal
      AND later.status = 'interrupted' AND ${namedAgentTurnSql("later", "later_actor")}
      AND NOT EXISTS (
        SELECT 1 FROM events later_retryable
        JOIN events later_retried
          ON later_retried.caused_by_event_seq = later_retryable.event_seq
        WHERE later_retryable.event_type = 'turn.interrupted_retryable'
          AND later_retryable.subject_kind = 'turn'
          AND later_retryable.subject_id = later.turn_id
          AND later_retried.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')
          AND later_retried.subject_kind = 'turn'
          AND later_retried.subject_id = later.turn_id
      )
  ) THEN RAISE(ABORT, 'retryable Event must name the latest unresolved interruption of a named Agent') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM model_calls call
    JOIN operations operation ON operation.operation_id = call.model_call_id
    WHERE call.turn_id = NEW.subject_id
      AND operation.operation_status NOT IN ('finished', 'crashed')
  ) THEN RAISE(ABORT, 'retryable Event requires settled Model closure') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM model_calls call
    JOIN operations operation ON operation.operation_id = call.model_call_id
    WHERE call.turn_id = NEW.subject_id AND operation.outcome = 'unknown'
      AND operation.operation_status <> 'crashed'
  ) THEN RAISE(ABORT, 'retryable Event permits only a crashed unknown Model boundary') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND (
    SELECT COUNT(*) FROM model_calls call
    JOIN operations operation ON operation.operation_id = call.model_call_id
    WHERE call.turn_id = NEW.subject_id AND operation.operation_status = 'crashed'
      AND operation.outcome = 'unknown'
  ) <> 1 THEN RAISE(ABORT, 'retryable Event requires exactly one unknown Model boundary') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM model_calls unknown_call
    JOIN operations unknown_operation
      ON unknown_operation.operation_id = unknown_call.model_call_id
    JOIN model_calls later_call ON later_call.turn_id = unknown_call.turn_id
      AND later_call.call_ordinal > unknown_call.call_ordinal
    WHERE unknown_call.turn_id = NEW.subject_id
      AND unknown_operation.operation_status = 'crashed'
      AND unknown_operation.outcome = 'unknown'
  ) THEN RAISE(ABORT, 'retryable Event requires the unknown Model boundary to be latest') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM tool_invocations tool
    JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
    LEFT JOIN model_calls source_call ON source_call.model_call_id = tool.source_model_call_id
    WHERE (source_call.turn_id = NEW.subject_id OR tool.direct_turn_id = NEW.subject_id)
      AND (operation.operation_status NOT IN ('finished', 'crashed')
        OR operation.outcome = 'unknown')
  ) THEN RAISE(ABORT, 'retryable Event requires settled Tool closure') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM shell_processes shell
    JOIN operations operation ON operation.operation_id = shell.process_ref
    JOIN tool_invocations origin
      ON origin.tool_invocation_id = shell.origin_tool_invocation_id
    LEFT JOIN model_calls source_call
      ON source_call.model_call_id = origin.source_model_call_id
    LEFT JOIN conversation_items origin_call
      ON origin_call.item_id = origin.source_tool_call_item_id
    WHERE (source_call.turn_id = NEW.subject_id OR origin.direct_turn_id = NEW.subject_id)
      AND NOT COALESCE(${shellBackgroundCallSql("origin_call", "origin")}, 0)
      AND (operation.operation_status NOT IN ('finished', 'crashed')
        OR operation.outcome = 'unknown')
  ) THEN RAISE(ABORT, 'retryable Event requires settled Shell closure') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM input_requests request
    JOIN tool_invocations tool ON tool.tool_invocation_id = request.input_request_id
    LEFT JOIN model_calls source_call ON source_call.model_call_id = tool.source_model_call_id
    WHERE (source_call.turn_id = NEW.subject_id OR tool.direct_turn_id = NEW.subject_id)
      AND request.status = 'pending'
  ) THEN RAISE(ABORT, 'retryable Event requires settled Input closure') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM agent_spawns spawn
    JOIN tool_invocations spawn_tool ON spawn_tool.tool_invocation_id = spawn.agent_spawn_id
    JOIN operations spawn_operation ON spawn_operation.operation_id = spawn.agent_spawn_id
    JOIN model_calls source_call ON source_call.model_call_id = spawn_tool.source_model_call_id
    JOIN turns child ON child.turn_id = spawn.child_turn_id
    WHERE source_call.turn_id = NEW.subject_id
      AND ((${agentSpawnForegroundSql("spawn")}
          AND child.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted'))
        OR spawn_operation.operation_status NOT IN ('finished', 'crashed')
        OR spawn_operation.outcome = 'unknown'
        OR spawn_tool.result_item_id IS NULL)
  ) THEN RAISE(ABORT, 'retryable Event requires settled Agent closure') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
    SELECT 1 FROM turns source
    JOIN typescript_executions execution ON execution.node_run_id = source.node_run_id
    JOIN operations operation ON operation.operation_id = execution.typescript_execution_id
    WHERE source.turn_id = NEW.subject_id
      AND (operation.operation_status NOT IN ('finished', 'crashed')
        OR operation.outcome = 'unknown')
  ) THEN RAISE(ABORT, 'retryable Event requires settled TypeScript closure') END;

  SELECT CASE WHEN NEW.event_type = 'turn.interrupted_retried' AND EXISTS (
    SELECT 1 FROM turns source
    JOIN turns later ON later.conversation_id = source.conversation_id
    JOIN actors later_actor ON later_actor.actor_id = later.actor_id
    WHERE source.turn_id = NEW.subject_id AND later.status = 'interrupted'
      AND ${namedAgentTurnSql("later", "later_actor")}
      AND later.turn_ordinal > source.turn_ordinal
      AND later.turn_id <> json_extract(NEW.payload_json, '$.retry_turn_id')
      AND NOT EXISTS (
        SELECT 1 FROM events later_retryable
        JOIN events later_retried
          ON later_retried.caused_by_event_seq = later_retryable.event_seq
        WHERE later_retryable.event_type = 'turn.interrupted_retryable'
          AND later_retryable.subject_kind = 'turn'
          AND later_retryable.subject_id = later.turn_id
          AND later_retried.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')
          AND later_retried.subject_kind = 'turn'
          AND later_retried.subject_id = later.turn_id
      )
  ) THEN RAISE(ABORT, 'retried Event cannot resolve an older interruption of a named Agent') END;
END;

CREATE TRIGGER events_validate_captain_retry_descendants_after_insert
AFTER INSERT ON events WHEN NEW.event_type = 'turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NULL AND EXISTS (
  SELECT 1 FROM turns source
  JOIN conversations conversation ON conversation.conversation_id = source.conversation_id
  JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
  WHERE source.turn_id = NEW.subject_id AND source.status = 'interrupted'
    AND ${namedAgentTurnSql("source", "actor")}
)
BEGIN
  WITH RECURSIVE turn_closure(turn_id, node_run_id) AS (
    SELECT turn_id, node_run_id FROM turns WHERE turn_id = NEW.subject_id
    UNION
    SELECT child.turn_id, child.node_run_id
    FROM turn_closure parent
    JOIN model_calls source_call ON source_call.turn_id = parent.turn_id
    JOIN tool_invocations spawn_tool
      ON spawn_tool.source_model_call_id = source_call.model_call_id
    JOIN agent_spawns spawn ON spawn.agent_spawn_id = spawn_tool.tool_invocation_id
      AND ${agentSpawnForegroundSql("spawn")}
    JOIN turns child ON child.turn_id = spawn.child_turn_id
  )
  SELECT CASE WHEN
    EXISTS (
      SELECT 1 FROM turns owner
      WHERE owner.turn_id IN (SELECT turn_id FROM turn_closure)
        AND owner.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
    )
    OR EXISTS (
      SELECT 1 FROM model_calls call
      JOIN operations operation ON operation.operation_id = call.model_call_id
      WHERE call.turn_id IN (SELECT turn_id FROM turn_closure)
        AND (operation.operation_status NOT IN ('finished', 'crashed')
          OR (operation.outcome = 'unknown' AND call.turn_id <> NEW.subject_id))
    )
    OR EXISTS (
      SELECT 1 FROM tool_invocations tool
      JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
      LEFT JOIN model_calls source_call ON source_call.model_call_id = tool.source_model_call_id
      WHERE (
        source_call.turn_id IN (SELECT turn_id FROM turn_closure)
        OR tool.direct_turn_id IN (SELECT turn_id FROM turn_closure)
        OR tool.direct_node_run_id IN (
          SELECT node_run_id FROM turn_closure WHERE node_run_id IS NOT NULL
        )
      ) AND (operation.operation_status NOT IN ('finished', 'crashed')
        OR operation.outcome = 'unknown')
    )
    OR EXISTS (
      SELECT 1 FROM shell_processes shell
      JOIN operations operation ON operation.operation_id = shell.process_ref
      JOIN tool_invocations origin
        ON origin.tool_invocation_id = shell.origin_tool_invocation_id
      LEFT JOIN model_calls source_call
        ON source_call.model_call_id = origin.source_model_call_id
      LEFT JOIN conversation_items origin_call
        ON origin_call.item_id = origin.source_tool_call_item_id
      WHERE (
        source_call.turn_id IN (SELECT turn_id FROM turn_closure)
        OR origin.direct_turn_id IN (SELECT turn_id FROM turn_closure)
      ) AND NOT COALESCE(${shellBackgroundCallSql("origin_call", "origin")}, 0)
      AND (operation.operation_status NOT IN ('finished', 'crashed')
        OR operation.outcome = 'unknown')
    )
    OR EXISTS (
      SELECT 1 FROM input_requests request
      JOIN tool_invocations tool ON tool.tool_invocation_id = request.input_request_id
      LEFT JOIN model_calls source_call ON source_call.model_call_id = tool.source_model_call_id
      WHERE request.status = 'pending' AND (
        source_call.turn_id IN (SELECT turn_id FROM turn_closure)
        OR tool.direct_turn_id IN (SELECT turn_id FROM turn_closure)
        OR tool.direct_node_run_id IN (
          SELECT node_run_id FROM turn_closure WHERE node_run_id IS NOT NULL
        )
      )
    )
    OR EXISTS (
      SELECT 1 FROM agent_spawns spawn
      JOIN tool_invocations spawn_tool
        ON spawn_tool.tool_invocation_id = spawn.agent_spawn_id
      JOIN operations spawn_operation ON spawn_operation.operation_id = spawn.agent_spawn_id
      JOIN model_calls source_call ON source_call.model_call_id = spawn_tool.source_model_call_id
      JOIN turns child ON child.turn_id = spawn.child_turn_id
      WHERE source_call.turn_id IN (SELECT turn_id FROM turn_closure)
        AND ((${agentSpawnForegroundSql("spawn")}
            AND child.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted'))
          OR spawn_operation.operation_status NOT IN ('finished', 'crashed')
          OR spawn_operation.outcome = 'unknown'
          OR spawn_tool.result_item_id IS NULL)
    )
    OR EXISTS (
      SELECT 1 FROM typescript_executions execution
      JOIN operations operation ON operation.operation_id = execution.typescript_execution_id
      WHERE execution.node_run_id IN (
        SELECT node_run_id FROM turn_closure WHERE node_run_id IS NOT NULL
      ) AND (operation.operation_status NOT IN ('finished', 'crashed')
        OR operation.outcome = 'unknown')
    )
  THEN RAISE(ABORT, 'retryable Event requires a settled descendant closure') END;
END;

CREATE TRIGGER commands_validate_fresh_effect_after_insert
AFTER INSERT ON commands WHEN NEW.status = 'applied'
BEGIN
  SELECT CASE WHEN NEW.command_type IN ('captain.send_message', 'ainode.send_message', 'steer.retarget_as_queue', 'turn.interrupt_and_run')
    AND NOT EXISTS (
      SELECT 1 FROM turns effect
      JOIN events ready ON ready.event_seq = effect.ready_event_seq
      WHERE effect.turn_id = NEW.applied_turn_id
        AND effect.conversation_id = NEW.target_conversation_id
        AND (effect.input_item_id = NEW.input_item_id OR (NEW.command_type='captain.send_message' AND NEW.captain_pending_choice='resume_with_report'
        AND effect.retry_of_turn_id=NEW.target_turn_id AND effect.input_item_id=(SELECT input_item_id FROM turns WHERE turn_id=NEW.target_turn_id)))
        AND effect.status = 'queued'
        AND ready.event_type = 'turn.ready' AND ready.subject_kind = 'turn'
        AND ready.subject_id = effect.turn_id
    ) THEN RAISE(ABORT, 'ordinary send must create a fresh queued Turn') END;

  SELECT CASE WHEN NEW.command_type = 'graph.run' AND NOT EXISTS (
    SELECT 1 FROM flow_runs effect
    WHERE effect.flow_run_id = NEW.applied_flow_run_id AND effect.status = 'queued'
  ) THEN RAISE(ABORT, 'graph.run must create a queued FlowRun') END;

  SELECT CASE WHEN NEW.command_type = 'flow.restart' AND NOT EXISTS (
    SELECT 1 FROM flow_runs effect
    WHERE effect.flow_run_id = NEW.applied_flow_run_id AND effect.status = 'queued'
  ) THEN RAISE(ABORT, 'Flow Restart must create a queued FlowRun') END;

  SELECT CASE WHEN (NEW.command_type = 'turn.retry_interrupted' OR (NEW.command_type='captain.send_message' AND NEW.captain_pending_choice='resume_with_report')) AND NOT EXISTS (
    SELECT 1 FROM turns fresh
    JOIN events ready ON ready.event_seq = fresh.ready_event_seq
    JOIN events retryable
      ON retryable.event_type = 'turn.interrupted_retryable'
     AND retryable.subject_kind = 'turn'
     AND retryable.subject_id = NEW.target_turn_id
    JOIN events retried ON retried.caused_by_event_seq = retryable.event_seq
    WHERE fresh.turn_id = NEW.applied_turn_id
      AND fresh.retry_of_turn_id = NEW.target_turn_id
      AND fresh.status = 'queued'
      AND ready.event_type = 'turn.ready' AND ready.subject_kind = 'turn'
      AND ready.subject_id = fresh.turn_id
      AND retried.event_type = 'turn.interrupted_retried'
      AND retried.subject_kind = 'turn' AND retried.subject_id = NEW.target_turn_id
      AND json_extract(retried.payload_json, '$.retry_turn_id') = fresh.turn_id
  ) THEN RAISE(ABORT, 'Captain retry requires its exact causal Events and queued Turn') END;
END;

CREATE TRIGGER commands_validate_fresh_effect_after_update
AFTER UPDATE OF status ON commands WHEN NEW.status = 'applied'
BEGIN
  SELECT CASE WHEN NEW.command_type IN ('captain.send_message', 'ainode.send_message', 'steer.retarget_as_queue', 'turn.interrupt_and_run')
    AND NOT EXISTS (
      SELECT 1 FROM turns effect
      JOIN events ready ON ready.event_seq = effect.ready_event_seq
      WHERE effect.turn_id = NEW.applied_turn_id
        AND effect.conversation_id = NEW.target_conversation_id
        AND (effect.input_item_id = NEW.input_item_id OR (NEW.command_type='captain.send_message' AND NEW.captain_pending_choice='resume_with_report'
        AND effect.retry_of_turn_id=NEW.target_turn_id AND effect.input_item_id=(SELECT input_item_id FROM turns WHERE turn_id=NEW.target_turn_id)))
        AND effect.status = 'queued'
        AND ready.event_type = 'turn.ready' AND ready.subject_kind = 'turn'
        AND ready.subject_id = effect.turn_id
    ) THEN RAISE(ABORT, 'ordinary send must create a fresh queued Turn') END;

  SELECT CASE WHEN NEW.command_type = 'graph.run' AND NOT EXISTS (
    SELECT 1 FROM flow_runs effect
    WHERE effect.flow_run_id = NEW.applied_flow_run_id AND effect.status = 'queued'
  ) THEN RAISE(ABORT, 'graph.run must create a queued FlowRun') END;

  SELECT CASE WHEN (NEW.command_type = 'turn.retry_interrupted' OR (NEW.command_type='captain.send_message' AND NEW.captain_pending_choice='resume_with_report')) AND NOT EXISTS (
    SELECT 1 FROM turns fresh
    JOIN events ready ON ready.event_seq = fresh.ready_event_seq
    JOIN events retryable
      ON retryable.event_type = 'turn.interrupted_retryable'
     AND retryable.subject_kind = 'turn'
     AND retryable.subject_id = NEW.target_turn_id
    JOIN events retried ON retried.caused_by_event_seq = retryable.event_seq
    WHERE fresh.turn_id = NEW.applied_turn_id
      AND fresh.retry_of_turn_id = NEW.target_turn_id
      AND fresh.status = 'queued'
      AND ready.event_type = 'turn.ready' AND ready.subject_kind = 'turn'
      AND ready.subject_id = fresh.turn_id
      AND retried.event_type = 'turn.interrupted_retried'
      AND retried.subject_kind = 'turn' AND retried.subject_id = NEW.target_turn_id
      AND json_extract(retried.payload_json, '$.retry_turn_id') = fresh.turn_id
  ) THEN RAISE(ABORT, 'Captain retry requires its exact causal Events and queued Turn') END;
END;

CREATE TRIGGER node_runs_ready_pointer_before_update
BEFORE UPDATE ON node_runs
BEGIN
  SELECT CASE WHEN OLD.status IN ('pending', 'waiting_input', 'waiting_agent', 'waiting_tool')
    AND NEW.status = 'ready' AND NEW.ready_event_seq IS OLD.ready_event_seq
    THEN RAISE(ABORT, 'Node wake requires a fresh ready Event') END;
  SELECT CASE WHEN NOT (
    OLD.status IN ('pending', 'waiting_input', 'waiting_agent', 'waiting_tool')
    AND NEW.status = 'ready'
  ) AND NEW.ready_event_seq IS NOT OLD.ready_event_seq
    THEN RAISE(ABORT, 'Node ready pointer changes only on a wake edge') END;
END;

CREATE TRIGGER turns_ready_pointer_before_update
BEFORE UPDATE ON turns
BEGIN
  SELECT CASE WHEN OLD.status IN ('waiting_input', 'waiting_agent', 'waiting_tool', 'paused')
    AND NEW.status = 'queued' AND NEW.ready_event_seq IS OLD.ready_event_seq
    AND NOT (OLD.status='waiting_tool' AND EXISTS (
      SELECT 1 FROM events continued JOIN events paused ON paused.event_seq=continued.caused_by_event_seq
      JOIN commands command ON command.command_id=paused.subject_id
      WHERE continued.subject_kind='turn' AND continued.subject_id=NEW.turn_id
        AND continued.event_type='turn.continued' AND json_extract(continued.payload_json,'$.status')='queued'
        AND paused.subject_kind='command' AND paused.event_type='command.applied'
        AND command.command_type='session.pause' AND command.status='applied'
        AND paused.event_seq>(SELECT MAX(waiting.event_seq) FROM events waiting
          WHERE waiting.subject_kind='turn' AND waiting.subject_id=NEW.turn_id AND waiting.event_type='turn.waiting')
    ))
    THEN RAISE(ABORT, 'Turn wake requires a fresh ready Event') END;
  SELECT CASE WHEN NOT (
    OLD.status IN ('waiting_input', 'waiting_agent', 'waiting_tool', 'paused')
    AND NEW.status = 'queued'
  ) AND NEW.ready_event_seq IS NOT OLD.ready_event_seq
    THEN RAISE(ABORT, 'Turn ready pointer changes only on a wake edge') END;
END;

CREATE TRIGGER model_calls_validate_order_after_insert
AFTER INSERT ON model_calls WHEN NEW.response_first_item_id IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM turns owner
    JOIN conversation_items first_item ON first_item.item_id = NEW.response_first_item_id
    JOIN conversation_items last_item ON last_item.item_id = NEW.response_last_item_id
    JOIN conversation_items item
      ON item.conversation_id = owner.conversation_id
     AND item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
    WHERE owner.turn_id = NEW.turn_id
      AND item.item_kind NOT IN ('assistant_output', 'tool_call')
      ${REASONING_RESPONSE_ITEM_SQL}
  ) THEN RAISE(ABORT, 'ModelCall range contains a non-response Item kind') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM model_calls other
    JOIN conversation_items first_item ON first_item.item_id = NEW.response_first_item_id
    JOIN conversation_items last_item ON last_item.item_id = NEW.response_last_item_id
    JOIN conversation_items other_first ON other_first.item_id = other.response_first_item_id
    JOIN conversation_items other_last ON other_last.item_id = other.response_last_item_id
    WHERE other.turn_id = NEW.turn_id AND other.model_call_id <> NEW.model_call_id
      AND NOT (
        (other.call_ordinal < NEW.call_ordinal
          AND other_last.item_ordinal < first_item.item_ordinal)
        OR (other.call_ordinal > NEW.call_ordinal
          AND last_item.item_ordinal < other_first.item_ordinal)
      )
  ) THEN RAISE(ABORT, 'ModelCall response ranges overlap or invert call order') END;
END;

CREATE TRIGGER model_calls_validate_order_after_update
AFTER UPDATE OF response_first_item_id, response_last_item_id ON model_calls
WHEN NEW.response_first_item_id IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM turns owner
    JOIN conversation_items first_item ON first_item.item_id = NEW.response_first_item_id
    JOIN conversation_items last_item ON last_item.item_id = NEW.response_last_item_id
    JOIN conversation_items item
      ON item.conversation_id = owner.conversation_id
     AND item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
    WHERE owner.turn_id = NEW.turn_id
      AND item.item_kind NOT IN ('assistant_output', 'tool_call')
      ${REASONING_RESPONSE_ITEM_SQL}
  ) THEN RAISE(ABORT, 'ModelCall range contains a non-response Item kind') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM model_calls other
    JOIN conversation_items first_item ON first_item.item_id = NEW.response_first_item_id
    JOIN conversation_items last_item ON last_item.item_id = NEW.response_last_item_id
    JOIN conversation_items other_first ON other_first.item_id = other.response_first_item_id
    JOIN conversation_items other_last ON other_last.item_id = other.response_last_item_id
    WHERE other.turn_id = NEW.turn_id AND other.model_call_id <> NEW.model_call_id
      AND NOT (
        (other.call_ordinal < NEW.call_ordinal
          AND other_last.item_ordinal < first_item.item_ordinal)
        OR (other.call_ordinal > NEW.call_ordinal
          AND last_item.item_ordinal < other_first.item_ordinal)
      )
  ) THEN RAISE(ABORT, 'ModelCall response ranges overlap or invert call order') END;
END;

CREATE TRIGGER model_calls_dispatch_fence_before_insert
BEFORE INSERT ON model_calls
WHEN NOT EXISTS (
  SELECT 1 FROM turns owner
  LEFT JOIN node_runs node ON node.node_run_id = owner.node_run_id
  LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
  WHERE owner.turn_id = NEW.turn_id AND owner.status = 'running'
    AND (owner.node_run_id IS NULL OR (
      node.status = 'running'
      AND flow.status IN ('running', 'waiting_input', 'waiting_agent', 'waiting_tool')
    ))
)
BEGIN SELECT RAISE(ABORT, 'ModelCall admission requires a runnable Turn ancestry'); END;

CREATE TRIGGER tool_invocations_dispatch_fence_before_insert
BEFORE INSERT ON tool_invocations
WHEN NOT (
  (NEW.source_model_call_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM model_calls source
    JOIN turns owner ON owner.turn_id = source.turn_id
    LEFT JOIN node_runs node ON node.node_run_id = owner.node_run_id
    LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
    WHERE source.model_call_id = NEW.source_model_call_id AND owner.status = 'running'
      AND (owner.node_run_id IS NULL OR (
        node.status = 'running'
        AND flow.status IN ('running', 'waiting_input', 'waiting_agent', 'waiting_tool')
      ))
  ))
  OR (NEW.direct_turn_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM turns owner
    LEFT JOIN node_runs node ON node.node_run_id = owner.node_run_id
    LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
    WHERE owner.turn_id = NEW.direct_turn_id AND owner.status = 'running'
      AND (owner.node_run_id IS NULL OR (
        node.status = 'running'
        AND flow.status IN ('running', 'waiting_input', 'waiting_agent', 'waiting_tool')
      ))
  ))
  OR (NEW.direct_node_run_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM node_runs owner JOIN flow_runs flow ON flow.flow_run_id = owner.flow_run_id
    WHERE owner.node_run_id = NEW.direct_node_run_id AND owner.status = 'running'
      AND flow.status IN ('running', 'waiting_input', 'waiting_agent', 'waiting_tool')
  ))
)
BEGIN SELECT RAISE(ABORT, 'ToolInvocation admission requires a runnable owner ancestry'); END;

CREATE TRIGGER typescript_dispatch_fence_before_insert
BEFORE INSERT ON typescript_executions
WHEN NOT EXISTS (
  SELECT 1 FROM node_runs owner JOIN flow_runs flow ON flow.flow_run_id = owner.flow_run_id
  WHERE owner.node_run_id = NEW.node_run_id AND owner.status = 'running'
    AND flow.status IN ('running', 'waiting_input', 'waiting_agent', 'waiting_tool')
)
BEGIN SELECT RAISE(ABORT, 'TypeScript admission requires a runnable Node ancestry'); END;

CREATE TRIGGER conversation_items_ancestry_fence_before_insert
BEFORE INSERT ON conversation_items
WHEN NEW.producer_turn_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM turns producer
  LEFT JOIN node_runs node ON node.node_run_id = producer.node_run_id
  LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
  WHERE producer.turn_id = NEW.producer_turn_id
    AND producer.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
    AND (producer.node_run_id IS NULL OR (
      node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
      AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
    ))
)
BEGIN SELECT RAISE(ABORT, 'ConversationItem producer ancestry is terminal'); END;

CREATE TRIGGER artifact_links_item_ancestry_before_insert
BEFORE INSERT ON artifact_links
WHEN NEW.conversation_item_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM conversation_items item WHERE item.item_id = NEW.conversation_item_id
    AND item.producer_turn_id IS NOT NULL
) AND NOT EXISTS (
  SELECT 1 FROM conversation_items item
  JOIN turns producer ON producer.turn_id = item.producer_turn_id
  LEFT JOIN node_runs node ON node.node_run_id = producer.node_run_id
  LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
  WHERE item.item_id = NEW.conversation_item_id
    AND producer.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
    AND (producer.node_run_id IS NULL OR (
      node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
      AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
    ))
)
BEGIN SELECT RAISE(ABORT, 'ConversationItem Artifact link ancestry is terminal'); END;

CREATE TRIGGER model_calls_require_empty_result_before_insert
BEFORE INSERT ON model_calls
WHEN NEW.response_first_item_id IS NOT NULL OR NEW.response_last_item_id IS NOT NULL
  OR NEW.usage_json IS NOT NULL OR NEW.stop_reason IS NOT NULL OR NEW.error_json IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'ModelCall child must start without terminal result fields'); END;

CREATE TRIGGER tool_invocations_require_empty_result_before_insert
BEFORE INSERT ON tool_invocations
WHEN NEW.result_item_id IS NOT NULL OR NEW.result_json IS NOT NULL OR NEW.error_json IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'ToolInvocation child must start without terminal result fields'); END;

CREATE TRIGGER typescript_require_empty_result_before_insert
BEFORE INSERT ON typescript_executions
WHEN NEW.result_json IS NOT NULL OR NEW.diagnostics_json IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'TypeScript child must start without terminal result fields'); END;

CREATE TRIGGER typescript_result_write_once_before_update
BEFORE UPDATE ON typescript_executions
WHEN (OLD.result_json IS NOT NULL AND NEW.result_json IS NOT OLD.result_json)
  OR (OLD.diagnostics_json IS NOT NULL AND NEW.diagnostics_json IS NOT OLD.diagnostics_json)
BEGIN SELECT RAISE(ABORT, 'TypeScript result and diagnostics are write-once'); END;

CREATE TRIGGER shell_processes_require_empty_result_before_insert
BEFORE INSERT ON shell_processes
WHEN NEW.readiness_json IS NOT NULL OR NEW.exit_code IS NOT NULL OR NEW.signal IS NOT NULL
  OR NEW.timed_out IS NOT NULL OR NEW.stdout_bytes <> 0 OR NEW.stderr_bytes <> 0
  OR NEW.stdout_truncated <> 0 OR NEW.stderr_truncated <> 0
  OR NEW.stdout_tail IS NOT NULL OR NEW.stderr_tail IS NOT NULL
  OR NEW.diagnostics_json IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Shell child must start without process result fields'); END;

CREATE TRIGGER shell_processes_validate_launcher_after_insert
AFTER INSERT ON shell_processes
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tool_invocations launcher
    JOIN operations launcher_operation
      ON launcher_operation.operation_id = launcher.tool_invocation_id
    LEFT JOIN conversation_items result_item ON result_item.item_id = launcher.result_item_id
    WHERE launcher.tool_invocation_id = NEW.origin_tool_invocation_id
      AND launcher.tool_id = 'tool:shell.exec'
      AND launcher_operation.operation_status = 'finished'
      AND launcher_operation.outcome = 'success'
      AND (
        (launcher.source_model_call_id IS NULL
          AND json_extract(launcher.result_json, '$.process_ref') = NEW.process_ref)
		OR (launcher.source_model_call_id IS NOT NULL
		  AND json_extract(
		    result_item.json_body,
		    '$.payload.structured.process_ref'
		  ) = NEW.process_ref)
	  )
  ) THEN RAISE(ABORT, 'ShellProcess requires its successful exact shell launcher') END;
END;

CREATE TRIGGER shell_processes_monotonic_before_update
BEFORE UPDATE ON shell_processes
BEGIN
  SELECT CASE WHEN NEW.stdout_bytes < OLD.stdout_bytes OR NEW.stderr_bytes < OLD.stderr_bytes
    OR NEW.stdout_truncated < OLD.stdout_truncated
    OR NEW.stderr_truncated < OLD.stderr_truncated
    THEN RAISE(ABORT, 'Shell counters and truncation flags are monotonic') END;
  SELECT CASE WHEN (
    OLD.exit_code IS NOT NULL OR OLD.signal IS NOT NULL OR OLD.timed_out IS NOT NULL
    OR OLD.diagnostics_json IS NOT NULL
  ) AND (
    NEW.exit_code IS NOT OLD.exit_code OR NEW.signal IS NOT OLD.signal
    OR NEW.timed_out IS NOT OLD.timed_out
    OR NEW.diagnostics_json IS NOT OLD.diagnostics_json
  ) THEN RAISE(ABORT, 'Shell terminal process fields are write-once') END;
END;

CREATE TRIGGER agent_spawns_validate_round_after_insert
AFTER INSERT ON agent_spawns
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tool_invocations spawn_tool
    JOIN operations spawn_operation
      ON spawn_operation.operation_id = spawn_tool.tool_invocation_id
    JOIN model_calls source_call ON source_call.model_call_id = spawn_tool.source_model_call_id
    JOIN turns parent_turn ON parent_turn.turn_id = source_call.turn_id
    JOIN actors parent_actor ON parent_actor.actor_id = parent_turn.actor_id
    JOIN turns child_turn ON child_turn.turn_id = NEW.child_turn_id
    JOIN actors child_actor ON child_actor.actor_id = child_turn.actor_id
    LEFT JOIN node_runs parent_node ON parent_node.node_run_id = parent_turn.node_run_id
    LEFT JOIN flow_runs parent_flow ON parent_flow.flow_run_id = parent_node.flow_run_id
    WHERE spawn_tool.tool_invocation_id = NEW.agent_spawn_id
      AND spawn_tool.tool_id = 'tool:agent.spawn'
      AND spawn_operation.operation_status IN ('starting', 'running')
		AND parent_actor.actor_kind IN ('captain', 'ordinary', 'teammate')
      AND parent_turn.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND (parent_turn.node_run_id IS NULL OR (
        parent_node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
        AND parent_flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
      ))
      AND child_actor.actor_id <> parent_actor.actor_id
      AND (child_actor.parent_actor_id = parent_actor.actor_id OR child_actor.actor_kind = 'teammate')
      AND child_turn.parent_turn_id = parent_turn.turn_id
      AND child_turn.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
  ) THEN RAISE(ABORT, 'AgentSpawn requires an exclusive real parent and nonterminal round') END;

  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM agent_spawns prior
    JOIN turns prior_child ON prior_child.turn_id = prior.child_turn_id
    JOIN turns current_child ON current_child.turn_id = NEW.child_turn_id
    JOIN operations prior_operation ON prior_operation.operation_id = prior.agent_spawn_id
    JOIN actors child_actor ON child_actor.actor_id = current_child.actor_id
    WHERE prior.agent_spawn_id <> NEW.agent_spawn_id
      AND prior_child.actor_id = current_child.actor_id
      AND child_actor.actor_kind <> 'teammate'
      AND (prior_child.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
        OR prior_operation.operation_status NOT IN ('finished', 'crashed'))
  ) THEN RAISE(ABORT, 'Agent child is busy in a prior round') END;

  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM agent_spawns prior
    JOIN turns prior_child ON prior_child.turn_id = prior.child_turn_id
    JOIN turns current_child ON current_child.turn_id = NEW.child_turn_id
    JOIN tool_invocations prior_tool ON prior_tool.tool_invocation_id = prior.agent_spawn_id
    JOIN model_calls prior_call ON prior_call.model_call_id = prior_tool.source_model_call_id
    JOIN turns prior_parent ON prior_parent.turn_id = prior_call.turn_id
    JOIN tool_invocations current_tool ON current_tool.tool_invocation_id = NEW.agent_spawn_id
    JOIN model_calls current_call ON current_call.model_call_id = current_tool.source_model_call_id
    JOIN turns current_parent ON current_parent.turn_id = current_call.turn_id
    JOIN actors child_actor ON child_actor.actor_id = current_child.actor_id
    WHERE prior.agent_spawn_id <> NEW.agent_spawn_id
      AND prior_child.actor_id = current_child.actor_id
      AND child_actor.actor_kind <> 'teammate'
      AND NOT (
        prior_parent.conversation_id = current_parent.conversation_id
        AND (prior_parent.turn_ordinal < current_parent.turn_ordinal
          OR (prior_parent.turn_id = current_parent.turn_id
            AND prior_call.call_ordinal < current_call.call_ordinal))
      )
  ) THEN RAISE(ABORT, 'Agent child may be addressed only by a later owning-parent round') END;
END;

CREATE TRIGGER agent_spawns_require_fresh_child_after_insert
AFTER INSERT ON agent_spawns
WHEN NOT EXISTS (
  SELECT 1 FROM turns child
  JOIN events ready ON ready.event_seq = child.ready_event_seq
  WHERE child.turn_id = NEW.child_turn_id AND child.status = 'queued'
    AND ready.event_type = 'turn.ready' AND ready.subject_kind = 'turn'
    AND ready.subject_id = child.turn_id
)
BEGIN SELECT RAISE(ABORT, 'AgentSpawn child must be a fresh queued Turn'); END;

CREATE TRIGGER operations_validate_model_tool_error_after_update
AFTER UPDATE OF operation_status, outcome, terminal_at ON operations
WHEN NEW.operation_kind = 'tool' AND NEW.operation_status = 'finished'
  AND NEW.outcome IN ('failure', 'denied', 'invalid')
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM tool_invocations tool
    JOIN conversation_items result ON result.item_id = tool.result_item_id
    WHERE tool.tool_invocation_id = NEW.operation_id
      AND tool.source_model_call_id IS NOT NULL
	  AND (
		result.text_body IS NOT NULL OR result.json_body IS NULL
		OR json_type(result.json_body, '$.error') IS NOT 'object'
		OR json(json_extract(result.json_body, '$.error')) <> json(tool.error_json)
	  )
	) THEN RAISE(ABORT, 'model Tool failure result must carry exact error_json') END;
END;
`;
