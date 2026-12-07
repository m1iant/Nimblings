import { queuedChatParentSql } from "../../agents/directChatParent";
import { namedAgentTurnSql } from "../../conversations/namedAgentTurn";
import { ORDINARY_AI_NODE_OWNER_SQL } from "../ordinaryAINodeOwnerSql";

/**
 * The triggers on `commands`: history is never deleted, who a Command may target, and what each applied Command's effect must be. Part
 * of the fresh schema text at the position the commands table's triggers have always had; split out of schema.ts only for size.
 */
export const COMMAND_TRIGGER_SQL = `CREATE TRIGGER commands_no_delete BEFORE DELETE ON commands
BEGIN SELECT RAISE(ABORT, 'Command history cannot be deleted'); END;

CREATE TRIGGER commands_validate_owner_after_insert
AFTER INSERT ON commands
BEGIN
  SELECT CASE WHEN NEW.input_item_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM conversation_items item
    WHERE item.item_id = NEW.input_item_id
      AND item.conversation_id = NEW.target_conversation_id
      AND item.item_kind = 'user_input' AND item.producer_turn_id IS NULL
  ) THEN RAISE(ABORT, 'send Command input must be an unproduced Item in its target Conversation') END;
  SELECT CASE WHEN NEW.command_type = 'captain.send_message' AND NOT EXISTS (
    SELECT 1 FROM conversations conversation
    JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
    WHERE conversation.conversation_id = NEW.target_conversation_id
      AND actor.actor_kind = 'captain'
  ) THEN RAISE(ABORT, 'captain.send_message requires a Captain Conversation') END;
  SELECT CASE WHEN NEW.command_type = 'ainode.send_message' AND NOT EXISTS (
    SELECT 1 FROM conversations conversation
    LEFT JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
    WHERE conversation.conversation_id = NEW.target_conversation_id
      AND (
        actor.actor_kind IN ('teammate','nimbling')
        OR conversation.owner_discriminator = 'actor_default_ai_node'
        OR ${ORDINARY_AI_NODE_OWNER_SQL}
      )
  ) THEN RAISE(ABORT, 'ainode.send_message requires a Teammate, Nimbling or Default-AINode Conversation') END;
  SELECT CASE WHEN NEW.target_turn_id IS NOT NULL AND NEW.command_type NOT IN ('turn.steer','steer.cancel','steer.retarget_as_queue','turn.interrupt_and_run','queue.item.run_now','conversation.interrupt') AND NOT EXISTS (
    SELECT 1 FROM turns turn_row
    JOIN conversations conversation ON conversation.conversation_id = turn_row.conversation_id
    JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
    WHERE turn_row.turn_id = NEW.target_turn_id
      AND turn_row.conversation_id = NEW.target_conversation_id
      AND (actor.actor_kind = 'captain'
        OR (NEW.command_type IN ('turn.retry_interrupted','turn.abandon_interrupted') AND ${namedAgentTurnSql("turn_row", "actor")}))
  ) THEN RAISE(ABORT, 'Turn control must target a Captain Turn in the named Conversation (Resume: also a Teammate or Nimbling direct chat Turn)') END;
  SELECT CASE WHEN NEW.command_type = 'conversation.interrupt' AND NEW.target_turn_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM turns turn_row
    WHERE turn_row.turn_id = NEW.target_turn_id
      AND turn_row.conversation_id = NEW.target_conversation_id
  ) THEN RAISE(ABORT, 'Conversation interrupt must target a Turn in the named Conversation') END;
END;

CREATE TRIGGER commands_validate_effect_after_insert
AFTER INSERT ON commands WHEN NEW.status = 'applied'
BEGIN
  SELECT CASE WHEN NEW.command_type = 'reminder.cancel' AND NOT EXISTS (
    SELECT 1 FROM reminders m WHERE m.reminder_id=NEW.target_reminder_id
      AND m.conversation_id=NEW.target_conversation_id AND m.outcome='cancelled'
      AND m.cancelled_by_command_id=NEW.command_id
  ) THEN RAISE(ABORT, 'Reminder Cancel must cancel its exact reminder') END;
  SELECT CASE WHEN NEW.command_type IN ('captain.send_message', 'ainode.send_message', 'steer.retarget_as_queue', 'turn.interrupt_and_run')
    AND NOT EXISTS (
      SELECT 1 FROM turns effect
      WHERE effect.turn_id = NEW.applied_turn_id
        AND effect.conversation_id = NEW.target_conversation_id
        AND (effect.input_item_id = NEW.input_item_id OR (NEW.command_type='captain.send_message' AND NEW.captain_pending_choice='resume_with_report'
        AND effect.retry_of_turn_id=NEW.target_turn_id AND effect.input_item_id=(SELECT input_item_id FROM turns WHERE turn_id=NEW.target_turn_id)))
        AND effect.parent_turn_id IS ${queuedChatParentSql("effect.conversation_id", "effect.actor_id")}
    ) THEN RAISE(ABORT, 'send Command effect does not match its Item and Conversation') END;

  SELECT CASE WHEN NEW.command_type = 'graph.run' AND NOT EXISTS (
    SELECT 1 FROM flow_runs effect
    JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id = effect.graph_snapshot_id
    JOIN graphs graph_row ON graph_row.graph_id = NEW.target_graph_id
    WHERE effect.flow_run_id = NEW.applied_flow_run_id
      AND snapshot.graph_id = NEW.target_graph_id
      AND (
        (NEW.target_graph_snapshot_id IS NULL AND effect.graph_snapshot_id = graph_row.selected_snapshot_id)
        OR effect.graph_snapshot_id = NEW.target_graph_snapshot_id
      )
      AND effect.continued_from_node_run_id IS NEW.continue_from_node_run_id
  ) THEN RAISE(ABORT, 'FlowRun effect does not match its selected or exact Snapshot') END;

  SELECT CASE WHEN (NEW.command_type = 'turn.retry_interrupted' OR (NEW.command_type='captain.send_message' AND NEW.captain_pending_choice='resume_with_report')) AND NOT EXISTS (
    SELECT 1 FROM turns fresh JOIN turns source ON source.turn_id = NEW.target_turn_id
    WHERE fresh.turn_id = NEW.applied_turn_id
      AND fresh.retry_of_turn_id = source.turn_id
      AND source.status = 'interrupted'
      AND fresh.conversation_id = source.conversation_id
      AND fresh.input_item_id = source.input_item_id
      AND fresh.actor_id IS source.actor_id
      AND fresh.actor_discriminator IS source.actor_discriminator
      AND fresh.parent_turn_id IS source.parent_turn_id
  ) THEN RAISE(ABORT, 'Retry effect does not match its interrupted Turn') END;


  SELECT CASE WHEN NEW.command_type = 'flow.restart' AND NOT EXISTS (
    SELECT 1 FROM flow_runs source JOIN flow_runs fresh
      ON fresh.flow_run_id = NEW.applied_flow_run_id
    WHERE source.flow_run_id = NEW.target_flow_run_id
      AND fresh.graph_snapshot_id = source.graph_snapshot_id
      AND fresh.flow_run_id <> source.flow_run_id
      AND source.status IN ('failed', 'interrupted', 'cancelled')
  ) THEN RAISE(ABORT, 'Flow Restart must create a distinct FlowRun on the source Snapshot') END;
END;
CREATE TRIGGER commands_validate_control_effect_after_insert
AFTER INSERT ON commands WHEN NEW.status = 'applied'
BEGIN
  SELECT CASE WHEN NEW.command_type = 'input.answer' AND NOT EXISTS (
    SELECT 1 FROM input_requests request
    JOIN tool_invocations tool ON tool.tool_invocation_id = request.input_request_id
    JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
    LEFT JOIN conversation_items result_item ON result_item.item_id = tool.result_item_id
    WHERE request.input_request_id = NEW.target_input_request_id
      AND request.status = 'answered'
      AND operation.operation_status = 'finished' AND operation.outcome = 'success'
      AND (
		(tool.source_model_call_id IS NOT NULL
		  AND result_item.text_body IS NULL AND result_item.json_body IS NOT NULL
		  AND json_valid(result_item.json_body)
		  AND json_extract(result_item.json_body, '$.tool_invocation_id') = tool.tool_invocation_id
		  AND json_extract(result_item.json_body, '$.ok') = 1
		  AND json_extract(result_item.json_body, '$.payload_kind') = 'tool_result'
		  AND json_extract(result_item.json_body, '$.render_profile') = 'toolResult'
		  AND json_type(result_item.json_body, '$.error') = 'null'
		  AND json_extract(result_item.json_body, '$.payload.codec') = 'inputAnswer'
		  AND json_type(result_item.json_body, '$.payload.answer_json') = 'text'
		  AND CAST(json_extract(result_item.json_body, '$.payload.answer_json') AS BLOB)
		    = CAST(NEW.answer_json AS BLOB))
        OR (tool.source_model_call_id IS NULL AND tool.result_json IS NOT NULL
          AND CAST(tool.result_json AS BLOB) = CAST(NEW.answer_json AS BLOB))
      )
  ) THEN RAISE(ABORT, 'Input answer must match its byte-exact successful Tool result') END;
  SELECT CASE WHEN NEW.command_type = 'turn.pause' AND NOT EXISTS (
    SELECT 1 FROM turns target WHERE target.turn_id = NEW.target_turn_id
      AND target.status IN ('pausing', 'paused')
  ) THEN RAISE(ABORT, 'Turn Pause must leave its target pausing or paused') END;
	  SELECT CASE WHEN NEW.command_type = 'turn.continue' AND NOT EXISTS (
	    SELECT 1 FROM turns target WHERE target.turn_id = NEW.target_turn_id
	      AND target.status IN ('queued', 'waiting_input', 'waiting_agent', 'waiting_tool')
  ) THEN RAISE(ABORT, 'Turn Continue must leave the paused state') END;
  SELECT CASE WHEN NEW.command_type = 'conversation.interrupt' AND NOT EXISTS (
    SELECT 1 FROM turns target
    LEFT JOIN node_runs node ON node.node_run_id = target.node_run_id
    LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
    WHERE target.turn_id = NEW.target_turn_id
      AND (target.status IN ('pausing', 'paused', 'interrupted') OR flow.status IN ('pausing', 'paused'))
  ) THEN RAISE(ABORT, 'Conversation interrupt must leave its Turn pausing, paused or interrupted, or its Flow pausing or paused') END;
  SELECT CASE WHEN NEW.command_type = 'flow.pause' AND NOT EXISTS (
    SELECT 1 FROM flow_runs target WHERE target.flow_run_id = NEW.target_flow_run_id
      AND target.status IN ('pausing', 'paused')
  ) THEN RAISE(ABORT, 'Flow Pause must leave its target pausing or paused') END;
  SELECT CASE WHEN NEW.command_type = 'flow.continue' AND NOT EXISTS (
    SELECT 1 FROM flow_runs target WHERE target.flow_run_id = NEW.target_flow_run_id
      AND target.status IN ('queued', 'running', 'waiting_input', 'waiting_agent', 'waiting_tool')
  ) THEN RAISE(ABORT, 'Flow Continue must leave the paused state') END;
  SELECT CASE WHEN NEW.command_type = 'flow.stop' AND NOT EXISTS (
    SELECT 1 FROM flow_runs target WHERE target.flow_run_id = NEW.target_flow_run_id
      AND target.status = 'cancelled'
  ) THEN RAISE(ABORT, 'Flow Stop must terminally fence its target') END;
END;
CREATE TRIGGER commands_validate_effect_after_update
AFTER UPDATE OF status ON commands WHEN NEW.status = 'applied'
BEGIN
  SELECT CASE WHEN NEW.command_type = 'reminder.cancel' AND NOT EXISTS (
    SELECT 1 FROM reminders m WHERE m.reminder_id=NEW.target_reminder_id
      AND m.conversation_id=NEW.target_conversation_id AND m.outcome='cancelled'
      AND m.cancelled_by_command_id=NEW.command_id
  ) THEN RAISE(ABORT, 'Reminder Cancel must cancel its exact reminder') END;
  SELECT CASE WHEN NEW.command_type IN ('captain.send_message', 'ainode.send_message', 'steer.retarget_as_queue', 'turn.interrupt_and_run')
    AND NOT EXISTS (
      SELECT 1 FROM turns effect
      WHERE effect.turn_id = NEW.applied_turn_id
        AND effect.conversation_id = NEW.target_conversation_id
        AND (effect.input_item_id = NEW.input_item_id OR (NEW.command_type='captain.send_message' AND NEW.captain_pending_choice='resume_with_report'
        AND effect.retry_of_turn_id=NEW.target_turn_id AND effect.input_item_id=(SELECT input_item_id FROM turns WHERE turn_id=NEW.target_turn_id)))
    ) THEN RAISE(ABORT, 'send Command effect does not match its Item and Conversation') END;
  SELECT CASE WHEN NEW.command_type = 'graph.run' AND NOT EXISTS (
    SELECT 1 FROM flow_runs effect
    JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id = effect.graph_snapshot_id
    JOIN graphs graph_row ON graph_row.graph_id = NEW.target_graph_id
    WHERE effect.flow_run_id = NEW.applied_flow_run_id
      AND snapshot.graph_id = NEW.target_graph_id
      AND ((NEW.target_graph_snapshot_id IS NULL AND effect.graph_snapshot_id = graph_row.selected_snapshot_id)
        OR effect.graph_snapshot_id = NEW.target_graph_snapshot_id)
      AND effect.continued_from_node_run_id IS NEW.continue_from_node_run_id
  ) THEN RAISE(ABORT, 'FlowRun effect does not match its selected or exact Snapshot') END;
  SELECT CASE WHEN (NEW.command_type = 'turn.retry_interrupted' OR (NEW.command_type='captain.send_message' AND NEW.captain_pending_choice='resume_with_report')) AND NOT EXISTS (
    SELECT 1 FROM turns fresh JOIN turns source ON source.turn_id = NEW.target_turn_id
    WHERE fresh.turn_id = NEW.applied_turn_id AND fresh.retry_of_turn_id = source.turn_id
      AND source.status = 'interrupted' AND fresh.conversation_id = source.conversation_id
      AND fresh.input_item_id = source.input_item_id
  ) THEN RAISE(ABORT, 'Retry effect does not match its interrupted Turn') END;
END;
`;
