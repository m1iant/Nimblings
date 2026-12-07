import { agentSpawnBackgroundSql, agentSpawnForegroundSql, shellBackgroundCallSql } from "../../core";
/** A host cut permits unknown outcomes, but never a live foreground writer or an unsettled handback. */
export function hostRecoveryClosureSettledSql(turnExpr: string): string {
	return `NOT EXISTS (
	  WITH RECURSIVE closure(turn_id,node_run_id) AS (
	    SELECT turn_id,node_run_id FROM turns WHERE turn_id=${turnExpr}
	    UNION ALL SELECT child.turn_id,child.node_run_id FROM turns child
	    JOIN closure parent ON child.parent_turn_id=parent.turn_id
	    WHERE NOT EXISTS (SELECT 1 FROM agent_spawns background
	      WHERE background.child_turn_id=child.turn_id AND ${agentSpawnBackgroundSql("background")})
	  ), owned_tools(tool_invocation_id) AS (
	    SELECT tool.tool_invocation_id FROM tool_invocations tool
	    LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	    WHERE call.turn_id IN (SELECT turn_id FROM closure) OR tool.direct_turn_id IN (SELECT turn_id FROM closure)
	  )
	  SELECT 1 WHERE EXISTS (
	    SELECT 1 FROM turns child WHERE child.turn_id IN (SELECT turn_id FROM closure)
	      AND child.turn_id<>${turnExpr} AND child.status NOT IN ('completed','failed','cancelled','interrupted')
	  ) OR EXISTS (
	    SELECT 1 FROM model_calls call JOIN operations op ON op.operation_id=call.model_call_id
	    WHERE call.turn_id IN (SELECT turn_id FROM closure) AND op.operation_status NOT IN ('finished','crashed')
	  ) OR EXISTS (
	    SELECT 1 FROM operations op WHERE op.operation_id IN (SELECT tool_invocation_id FROM owned_tools)
	      AND op.operation_status NOT IN ('finished','crashed')
	  ) OR EXISTS (
	    SELECT 1 FROM shell_processes shell JOIN operations op ON op.operation_id=shell.process_ref
	    JOIN tool_invocations tool ON tool.tool_invocation_id=shell.origin_tool_invocation_id
	    LEFT JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
	    WHERE tool.tool_invocation_id IN (SELECT tool_invocation_id FROM owned_tools)
	      AND NOT COALESCE(${shellBackgroundCallSql("call_item", "tool")},0)
	      AND op.operation_status NOT IN ('finished','crashed')
	  ) OR EXISTS (
	    SELECT 1 FROM input_requests request WHERE request.input_request_id IN (SELECT tool_invocation_id FROM owned_tools)
	      AND request.status='pending'
	  ) OR EXISTS (
	    SELECT 1 FROM agent_spawns spawn JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
	    JOIN turns child ON child.turn_id=spawn.child_turn_id
	    JOIN operations op ON op.operation_id=tool.tool_invocation_id
	    WHERE tool.tool_invocation_id IN (SELECT tool_invocation_id FROM owned_tools)
	      AND ((tool.result_item_id IS NULL AND NOT (op.operation_status='crashed' AND op.outcome='unknown')) OR (${agentSpawnForegroundSql("spawn")}
	        AND child.status NOT IN ('completed','failed','cancelled','interrupted')))
	  ) OR EXISTS (
	    SELECT 1 FROM typescript_executions execution JOIN operations op ON op.operation_id=execution.typescript_execution_id
	    WHERE execution.node_run_id IN (SELECT node_run_id FROM closure WHERE node_run_id IS NOT NULL)
	      AND op.operation_status NOT IN ('finished','crashed')
	  )
	)`;
}
