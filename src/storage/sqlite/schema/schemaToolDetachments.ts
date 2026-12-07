/**
 * The fact that a running foreground call was moved to the background (ASYNC-WORKFLOW-20261107 batch 3, database 17): by the user, with
 * the "Move to background" button on the call's row (Captain's calls), or by the host after the time the caller asked for with
 * `handback_seconds` (a shell.exec of Captain or of a named Teammate outside any graph node, batch 4 item 2). One row per call, written once in the transaction that lets the call go and
 * never changed; whether the call may still be moved is not stored, it is the call still running. The SQL text of every statement
 * is part of the schema identity an existing Session is checked against.
 */
export const TOOL_DETACHMENT_TABLE_SQL = `
-- This running call was moved to the background: the call ends with a "moved to the background" result, the command or Flow it
-- started keeps running and its end reaches its caller as a runtime notice. 'user': the user's button, only for a foreground
-- shell.exec or graph.run call of Captain. 'handback': the host handed a foreground shell.exec back after the handback time its caller
-- (Captain, or a named Teammate outside any graph node) asked for. A call moved at most once (the primary key); a restart finds the row
-- again, so a moved call is never a failure.
CREATE TABLE tool_invocation_detachments (
  tool_invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_invocations(tool_invocation_id) ON DELETE RESTRICT,
  detached_by TEXT NOT NULL CHECK (detached_by IN ('user', 'handback')),
  detached_at TEXT NOT NULL CHECK (length(detached_at) > 0)
) STRICT;
`;

export const TOOL_DETACHMENT_TRIGGER_SQL = `
CREATE TRIGGER tool_invocation_detachments_validate_after_insert
AFTER INSERT ON tool_invocation_detachments
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tool_invocations tool
    JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
    JOIN conversation_items call_item ON call_item.item_id = tool.source_tool_call_item_id
    JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
    JOIN turns caller ON caller.turn_id = call.turn_id
    JOIN actors caller_actor ON caller_actor.actor_id = caller.actor_id
    WHERE tool.tool_invocation_id = NEW.tool_invocation_id
      AND caller.node_run_id IS NULL
      AND (
        (NEW.detached_by = 'user' AND tool.tool_id IN ('tool:shell.exec', 'tool:graph.run') AND caller_actor.actor_kind = 'captain')
        OR (NEW.detached_by = 'handback' AND tool.tool_id = 'tool:shell.exec'
            AND (caller_actor.actor_kind = 'captain' OR (caller_actor.actor_kind = 'teammate' AND caller_actor.teammate_id IS NOT NULL)))
      )
      AND operation.operation_status IN ('starting', 'running')
      AND COALESCE(json_extract(call_item.json_body, '$.arguments_json.mode'), 'foreground') NOT IN ('background')
  ) THEN RAISE(ABORT, 'A call can be moved to the background only while it is running, as a foreground shell.exec or graph.run call of Captain (by the user), or a foreground shell.exec of Captain or a named Teammate handed back after its handback time') END;
END;
CREATE TRIGGER tool_invocation_detachments_no_update BEFORE UPDATE ON tool_invocation_detachments
BEGIN SELECT RAISE(ABORT, 'A tool call detachment is immutable'); END;
CREATE TRIGGER tool_invocation_detachments_no_delete BEFORE DELETE ON tool_invocation_detachments
BEGIN SELECT RAISE(ABORT, 'Tool call detachment history cannot be deleted'); END;
`;
