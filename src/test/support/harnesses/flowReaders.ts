import type { SessionDbHandle } from "../../../storage";

export function readFreshFlow(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT flow_run_id, graph_snapshot_id, status,
			       created_at, started_at, terminal_at
			FROM flow_runs WHERE flow_run_id=?
		`)
		.get(flowRunId) as
		| {
				flow_run_id: string;
				graph_snapshot_id: string;
				status: string;
				created_at: string;
				started_at: string | null;
				terminal_at: string | null;
		  }
		| undefined;
}

export function readNodeRunRows(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.graph_node_id, node.attempt, node.status,
			       node.error_json, node.ready_event_seq, node.created_at,
			       node.started_at, node.terminal_at,
			       result.node_result_id, result.value_kind, result.text_body,
			       result.json_body,
			       turn_row.turn_id, turn_row.conversation_id,
			       turn_row.parent_turn_id, turn_row.status AS turn_status
			FROM node_runs node
			LEFT JOIN node_results result ON result.node_run_id=node.node_run_id
			LEFT JOIN turns turn_row ON turn_row.node_run_id=node.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY node.ready_event_seq, node.created_at, node.node_run_id
		`)
		.all(flowRunId) as Array<{
			node_run_id: string;
			graph_node_id: string;
			attempt: number;
			status: string;
			error_json: string | null;
			ready_event_seq: number | null;
			created_at: string;
			started_at: string | null;
			terminal_at: string | null;
			node_result_id: string | null;
			value_kind: string | null;
			text_body: string | null;
			json_body: string | null;
			turn_id: string | null;
			conversation_id: string | null;
			parent_turn_id: string | null;
			turn_status: string | null;
		}>;
}

export function readNodeResults(db: SessionDbHandle, flowRunId: string) {
	const rows = db.sqlite
		.prepare(`
			SELECT result.node_result_id, node.node_run_id, node.graph_node_id,
			       node.attempt, result.value_kind, result.text_body,
			       result.json_body, result.created_at
			FROM node_results result JOIN node_runs node
			  ON node.node_run_id=result.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY result.created_at, result.node_result_id
		`)
		.all(flowRunId) as Array<{
			node_result_id: string;
			node_run_id: string;
			graph_node_id: string;
			attempt: number;
			value_kind: string;
			text_body: string | null;
			json_body: string | null;
			created_at: string;
		}>;
	return rows.map((row) => ({ ...row, value: row.value_kind === "json" ? JSON.parse(row.json_body ?? "null") as import("../../../core").JsonValue : row.text_body }));
}

export function readGuardChecks(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT guard.guard_check_id, guard.node_run_id, node.graph_node_id,
			       node.attempt, guard.guard_id, guard.outcome,
			       guard.result_json, guard.created_at
			FROM guard_checks guard JOIN node_runs node
			  ON node.node_run_id=guard.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY guard.created_at, guard.guard_check_id
		`)
		.all(flowRunId) as Array<{
			guard_check_id: string;
			node_run_id: string;
			graph_node_id: string;
			attempt: number;
			guard_id: string;
			outcome: "passed" | "failed";
			result_json: string | null;
			created_at: string;
		}>;
}

export function readGuardPolicyDecisions(
	db: SessionDbHandle,
	flowRunId: string,
) {
	return db.sqlite
		.prepare(`
			SELECT decision.policy_decision_id, decision.node_run_id,
			       node.graph_node_id, node.attempt, decision.policy_id,
			       decision.outcome, decision.reason_code, decision.detail_json,
			       decision.created_at
			FROM guard_policy_decisions decision JOIN node_runs node
			  ON node.node_run_id=decision.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY decision.created_at, decision.policy_decision_id
		`)
		.all(flowRunId) as Array<{
			policy_decision_id: string;
			node_run_id: string;
			graph_node_id: string;
			attempt: number;
			policy_id: string;
			outcome: "allowed" | "denied";
			reason_code: string;
			detail_json: string | null;
			created_at: string;
		}>;
}

export function readToolInvocations(
	db: SessionDbHandle,
	flowRunId: string,
) {
	return db.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id, tool.tool_id,
			       tool.source_model_call_id, tool.source_tool_call_item_id,
			       tool.direct_turn_id, tool.direct_node_run_id,
			       tool.direct_input_json, tool.result_item_id,
			       tool.result_json, tool.detail_json,
			       tool.error_json, operation.operation_status, operation.outcome,
			       result_item.text_body AS result_text_body,
			       result_item.json_body AS result_json_body,
			       source_item.json_body AS source_tool_call_json,
			       COALESCE(node.graph_node_id, source_node.graph_node_id) AS graph_node_id,
			       COALESCE(node.attempt, source_node.attempt) AS attempt
			FROM tool_invocations tool JOIN operations operation
			  ON operation.operation_id=tool.tool_invocation_id
			LEFT JOIN conversation_items result_item
			  ON result_item.item_id=tool.result_item_id
			LEFT JOIN conversation_items source_item
			  ON source_item.item_id=tool.source_tool_call_item_id
			LEFT JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			LEFT JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			LEFT JOIN node_runs source_node ON source_node.node_run_id=turn_row.node_run_id
			WHERE node.flow_run_id=? OR source_node.flow_run_id=?
			ORDER BY operation.created_at, tool.tool_invocation_id
		`)
		.all(flowRunId, flowRunId) as Array<{
			tool_invocation_id: string;
			tool_id: string;
			source_model_call_id: string | null;
			source_tool_call_item_id: string | null;
			direct_turn_id: string | null;
			direct_node_run_id: string | null;
			direct_input_json: string | null;
			result_item_id: string | null;
			result_json: string | null;
			detail_json: string | null;
			error_json: string | null;
			operation_status: string;
			outcome: string | null;
			result_text_body: string | null;
			result_json_body: string | null;
			source_tool_call_json: string | null;
			graph_node_id: string | null;
			attempt: number | null;
		}>;
}

export function readTypeScriptExecutions(
	db: SessionDbHandle,
	flowRunId: string,
) {
	return db.sqlite
		.prepare(`
			SELECT execution.typescript_execution_id, execution.node_run_id,
			       node.graph_node_id, node.attempt, execution.input_json,
			       execution.result_json, execution.diagnostics_json,
			       operation.operation_status, operation.outcome
			FROM typescript_executions execution JOIN operations operation
			  ON operation.operation_id=execution.typescript_execution_id
			JOIN node_runs node ON node.node_run_id=execution.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY operation.created_at, execution.typescript_execution_id
		`)
		.all(flowRunId) as Array<{
			typescript_execution_id: string;
			node_run_id: string;
			graph_node_id: string;
			attempt: number;
			input_json: string;
			result_json: string | null;
			diagnostics_json: string | null;
			operation_status: string;
			outcome: string | null;
		}>;
}

export function readOutputTexts(db: SessionDbHandle, flowRunId: string) {
	return (
		db.sqlite
			.prepare(`
				SELECT result.text_body, result.json_body
				FROM output_node_emissions emission
				JOIN node_runs output_run
				  ON output_run.node_run_id=emission.output_node_run_id
				JOIN node_results result
				  ON result.node_result_id=emission.source_node_result_id
				WHERE output_run.flow_run_id=?
				ORDER BY emission.created_at, emission.output_node_run_id
			`)
			.all(flowRunId) as Array<{
			text_body: string | null;
			json_body: string | null;
		}>
	).map((row) => row.text_body ?? row.json_body ?? "");
}

export function readFlowVariables(
	db: SessionDbHandle,
	flowRunId: string,
) {
	return (
		db.sqlite
			.prepare(`
				SELECT variable_name, is_set, value_json
				FROM flow_variables
				WHERE flow_run_id=?
				ORDER BY variable_name
			`)
			.all(flowRunId) as Array<{
			variable_name: string;
			is_set: number;
			value_json: string | null;
		}>
	).map((row) => ({
		variable_name: row.variable_name,
		is_set: row.is_set === 1,
		value_json:
			row.value_json === null
				? undefined
				: (JSON.parse(row.value_json) as unknown),
	}));
}

export function readEventRows(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT event.event_seq, event.event_type, event.subject_kind,
			       event.subject_id, event.caused_by_event_seq, event.payload_json
			FROM events event
			LEFT JOIN node_runs node
			  ON event.subject_kind='node_run' AND node.node_run_id=event.subject_id
			LEFT JOIN flow_runs flow
			  ON event.subject_kind='flow_run' AND flow.flow_run_id=event.subject_id
			WHERE node.flow_run_id=? OR flow.flow_run_id=?
			ORDER BY event.event_seq
		`)
		.all(flowRunId, flowRunId) as Array<{
			event_seq: number;
			event_type: string;
			subject_kind: string | null;
			subject_id: string | null;
			caused_by_event_seq: number | null;
			payload_json: string;
		}>;
}

export function readFreshTurns(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.conversation_id,
			       turn_row.node_run_id, node.graph_node_id, node.attempt,
			       turn_row.parent_turn_id, turn_row.retry_of_turn_id,
			       turn_row.status, turn_row.turn_ordinal,
			       turn_row.created_at, turn_row.started_at, turn_row.terminal_at
			FROM turns turn_row JOIN node_runs node
			  ON node.node_run_id=turn_row.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY turn_row.created_at, turn_row.turn_ordinal, turn_row.turn_id
		`)
		.all(flowRunId) as Array<{
			turn_id: string;
			conversation_id: string;
			node_run_id: string;
			graph_node_id: string;
			attempt: number;
			parent_turn_id: string | null;
			retry_of_turn_id: string | null;
			status: string;
			turn_ordinal: number;
			created_at: string;
			started_at: string | null;
			terminal_at: string | null;
		}>;
}

export function readModelCalls(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT call.model_call_id, call.turn_id, call.call_ordinal,
			       call.response_first_item_id, call.response_last_item_id,
			       call.error_json,
			       node.node_run_id, node.graph_node_id,
			       node.attempt, operation.operation_status, operation.outcome
			FROM model_calls call JOIN operations operation
			  ON operation.operation_id=call.model_call_id
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY operation.created_at, call.model_call_id
		`)
		.all(flowRunId) as Array<{
			model_call_id: string;
			turn_id: string;
			call_ordinal: number;
			response_first_item_id: string | null;
			response_last_item_id: string | null;
			error_json: string | null;
			node_run_id: string;
			graph_node_id: string;
			attempt: number;
			operation_status: string;
			outcome: string | null;
		}>;
}

export function readConversationItems(
	db: SessionDbHandle,
	flowRunId: string,
) {
	return db.sqlite
		.prepare(`
			SELECT DISTINCT item.item_id, item.conversation_id, item.item_ordinal,
			       item.item_kind, item.text_body, item.json_body,
			       item.producer_turn_id, item.created_at
			FROM conversation_items item JOIN turns owner
			  ON owner.conversation_id=item.conversation_id
			JOIN node_runs node ON node.node_run_id=owner.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY item.created_at, item.item_ordinal, item.item_id
		`)
		.all(flowRunId) as Array<{
			item_id: string;
			conversation_id: string;
			item_ordinal: number;
			item_kind: string;
			text_body: string | null;
			json_body: string | null;
			producer_turn_id: string | null;
			created_at: string;
		}>;
}

/**
 * Reads only live normalized Operations owned by one FlowRun. This is the
 * Session schema replacement for the removed scheduler-work queue projection:
 * terminal Flow state plus an empty result proves no external execution is
 * still owned by that Flow.
 */
export function readActiveOperations(
	db: SessionDbHandle,
	flowRunId: string,
) {
	return db.sqlite
		.prepare(`
			WITH flow_operation_ids(operation_id) AS (
				SELECT call.model_call_id
				FROM model_calls call
				JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
				WHERE node.flow_run_id=?
				UNION
				SELECT tool.tool_invocation_id
				FROM tool_invocations tool
				LEFT JOIN node_runs direct_node
				  ON direct_node.node_run_id=tool.direct_node_run_id
				LEFT JOIN model_calls call
				  ON call.model_call_id=tool.source_model_call_id
				LEFT JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				LEFT JOIN node_runs source_node
				  ON source_node.node_run_id=turn_row.node_run_id
				WHERE direct_node.flow_run_id=? OR source_node.flow_run_id=?
				UNION
				SELECT execution.typescript_execution_id
				FROM typescript_executions execution
				JOIN node_runs node ON node.node_run_id=execution.node_run_id
				WHERE node.flow_run_id=?
				UNION
				SELECT shell.process_ref
				FROM shell_processes shell
				JOIN tool_invocations tool
				  ON tool.tool_invocation_id=shell.origin_tool_invocation_id
				LEFT JOIN node_runs direct_node
				  ON direct_node.node_run_id=tool.direct_node_run_id
				LEFT JOIN model_calls call
				  ON call.model_call_id=tool.source_model_call_id
				LEFT JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				LEFT JOIN node_runs source_node
				  ON source_node.node_run_id=turn_row.node_run_id
				WHERE direct_node.flow_run_id=? OR source_node.flow_run_id=?
			)
			SELECT operation.operation_id, operation.operation_kind,
			       operation.operation_status, operation.outcome
			FROM operations operation
			JOIN flow_operation_ids owned
			  ON owned.operation_id=operation.operation_id
			WHERE operation.operation_status IN ('starting', 'running')
			ORDER BY operation.created_at, operation.operation_id
		`)
		.all(
			flowRunId,
			flowRunId,
			flowRunId,
			flowRunId,
			flowRunId,
			flowRunId,
		) as Array<{
			operation_id: string;
			operation_kind: "model" | "tool" | "typescript" | "shell";
			operation_status: "starting" | "running";
			outcome: null;
		}>;
}
