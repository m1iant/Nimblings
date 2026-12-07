import { SHELL_EXIT_NOTICE_ID_PREFIX, REMINDER_NOTICE_ID_PREFIX } from "../../../core";
import { MAX_NOTICE_DELIVERIES, noticeCarrierCountsSql } from "./schemaNoticeCarrier";

/**
 * Runtime notices that are not the result of an agent.spawn: one row per delivery. What is delivered is named by the notice id, and
 * there is no table of sources: an id made of shell_exit_ and the tool invocation id names a background Shell command of Captain, or of a named
 * Teammate outside any graph node (a call whose mode is background, or a foreground call the user moved to the background or a
 * handback moved); an id made of reminder_ and the reminder id names a reminder Captain or such a Teammate scheduled. The delivery trigger reads the call
 * itself. The SQL text of every statement is part of the schema identity an existing Session is checked against.
 */
export const CAPTAIN_RUNTIME_NOTICE_TABLE_SQL = `
-- A notice reached its caller as one Item: a system Item of the caller's running Turn, or the input of a notice Turn. Several
-- notices may name the same Item when one input reports them together. A notice may be delivered again, at most three times in
-- all, once the Item that carried the earlier delivery no longer reaches the model (a trigger decides, not a key). That a notice is
-- still due is not stored: it is a command that has ended (or a reminder that fired) and has no delivery row.
CREATE TABLE captain_runtime_notice_deliveries (
  delivery_id INTEGER PRIMARY KEY,
  notice_id TEXT NOT NULL CHECK (length(notice_id) > 0),
  item_id TEXT NOT NULL REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
) STRICT;
`;

export const CAPTAIN_RUNTIME_NOTICE_INDEX_SQL = `
CREATE INDEX captain_runtime_notice_deliveries_item_idx ON captain_runtime_notice_deliveries(item_id);
CREATE INDEX captain_runtime_notice_deliveries_notice_idx ON captain_runtime_notice_deliveries(notice_id);
`;

export const CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL = `
CREATE TRIGGER captain_runtime_notice_deliveries_validate_after_insert
AFTER INSERT ON captain_runtime_notice_deliveries
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tool_invocations tool
    JOIN conversation_items call_item ON call_item.item_id = tool.source_tool_call_item_id
    JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
    JOIN turns caller ON caller.turn_id = call.turn_id
    JOIN actors caller_actor ON caller_actor.actor_id = caller.actor_id
    JOIN shell_processes process ON process.origin_tool_invocation_id = tool.tool_invocation_id
    JOIN operations process_operation ON process_operation.operation_id = process.process_ref
    JOIN conversation_items item ON item.item_id = NEW.item_id
    WHERE '${SHELL_EXIT_NOTICE_ID_PREFIX}' || tool.tool_invocation_id = NEW.notice_id
      AND tool.tool_id = 'tool:shell.exec'
      AND (
        caller_actor.actor_kind = 'captain'
        OR (caller_actor.actor_kind = 'teammate' AND caller_actor.teammate_id IS NOT NULL AND caller.node_run_id IS NULL)
      )
      AND (
        json_extract(call_item.json_body, '$.arguments_json.mode') = 'background'
        OR EXISTS (SELECT 1 FROM tool_invocation_detachments moved WHERE moved.tool_invocation_id = tool.tool_invocation_id)
      )
      AND process_operation.operation_status IN ('finished', 'crashed')
      AND item.item_kind IN ('system', 'user_input') AND item.conversation_id = caller.conversation_id
  ) AND NOT EXISTS (
    SELECT 1 FROM reminders reminder
    JOIN conversation_items item ON item.item_id = NEW.item_id
    WHERE '${REMINDER_NOTICE_ID_PREFIX}' || reminder.reminder_id = NEW.notice_id
      AND reminder.outcome = 'fired'
      AND item.item_kind IN ('system', 'user_input') AND item.conversation_id = reminder.conversation_id
  ) THEN RAISE(ABORT, 'A Captain runtime notice delivery requires an ended command or a fired reminder, and its notice Item') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM captain_runtime_notice_deliveries other
    WHERE other.notice_id = NEW.notice_id AND other.delivery_id <> NEW.delivery_id AND ${noticeCarrierCountsSql("other.item_id")}
  ) THEN RAISE(ABORT, 'A runtime notice is already delivered') END;
  SELECT CASE WHEN (
    SELECT COUNT(*) FROM captain_runtime_notice_deliveries other
    WHERE other.notice_id = NEW.notice_id AND other.delivery_id <> NEW.delivery_id
  ) >= ${MAX_NOTICE_DELIVERIES} THEN RAISE(ABORT, 'A runtime notice was redelivered too often') END;
END;
CREATE TRIGGER captain_runtime_notice_deliveries_no_update BEFORE UPDATE ON captain_runtime_notice_deliveries
BEGIN SELECT RAISE(ABORT, 'A Captain runtime notice delivery is immutable'); END;
CREATE TRIGGER captain_runtime_notice_deliveries_no_delete BEFORE DELETE ON captain_runtime_notice_deliveries
BEGIN SELECT RAISE(ABORT, 'Captain runtime notice delivery history cannot be deleted'); END;
`;
