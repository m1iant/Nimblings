import { MAX_NOTICE_DELIVERIES, noticeCarrierCountsSql } from "./schemaNoticeCarrier";

/**
 * Agent spawn facts: one row per admitted agent.spawn round, and for a spawn in
 * background mode the one delivery of its result to the caller. The SQL text of
 * every statement is part of the schema identity an existing Session is checked
 * against, so it is moved here verbatim from schema.ts.
 */
export const AGENT_SPAWN_TABLE_SQL = `
-- mode 'foreground': the spawn Tool call ends with the child's result. 'background': the call ends
-- at admission and the result reaches the caller later as a runtime notice (agent_spawn_deliveries).
CREATE TABLE agent_spawns (
  agent_spawn_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_invocations(tool_invocation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  child_turn_id TEXT NOT NULL UNIQUE REFERENCES turns(turn_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  mode TEXT NOT NULL DEFAULT 'foreground' CHECK (mode IN ('foreground', 'background'))
) STRICT;

-- A background spawn's ended round reached its caller as one notice Item: a system Item of the caller's Turn, or the input of a
-- notice Turn. The result may go again, at most three times in all, once the Item that carried the earlier delivery no longer
-- reaches the model (a trigger decides).
CREATE TABLE agent_spawn_deliveries (
  delivery_id INTEGER PRIMARY KEY,
  agent_spawn_id TEXT NOT NULL REFERENCES agent_spawns(agent_spawn_id) ON DELETE RESTRICT,
  item_id TEXT NOT NULL REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (agent_spawn_id, item_id)
) STRICT;
`;

export const AGENT_SPAWN_TRIGGER_SQL = `
CREATE TRIGGER agent_spawns_validate_after_insert
AFTER INSERT ON agent_spawns
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tool_invocations tool
    JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
    JOIN operations call_operation ON call_operation.operation_id = call.model_call_id
    JOIN turns parent_turn ON parent_turn.turn_id = call.turn_id
    JOIN turns child_turn ON child_turn.turn_id = NEW.child_turn_id
    JOIN actors child_actor ON child_actor.actor_id = child_turn.actor_id
    WHERE tool.tool_invocation_id = NEW.agent_spawn_id
      AND tool.tool_id = 'tool:agent.spawn'
      AND call_operation.operation_status = 'finished' AND call_operation.outcome = 'success'
      AND parent_turn.actor_id IS NOT NULL
      AND child_actor.actor_id <> parent_turn.actor_id
      AND (child_actor.parent_actor_id = parent_turn.actor_id OR child_actor.actor_kind = 'teammate')
  ) THEN RAISE(ABORT, 'AgentSpawn child Actor must belong to the source parent Actor or be a Session Teammate other than the parent') END;
END;
CREATE TRIGGER agent_spawns_no_update BEFORE UPDATE ON agent_spawns
BEGIN SELECT RAISE(ABORT, 'AgentSpawn is immutable'); END;
CREATE TRIGGER agent_spawns_no_delete BEFORE DELETE ON agent_spawns
BEGIN SELECT RAISE(ABORT, 'AgentSpawn history cannot be deleted'); END;

CREATE TRIGGER agent_spawn_deliveries_validate_after_insert
AFTER INSERT ON agent_spawn_deliveries
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM agent_spawns spawn
    JOIN turns child ON child.turn_id = spawn.child_turn_id
    JOIN tool_invocations tool ON tool.tool_invocation_id = spawn.agent_spawn_id
    JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
    JOIN turns caller ON caller.turn_id = call.turn_id
    JOIN conversation_items item ON item.item_id = NEW.item_id
    WHERE spawn.agent_spawn_id = NEW.agent_spawn_id AND spawn.mode = 'background'
      AND child.status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND item.item_kind IN ('system', 'user_input') AND item.conversation_id = caller.conversation_id
  ) THEN RAISE(ABORT, 'AgentSpawn delivery requires an ended background round and its notice Item') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM agent_spawn_deliveries other
    WHERE other.agent_spawn_id = NEW.agent_spawn_id AND other.delivery_id <> NEW.delivery_id AND ${noticeCarrierCountsSql("other.item_id")}
  ) THEN RAISE(ABORT, 'An AgentSpawn result is already delivered') END;
  SELECT CASE WHEN (
    SELECT COUNT(*) FROM agent_spawn_deliveries other
    WHERE other.agent_spawn_id = NEW.agent_spawn_id AND other.delivery_id <> NEW.delivery_id
  ) >= ${MAX_NOTICE_DELIVERIES} THEN RAISE(ABORT, 'An AgentSpawn result was redelivered too often') END;
END;
CREATE TRIGGER agent_spawn_deliveries_no_update BEFORE UPDATE ON agent_spawn_deliveries
BEGIN SELECT RAISE(ABORT, 'AgentSpawn delivery is immutable'); END;
CREATE TRIGGER agent_spawn_deliveries_no_delete BEFORE DELETE ON agent_spawn_deliveries
BEGIN SELECT RAISE(ABORT, 'AgentSpawn delivery history cannot be deleted'); END;
`;

export const AGENT_SPAWN_INDEX_SQL = `
CREATE INDEX agent_spawn_deliveries_spawn_idx ON agent_spawn_deliveries(agent_spawn_id);
CREATE INDEX agent_spawn_deliveries_item_idx ON agent_spawn_deliveries(item_id, delivery_id);
`;
