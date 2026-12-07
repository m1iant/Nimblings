import { shellBackgroundCallSql } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";

export type ExecutionScopeOperation = {
	operation_id: string;
	operation_kind: "model" | "tool" | "typescript" | "shell";
};

/**
 * Which managed shell processes of the selected tool calls a stop reaches (the tool calls and model calls are always
 * included). "all": every process the Turns started. "foreground_only": the background ones (a call that asked for mode
 * "background") are left out, because they outlive the Turn that started them.
 */
export type ScopeShellReach = "all" | "foreground_only";

/** The call asked for a background command, as the call recorded it (the same test the idle and notice readers use). */
const BACKGROUND_SHELL_CALL = shellBackgroundCallSql("call_item", "tool");

/** Control paths need identities, never historical request/result bodies. */
export function readExecutionScopeOperationsInTx(
	tx: StorageReader,
	turnIds: readonly string[],
	nodeRunIds: readonly string[],
	shellReach: ScopeShellReach,
): ExecutionScopeOperation[] {
	if (turnIds.length === 0 && nodeRunIds.length === 0) return [];
	return tx.sqlite.prepare(`
		WITH selected_turns AS (SELECT value AS turn_id FROM json_each(?)),
		selected_nodes AS (SELECT value AS node_run_id FROM json_each(?)),
		selected_models AS (
		  SELECT call.model_call_id FROM model_calls call
		  JOIN selected_turns scope ON scope.turn_id=call.turn_id
		),
		selected_tools AS (
		  SELECT tool.tool_invocation_id FROM tool_invocations tool
		  JOIN selected_models call ON call.model_call_id=tool.source_model_call_id
		  UNION
		  SELECT tool.tool_invocation_id FROM tool_invocations tool
		  JOIN selected_turns scope ON scope.turn_id=tool.direct_turn_id
		  UNION
		  SELECT tool.tool_invocation_id FROM tool_invocations tool
		  JOIN selected_nodes scope ON scope.node_run_id=tool.direct_node_run_id
		),
		selected_operations AS (
		  SELECT model_call_id AS operation_id FROM selected_models
		  UNION SELECT tool_invocation_id FROM selected_tools
		  UNION
		  SELECT execution.typescript_execution_id FROM typescript_executions execution
		  JOIN selected_nodes scope ON scope.node_run_id=execution.node_run_id
		  UNION
		  SELECT shell.process_ref FROM shell_processes shell
		  JOIN selected_tools selected_tool ON selected_tool.tool_invocation_id=shell.origin_tool_invocation_id
		  JOIN tool_invocations tool ON tool.tool_invocation_id=selected_tool.tool_invocation_id
		  LEFT JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		  WHERE ${shellReach === "all" ? "1=1" : `NOT COALESCE(${BACKGROUND_SHELL_CALL}, 0)`}
		)
		SELECT operation.operation_id, operation.operation_kind
		FROM selected_operations selected
		JOIN operations operation ON operation.operation_id=selected.operation_id
		WHERE operation.operation_status NOT IN ('finished','crashed')
		ORDER BY operation.operation_id
	`).all(JSON.stringify(turnIds), JSON.stringify(nodeRunIds)) as ExecutionScopeOperation[];
}
