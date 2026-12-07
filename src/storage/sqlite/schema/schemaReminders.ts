/**
 * Reminders Captain, or a named Teammate outside any graph node, set for itself with tool:captain.reminder_set (ASYNC-WORKFLOW-20261107; the
 * Teammate since batch 4 item 2): one row per call, and at most one outcome per row, written into the same row. A reminder that is due
 * is a source of the shared Captain runtime notices (schemaRuntimeNotices.ts) whose "ended" fact is its `fired` outcome. The
 * SQL text of every statement is part of the schema identity an existing Session is checked against.
 */
export const REMINDER_TABLE_SQL = `
-- One reminder_set call. The due time is stored once, a restart recomputes nothing. The outcome columns are empty until the reminder is
-- decided: 'fired' when its time came, or 'cancelled' before that, by a Turn of its Conversation, a user reminder.cancel Command, or a Kill action.
-- Those three real causes are mutually exclusive. A Stop of the Session does not cancel a reminder. The outcome is written once, by
-- UPDATE reminders SET outcome = ... WHERE outcome IS NULL: one changed row means that writer won against a Kill or the timer.
CREATE TABLE reminders (
  reminder_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_invocations(tool_invocation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE RESTRICT,
  created_turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE RESTRICT,
  note TEXT NOT NULL CHECK (length(note) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  due_at TEXT NOT NULL CHECK (length(due_at) > 0),
  outcome TEXT CHECK (outcome IN ('fired', 'cancelled')),
  outcome_at TEXT CHECK (length(outcome_at) > 0),
  cancelled_by_turn_id TEXT REFERENCES turns(turn_id) ON DELETE RESTRICT,
  cancelled_by_command_id TEXT REFERENCES commands(command_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  cancelled_by_stop_action_id TEXT REFERENCES session_stop_actions(stop_action_id) ON DELETE RESTRICT,
  CHECK ((outcome IS NULL) = (outcome_at IS NULL)),
  CHECK (COALESCE(outcome = 'cancelled', 0) = ((cancelled_by_turn_id IS NOT NULL) + (cancelled_by_stop_action_id IS NOT NULL) + (cancelled_by_command_id IS NOT NULL)))
) STRICT;
`;

export const REMINDER_INDEX_SQL = `
CREATE INDEX reminders_due ON reminders(conversation_id, due_at);
`;

export const REMINDER_TRIGGER_SQL = `
CREATE TRIGGER reminders_validate_after_insert
AFTER INSERT ON reminders
BEGIN
  SELECT CASE WHEN NEW.outcome IS NOT NULL THEN RAISE(ABORT, 'A reminder is set without an outcome') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tool_invocations tool
    JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
    JOIN turns caller ON caller.turn_id = call.turn_id
    JOIN actors caller_actor ON caller_actor.actor_id = caller.actor_id
    WHERE tool.tool_invocation_id = NEW.reminder_id
      AND tool.tool_id = 'tool:captain.reminder_set'
      AND (caller_actor.actor_kind = 'captain' OR (caller_actor.actor_kind = 'teammate' AND caller_actor.teammate_id IS NOT NULL AND caller.node_run_id IS NULL))
      AND caller.turn_id = NEW.created_turn_id
      AND caller.conversation_id = NEW.conversation_id
  ) THEN RAISE(ABORT, 'A reminder must be a tool:captain.reminder_set call of a Captain Turn, or of a named Teammate Turn outside any graph node, of its own Conversation') END;
END;
-- The outcome goes from empty to a value once; nothing else in the row changes.
CREATE TRIGGER reminders_outcome_once BEFORE UPDATE ON reminders
BEGIN
  SELECT CASE WHEN OLD.outcome IS NOT NULL THEN RAISE(ABORT, 'A reminder outcome is immutable') END;
  SELECT CASE WHEN NEW.outcome IS NULL
    OR NEW.reminder_id IS NOT OLD.reminder_id OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.created_turn_id IS NOT OLD.created_turn_id
    OR NEW.note IS NOT OLD.note OR NEW.created_at IS NOT OLD.created_at OR NEW.due_at IS NOT OLD.due_at
  THEN RAISE(ABORT, 'A reminder is immutable except for writing its outcome once') END;
END;
CREATE TRIGGER reminders_validate_outcome_after_update
AFTER UPDATE ON reminders
BEGIN
  SELECT CASE WHEN NEW.cancelled_by_command_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM commands c WHERE c.command_id=NEW.cancelled_by_command_id AND c.command_type='reminder.cancel'
      AND c.status IN ('queued','applied') AND c.target_reminder_id=NEW.reminder_id
      AND c.target_conversation_id=NEW.conversation_id
  ) THEN RAISE(ABORT, 'A reminder is cancelled by its exact user Command') END;
  SELECT CASE WHEN NEW.cancelled_by_turn_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM turns stopped WHERE stopped.turn_id = NEW.cancelled_by_turn_id AND stopped.conversation_id = NEW.conversation_id
  ) THEN RAISE(ABORT, 'A reminder is cancelled by a Turn of its own Conversation') END;
  SELECT CASE WHEN NEW.cancelled_by_stop_action_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM session_stop_actions action
    WHERE action.stop_action_id = NEW.cancelled_by_stop_action_id AND action.kind = 'kill'
  ) THEN RAISE(ABORT, 'A reminder is cancelled by a Kill action') END;
END;
CREATE TRIGGER reminders_no_delete BEFORE DELETE ON reminders
BEGIN SELECT RAISE(ABORT, 'Reminder history cannot be deleted'); END;
`;
