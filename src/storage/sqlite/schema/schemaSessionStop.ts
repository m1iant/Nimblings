import { MAX_NOTICE_DELIVERIES, noticeCarrierCountsSql } from "./schemaNoticeCarrier";

/**
 * The facts of a Session-wide Stop or Kill (ASYNC-WORKFLOW-20261107, database 16): what was asked and the exact scope captured when
 * it was asked, what each step of a Kill did, which Conversations were told only later, and the summary Item that finally told
 * them. Every table is insert-only. The SQL text of every statement is part of the schema identity an existing Session is checked
 * against.
 */
export const SESSION_STOP_TABLE_SQL = `
-- One global Stop or Kill: written in the transaction that accepted it and never changed. \`scope_json\` keeps what is read as a
-- whole (Turns, Flow runs, processes, reminders, folded notice commands, held queues) exactly as it was at that moment.
CREATE TABLE session_stop_actions (
  stop_action_id TEXT PRIMARY KEY NOT NULL CHECK (length(stop_action_id) > 0),
  client_command_id TEXT NOT NULL UNIQUE CHECK (length(client_command_id) > 0),
  request_hash TEXT NOT NULL CHECK (length(request_hash) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('stop', 'kill')),
  requested_by_json TEXT NOT NULL CHECK (json_valid(requested_by_json) AND json_type(requested_by_json) = 'object'),
  session_paused INTEGER NOT NULL CHECK (session_paused IN (0, 1)),
  scope_json TEXT NOT NULL CHECK (json_valid(scope_json) AND json_type(scope_json) = 'object'),
  requested_at TEXT NOT NULL CHECK (length(requested_at) > 0)
) STRICT;

-- The Conversations whose notices this action holds back until their next real input (a hot read, so a table and not json).
CREATE TABLE session_stop_action_receivers (
  stop_action_id TEXT NOT NULL REFERENCES session_stop_actions(stop_action_id) ON DELETE RESTRICT,
  conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE RESTRICT,
  PRIMARY KEY (stop_action_id, conversation_id)
) STRICT;

-- What each step of a Kill did: one row per step and attempt. step_key is turn:<id>, process:<ref>, reminders or complete. A Stop
-- has only the complete row. Only a failed (or unknown after a restart) step is tried again, as the next attempt.
CREATE TABLE session_stop_action_steps (
  step_id INTEGER PRIMARY KEY,
  stop_action_id TEXT NOT NULL REFERENCES session_stop_actions(stop_action_id) ON DELETE RESTRICT,
  step_key TEXT NOT NULL CHECK (step_key IN ('reminders', 'complete') OR step_key GLOB 'turn:?*' OR step_key GLOB 'process:?*'),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  result TEXT NOT NULL CHECK (result IN ('done', 'not_running', 'already_ended', 'failed', 'unknown_after_restart', 'completed', 'completed_with_failures')),
  detail_json TEXT CHECK (detail_json IS NULL OR (json_valid(detail_json) AND json_type(detail_json) = 'object')),
  recorded_at TEXT NOT NULL CHECK (length(recorded_at) > 0),
  UNIQUE (stop_action_id, step_key, attempt)
) STRICT;

-- The summary Item that told a receiving Conversation what the action did: a system Item of that Conversation. Like the other
-- notice deliveries it may go again while an earlier carrier no longer counts (its Turn ended before any model answer), at most
-- three times; item_id is not unique because one summary Item may report several actions.
CREATE TABLE session_stop_summary_deliveries (
  delivery_id INTEGER PRIMARY KEY,
  stop_action_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  item_id TEXT NOT NULL REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  FOREIGN KEY (stop_action_id, conversation_id) REFERENCES session_stop_action_receivers(stop_action_id, conversation_id) ON DELETE RESTRICT
) STRICT;
`;

export const SESSION_STOP_INDEX_SQL = `
CREATE INDEX session_stop_action_receivers_conversation_idx ON session_stop_action_receivers(conversation_id);
CREATE INDEX session_stop_summary_deliveries_receiver_idx ON session_stop_summary_deliveries(stop_action_id, conversation_id);
CREATE INDEX session_stop_summary_deliveries_item_idx ON session_stop_summary_deliveries(item_id);
`;

/** The index schema 16 adds to a table it does not rebuild: the notice rule looks a command up by the Item it carries. */
export const COMMANDS_INPUT_ITEM_INDEX_SQL = `
CREATE INDEX commands_input_item_idx ON commands(input_item_id) WHERE input_item_id IS NOT NULL;
`;

export const SESSION_STOP_TRIGGER_SQL = `
CREATE TRIGGER session_stop_actions_validate_after_insert
AFTER INSERT ON session_stop_actions
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM session_stop_actions running
    WHERE running.kind = 'kill' AND running.stop_action_id <> NEW.stop_action_id
      AND NOT EXISTS (
        SELECT 1 FROM session_stop_action_steps finished
        WHERE finished.stop_action_id = running.stop_action_id AND finished.step_key = 'complete'
      )
  ) THEN RAISE(ABORT, 'session_kill_in_progress') END;
END;
CREATE TRIGGER session_stop_actions_no_update BEFORE UPDATE ON session_stop_actions
BEGIN SELECT RAISE(ABORT, 'A Stop action is immutable'); END;
CREATE TRIGGER session_stop_actions_no_delete BEFORE DELETE ON session_stop_actions
BEGIN SELECT RAISE(ABORT, 'Stop action history cannot be deleted'); END;

CREATE TRIGGER session_stop_action_receivers_no_update BEFORE UPDATE ON session_stop_action_receivers
BEGIN SELECT RAISE(ABORT, 'A Stop action receiver is immutable'); END;
CREATE TRIGGER session_stop_action_receivers_no_delete BEFORE DELETE ON session_stop_action_receivers
BEGIN SELECT RAISE(ABORT, 'Stop action receiver history cannot be deleted'); END;

CREATE TRIGGER session_stop_action_steps_validate_after_insert
AFTER INSERT ON session_stop_action_steps
BEGIN
  SELECT CASE WHEN NEW.step_key <> 'complete' AND EXISTS (
    SELECT 1 FROM session_stop_actions action WHERE action.stop_action_id = NEW.stop_action_id AND action.kind = 'stop'
  ) THEN RAISE(ABORT, 'A Stop action records only its completion') END;
  SELECT CASE WHEN NEW.step_key = 'complete' AND (NEW.attempt <> 1 OR NEW.result NOT IN ('completed', 'completed_with_failures'))
  THEN RAISE(ABORT, 'The completion step is attempt 1 with a completed result') END;
  SELECT CASE WHEN NEW.step_key <> 'complete' AND NEW.result IN ('completed', 'completed_with_failures')
  THEN RAISE(ABORT, 'Only the completion step has a completed result') END;
  SELECT CASE WHEN NEW.attempt > 1 AND NOT EXISTS (
    SELECT 1 FROM session_stop_action_steps previous
    WHERE previous.stop_action_id = NEW.stop_action_id AND previous.step_key = NEW.step_key
      AND previous.attempt = NEW.attempt - 1 AND previous.result IN ('failed', 'unknown_after_restart')
  ) THEN RAISE(ABORT, 'Only a failed step is retried, one attempt after the other') END;
  SELECT CASE WHEN NEW.step_key <> 'complete' AND NOT (NEW.step_key GLOB 'process:*' AND NEW.attempt > 1) AND EXISTS (
    SELECT 1 FROM session_stop_action_steps finished
    WHERE finished.stop_action_id = NEW.stop_action_id AND finished.step_key = 'complete'
  ) THEN RAISE(ABORT, 'After completion only a process step is retried') END;
END;
CREATE TRIGGER session_stop_action_steps_no_update BEFORE UPDATE ON session_stop_action_steps
BEGIN SELECT RAISE(ABORT, 'A Stop action step is immutable'); END;
CREATE TRIGGER session_stop_action_steps_no_delete BEFORE DELETE ON session_stop_action_steps
BEGIN SELECT RAISE(ABORT, 'Stop action step history cannot be deleted'); END;

CREATE TRIGGER session_stop_summary_deliveries_validate_after_insert
AFTER INSERT ON session_stop_summary_deliveries
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM conversation_items item
    WHERE item.item_id = NEW.item_id AND item.item_kind = 'system' AND item.conversation_id = NEW.conversation_id
  ) THEN RAISE(ABORT, 'A stop summary delivery requires a system Item of the receiving Conversation') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM session_stop_summary_deliveries other
    WHERE other.stop_action_id = NEW.stop_action_id AND other.conversation_id = NEW.conversation_id
      AND other.delivery_id <> NEW.delivery_id AND ${noticeCarrierCountsSql("other.item_id")}
  ) THEN RAISE(ABORT, 'A stop summary is already delivered to this Conversation') END;
  SELECT CASE WHEN (
    SELECT COUNT(*) FROM session_stop_summary_deliveries other
    WHERE other.stop_action_id = NEW.stop_action_id AND other.conversation_id = NEW.conversation_id AND other.delivery_id <> NEW.delivery_id
  ) >= ${MAX_NOTICE_DELIVERIES} THEN RAISE(ABORT, 'A stop summary was redelivered too often') END;
END;
CREATE TRIGGER session_stop_summary_deliveries_no_update BEFORE UPDATE ON session_stop_summary_deliveries
BEGIN SELECT RAISE(ABORT, 'A stop summary delivery is immutable'); END;
CREATE TRIGGER session_stop_summary_deliveries_no_delete BEFORE DELETE ON session_stop_summary_deliveries
BEGIN SELECT RAISE(ABORT, 'Stop summary delivery history cannot be deleted'); END;
`;
