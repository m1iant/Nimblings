import { flowRunTerminalDeliveryCountsSql } from "../../notices/captainFlowTerminalEffectiveSql";
import { MAX_NOTICE_DELIVERIES } from "./schemaNoticeCarrier";

/**
 * How the end of a FlowRun reached Captain: one row per delivery of one
 * `flow_run.terminal` event. That Captain is still owed the news is not stored: it is a `flow_run.terminal` event that has
 * no delivery row. The SQL text of every statement is part of the schema identity an existing Session is checked against.
 */
export const CAPTAIN_FLOW_TERMINAL_NOTICE_TABLE_SQL = `
-- One delivery of a Flow's end to Captain, always about one flow_run.terminal event, as one of three channels:
--   tool_result: the result of Captain's graph.run call that was waiting on the Flow (item_id = the result Item);
--   in_turn: a system Item added to Captain's running Turn before its next model request;
--   notice_turn: the input Item of a queued Captain input that starts a notice Turn;
-- Insert-only. A second delivery of the same event is refused by a trigger rather than by a unique key: it is refused while an
-- earlier one still counts (its Item still reaches Captain's later model requests, see captain-flow-terminal-effective-sql.ts) and
-- after three deliveries; one that Captain never read (its Turn ended before any model answer) leaves the end owed again.
CREATE TABLE captain_flow_terminal_deliveries (
  delivery_id INTEGER PRIMARY KEY,
  flow_run_id TEXT NOT NULL REFERENCES flow_runs(flow_run_id) ON DELETE RESTRICT,
  terminal_event_seq INTEGER NOT NULL REFERENCES events(event_seq) ON DELETE RESTRICT,
  channel TEXT NOT NULL CHECK (channel IN ('tool_result', 'in_turn', 'notice_turn')),
  item_id TEXT REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  tool_invocation_id TEXT REFERENCES tool_invocations(tool_invocation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  CHECK (
    (channel = 'tool_result' AND item_id IS NOT NULL AND tool_invocation_id IS NOT NULL)
    OR (channel IN ('in_turn', 'notice_turn') AND item_id IS NOT NULL AND tool_invocation_id IS NULL)
  )
) STRICT;
`;

export const CAPTAIN_FLOW_TERMINAL_NOTICE_INDEX_SQL = `
CREATE INDEX captain_flow_terminal_deliveries_flow_idx ON captain_flow_terminal_deliveries(flow_run_id);
CREATE INDEX captain_flow_terminal_deliveries_event_idx ON captain_flow_terminal_deliveries(terminal_event_seq);
CREATE UNIQUE INDEX captain_flow_terminal_deliveries_item_idx ON captain_flow_terminal_deliveries(item_id) WHERE item_id IS NOT NULL;
`;

/** The trigger that validates a delivery: a second delivery is allowed once the first no longer counts (the shared carrier rule), and at most three are made. */
export const CAPTAIN_FLOW_TERMINAL_VALIDATE_TRIGGER_SQL = `
CREATE TRIGGER captain_flow_terminal_deliveries_validate_after_insert
AFTER INSERT ON captain_flow_terminal_deliveries
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM events terminal
    WHERE terminal.event_seq = NEW.terminal_event_seq
      AND terminal.event_type = 'flow_run.terminal'
      AND terminal.subject_kind = 'flow_run'
      AND terminal.subject_id = NEW.flow_run_id
  ) THEN RAISE(ABORT, 'A Captain Flow terminal delivery must name the flow_run.terminal event of its own Flow') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM captain_flow_terminal_deliveries other
    WHERE other.terminal_event_seq = NEW.terminal_event_seq AND other.delivery_id <> NEW.delivery_id
      AND ${flowRunTerminalDeliveryCountsSql("other")}
  ) THEN RAISE(ABORT, 'A Flow terminal event is already delivered to Captain') END;
  SELECT CASE WHEN (
    SELECT COUNT(*) FROM captain_flow_terminal_deliveries other
    WHERE other.terminal_event_seq = NEW.terminal_event_seq AND other.delivery_id <> NEW.delivery_id
  ) >= ${MAX_NOTICE_DELIVERIES} THEN RAISE(ABORT, 'A Flow terminal event was redelivered too often') END;
  SELECT CASE WHEN NEW.channel = 'tool_result' AND NOT EXISTS (
    SELECT 1 FROM tool_invocations tool
    JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
    JOIN turns caller ON caller.turn_id = call.turn_id
    JOIN actors caller_actor ON caller_actor.actor_id = caller.actor_id
    JOIN conversation_items item ON item.item_id = NEW.item_id
    WHERE tool.tool_invocation_id = NEW.tool_invocation_id
      AND tool.tool_id = 'tool:graph.run'
      AND caller_actor.actor_kind = 'captain'
      AND item.item_kind = 'tool_result'
      AND item.conversation_id = caller.conversation_id
  ) THEN RAISE(ABORT, 'A tool_result Flow terminal delivery requires the result Item of a Captain graph.run call') END;
  SELECT CASE WHEN NEW.channel = 'in_turn' AND NOT EXISTS (
    SELECT 1 FROM conversation_items item
    JOIN turns producer ON producer.turn_id = item.producer_turn_id
    JOIN actors producer_actor ON producer_actor.actor_id = producer.actor_id
    WHERE item.item_id = NEW.item_id
      AND item.item_kind = 'system'
      AND item.conversation_id = producer.conversation_id
      AND producer_actor.actor_kind = 'captain'
  ) THEN RAISE(ABORT, 'An in_turn Flow terminal delivery requires a system Item of a Captain Turn') END;
  SELECT CASE WHEN NEW.channel = 'notice_turn' AND NOT EXISTS (
    SELECT 1 FROM conversation_items item
    JOIN conversations conversation ON conversation.conversation_id = item.conversation_id
    JOIN actors owner ON owner.actor_id = conversation.owner_actor_id
    WHERE item.item_id = NEW.item_id
      AND item.item_kind = 'user_input'
      AND owner.actor_kind = 'captain'
  ) THEN RAISE(ABORT, 'A notice_turn Flow terminal delivery requires the input Item of a Captain Conversation') END;
END;
`;

export const CAPTAIN_FLOW_TERMINAL_NOTICE_TRIGGER_SQL = `${CAPTAIN_FLOW_TERMINAL_VALIDATE_TRIGGER_SQL}CREATE TRIGGER captain_flow_terminal_deliveries_no_update BEFORE UPDATE ON captain_flow_terminal_deliveries
BEGIN SELECT RAISE(ABORT, 'A Captain Flow terminal delivery is immutable'); END;
CREATE TRIGGER captain_flow_terminal_deliveries_no_delete BEFORE DELETE ON captain_flow_terminal_deliveries
BEGIN SELECT RAISE(ABORT, 'Captain Flow terminal delivery history cannot be deleted'); END;
`;
