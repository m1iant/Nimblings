import type {
	ModelCallDetailFact,
	OperationDetailFacts,
	OperationDetailOperation,
	ToolInvocationDetailFact,
	TypeScriptExecutionDetailFact,
} from "../operations/operationDetailFactReader";
import type {
	IntrospectionIncludeContent,
} from "../../introspection";
import { invocationSurfaceCaseSql } from "../operations/invocationSurface";
import { stringArray, type JsonValue } from "../../core";
import type { OperationRow, StorageTransaction, StorageReader } from "../types";
import { parseJsonValue, stableJson } from "../utils";

/**
 * Hydrates an already bounded Operation page without a per-row detail read.
 * Each subtype uses one keyed statement; Tool content is read only for the
 * selected page and operation Artifact refs are aggregated in that statement.
 */
export function readIntrospectionOperationListFactsSync(
	tx: StorageReader,
	operations: readonly OperationRow[],
	eventSeq: number,
	includeContent: IntrospectionIncludeContent,
): OperationDetailFacts[] {
	if (operations.length === 0) return [];
	const byId = new Map(operations.map((row) => [row.operation_id, row]));
	const idsByKind = {
		model: operations.filter((row) => row.operation_kind === "model").map((row) => row.operation_id),
		tool: operations.filter((row) => row.operation_kind === "tool").map((row) => row.operation_id),
		typescript: operations.filter((row) => row.operation_kind === "typescript").map((row) => row.operation_id),
	};
	const factsById = new Map<string, OperationDetailFacts>();
	for (const row of readModels(tx, idsByKind.model)) {
		const operationRow = requiredOperation(byId, row.model_call_id);
		const operation = operationFact(operationRow);
		const terminal = terminalContentVisible(operationRow);
		const modelCall: ModelCallDetailFact = {
			model_call_id: row.model_call_id,
			operation_id: row.model_call_id,
			provider_id: row.provider_id,
			model_id: row.model_id,
			call_ordinal: row.call_ordinal,
			operation_status: operationRow.operation_status,
			outcome: operationRow.outcome,
			response_first_item_id: terminal ? row.response_first_item_id ?? undefined : undefined,
			response_last_item_id: terminal ? row.response_last_item_id ?? undefined : undefined,
			response_first_item_ordinal: terminal ? row.response_first_item_ordinal ?? undefined : undefined,
			response_last_item_ordinal: terminal ? row.response_last_item_ordinal ?? undefined : undefined,
			response_item_count:
				terminal && row.response_first_item_ordinal !== null && row.response_last_item_ordinal !== null
					? row.response_last_item_ordinal - row.response_first_item_ordinal + 1
					: 0,
			usage_json: terminal ? parseJsonValue(row.usage_json) : undefined,
			stop_reason: terminal ? row.stop_reason ?? undefined : undefined,
			error_json: terminal ? parseJsonValue(row.error_json) : undefined,
			actor_id: row.actor_id ?? undefined,
			conversation_id: row.conversation_id,
			turn_id: row.turn_id,
			flow_run_id: row.flow_run_id ?? undefined,
			node_run_id: row.node_run_id ?? undefined,
			graph_snapshot_id: row.graph_snapshot_id ?? undefined,
			graph_node_id: row.graph_node_id ?? undefined,
			attempt: row.attempt ?? undefined,
			created_at: operationRow.created_at,
			updated_at: operationRow.updated_at,
			terminal_at: operationRow.terminal_at,
		};
		factsById.set(row.model_call_id, {
			view_boundary: { kind: "event_snapshot", event_seq: eventSeq },
			operation,
			modelCall,
		});
	}
	for (const row of readTypeScript(tx, idsByKind.typescript)) {
		const operationRow = requiredOperation(byId, row.typescript_execution_id);
		const operation = operationFact(operationRow);
		const terminal = terminalContentVisible(operationRow);
		const execution: TypeScriptExecutionDetailFact = {
			typescript_execution_id: row.typescript_execution_id,
			operation_id: row.typescript_execution_id,
			operation_status: operationRow.operation_status,
			outcome: operationRow.outcome,
			input_json: requiredJson(row.input_json, row.typescript_execution_id),
			result_json: terminal ? parseJsonValue(row.result_json) : undefined,
			diagnostics_json: terminal ? parseJsonValue(row.diagnostics_json) : undefined,
			flow_run_id: row.flow_run_id,
			node_run_id: row.node_run_id,
			graph_snapshot_id: row.graph_snapshot_id,
			graph_node_id: row.graph_node_id,
			attempt: row.attempt,
			created_at: operationRow.created_at,
			updated_at: operationRow.updated_at,
			terminal_at: operationRow.terminal_at,
		};
		factsById.set(row.typescript_execution_id, {
			view_boundary: { kind: "event_snapshot", event_seq: eventSeq },
			operation,
			typeScriptExecution: execution,
		});
	}
	for (const row of readTools(tx, idsByKind.tool, eventSeq)) {
		const operationRow = requiredOperation(byId, row.tool_invocation_id);
		const operation = operationFact(operationRow);
		const terminal = terminalContentVisible(operationRow);
		const sourceBody = objectRecord(parseJsonValue(row.source_item_json));
		const sourceKind: ToolInvocationDetailFact["source_kind"] = row.source_model_call_id
			? "model"
			: row.direct_turn_id
				? "direct_turn"
				: "direct_node";
		const input = row.source_model_call_id
			? sourceBody?.arguments_json as JsonValue | undefined
			: parseJsonValue(row.direct_input_json);
		if (input === undefined) {
			throw new Error(`ToolInvocation ${row.tool_invocation_id} has no bounded input fact.`);
		}
		const result = terminal
			? listToolResult(row, operationRow.outcome, includeContent)
			: undefined;
		const tool: ToolInvocationDetailFact = {
			tool_invocation_id: row.tool_invocation_id,
			operation_id: row.tool_invocation_id,
			tool_id: row.tool_id,
			invocation_surface: row.invocation_surface ?? undefined,
			operation_status: operationRow.operation_status,
			outcome: operationRow.outcome,
			input_json: input,
			result_json: result,
			result_item_id: terminal ? row.result_item_id ?? undefined : undefined,
			operation_artifact_ids: terminal
				? stringArray(parseJsonValue(row.operation_artifact_ids_json))
				: [],
			operation_artifacts_truncated: false,
			detail_json: terminal ? parseJsonValue(row.detail_json) : undefined,
			error_json: terminal ? parseJsonValue(row.error_json) : undefined,
			conversation_id: row.conversation_id ?? undefined,
			turn_id: row.turn_id ?? undefined,
			flow_run_id: row.flow_run_id ?? undefined,
			node_run_id: row.node_run_id ?? undefined,
			graph_snapshot_id: row.graph_snapshot_id ?? undefined,
			graph_node_id: row.graph_node_id ?? undefined,
			attempt: row.attempt ?? undefined,
			source_model_call_id: row.source_model_call_id ?? undefined,
			source_tool_call_item_id: row.source_tool_call_item_id ?? undefined,
			source_model_tool_call_id:
				typeof sourceBody?.model_tool_call_id === "string"
					? sourceBody.model_tool_call_id
					: undefined,
			source_kind: sourceKind,
			created_at: operationRow.created_at,
			updated_at: operationRow.updated_at,
			terminal_at: operationRow.terminal_at,
		};
		factsById.set(row.tool_invocation_id, {
			view_boundary: { kind: "event_snapshot", event_seq: eventSeq },
			operation,
			toolInvocation: tool,
		});
	}
	return operations.map((row) => {
		const facts = factsById.get(row.operation_id);
		if (!facts) throw new Error(`Operation ${row.operation_id} has no bounded subtype fact.`);
		return facts;
	});
}

function readModels(tx: StorageReader, ids: readonly string[]): ModelSqlRow[] {
	if (ids.length === 0) return [];
	return tx.sqlite.prepare(`
		SELECT model.model_call_id, model.turn_id, model.call_ordinal,
		       model.provider_id, model.model_id, model.response_first_item_id,
		       model.response_last_item_id, model.usage_json, model.stop_reason,
		       model.error_json,
		       COALESCE(turn_row.actor_id, conversation.owner_actor_id) AS actor_id,
		       turn_row.conversation_id, node.node_run_id, node.flow_run_id,
		       node.graph_node_id, node.attempt, flow.graph_snapshot_id,
		       first_item.item_ordinal AS response_first_item_ordinal,
		       last_item.item_ordinal AS response_last_item_ordinal
		FROM model_calls model
		JOIN turns turn_row ON turn_row.turn_id=model.turn_id
		JOIN conversations conversation ON conversation.conversation_id=turn_row.conversation_id
		LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
		LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		LEFT JOIN conversation_items first_item ON first_item.item_id=model.response_first_item_id
		LEFT JOIN conversation_items last_item ON last_item.item_id=model.response_last_item_id
		WHERE model.model_call_id IN (${placeholders(ids)})
	`).all(...ids) as ModelSqlRow[];
}

function readTypeScript(tx: StorageReader, ids: readonly string[]): TypeScriptSqlRow[] {
	if (ids.length === 0) return [];
	return tx.sqlite.prepare(`
		SELECT execution.typescript_execution_id, execution.input_json,
		       execution.result_json, execution.diagnostics_json,
		       node.node_run_id, node.flow_run_id, node.graph_node_id,
		       node.attempt, flow.graph_snapshot_id
		FROM typescript_executions execution
		JOIN node_runs node ON node.node_run_id=execution.node_run_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		WHERE execution.typescript_execution_id IN (${placeholders(ids)})
	`).all(...ids) as TypeScriptSqlRow[];
}

function readTools(
	tx: StorageReader,
	ids: readonly string[],
	eventSeq: number,
): ToolSqlRow[] {
	if (ids.length === 0) return [];
	return tx.sqlite.prepare(`
		SELECT tool.tool_invocation_id, tool.tool_id, tool.source_model_call_id,
		       tool.source_tool_call_item_id, tool.direct_turn_id,
		       tool.direct_node_run_id, tool.direct_input_json, tool.result_item_id,
		       tool.result_json, tool.detail_json, tool.error_json,
		       source_item.json_body AS source_item_json,
		       result_item.json_body AS result_item_json,
		       turn_row.conversation_id,
		       COALESCE(tool.direct_turn_id, model.turn_id) AS turn_id,
		       COALESCE(tool.direct_node_run_id, turn_node.node_run_id) AS node_run_id,
		       COALESCE(direct_node.flow_run_id, turn_node.flow_run_id) AS flow_run_id,
		       COALESCE(direct_node.graph_node_id, turn_node.graph_node_id) AS graph_node_id,
		       COALESCE(direct_node.attempt, turn_node.attempt) AS attempt,
		       COALESCE(direct_flow.graph_snapshot_id, turn_flow.graph_snapshot_id) AS graph_snapshot_id,
		       ${invocationSurfaceCaseSql({
		         fromModelCall: "tool.source_model_call_id IS NOT NULL",
		         directNode: "tool.direct_node_run_id IS NOT NULL",
		         nodeKind: "json_extract(node_kind.value, '$.kind')",
		         actorKind: "actor.actor_kind",
		         isSpawnedAgent: "EXISTS(SELECT 1 FROM agent_spawns spawn JOIN turns spawned_turn ON spawned_turn.turn_id=spawn.child_turn_id WHERE spawned_turn.actor_id=turn_row.actor_id)",
		       })} AS invocation_surface,
		       COALESCE((
		         SELECT json_group_array(ordered.artifact_id)
		         FROM (
		           SELECT link.artifact_id FROM artifact_links link
		           WHERE link.operation_id=tool.tool_invocation_id
		             AND EXISTS (
		               SELECT 1 FROM events published
		               WHERE published.event_type='artifact.published'
		                 AND published.subject_kind='artifact'
		                 AND published.subject_id=link.artifact_id
		                 AND published.event_seq<=?
		             )
		           ORDER BY link.role, link.ordinal, link.artifact_link_id
		         ) ordered
		       ), '[]') AS operation_artifact_ids_json
		FROM tool_invocations tool
		LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
		LEFT JOIN turns turn_row ON turn_row.turn_id=COALESCE(tool.direct_turn_id, model.turn_id)
		LEFT JOIN actors actor ON actor.actor_id=turn_row.actor_id
		LEFT JOIN conversation_items source_item ON source_item.item_id=tool.source_tool_call_item_id
		LEFT JOIN conversation_items result_item ON result_item.item_id=tool.result_item_id
		LEFT JOIN node_runs direct_node ON direct_node.node_run_id=tool.direct_node_run_id
		LEFT JOIN flow_runs direct_flow ON direct_flow.flow_run_id=direct_node.flow_run_id
		LEFT JOIN node_runs turn_node ON turn_node.node_run_id=turn_row.node_run_id
		LEFT JOIN flow_runs turn_flow ON turn_flow.flow_run_id=turn_node.flow_run_id
		LEFT JOIN graph_snapshots graph_snapshot
		  ON graph_snapshot.graph_snapshot_id=COALESCE(
		    direct_flow.graph_snapshot_id, turn_flow.graph_snapshot_id
		  )
		LEFT JOIN json_each(graph_snapshot.graph_json, '$.graph.nodes') node_kind
		  ON json_extract(node_kind.value, '$.graph_node_id')=COALESCE(
		    direct_node.graph_node_id, turn_node.graph_node_id
		  )
		WHERE tool.tool_invocation_id IN (${placeholders(ids)})
	`).all(eventSeq, ...ids) as ToolSqlRow[];
}

function listToolResult(
	row: ToolSqlRow,
	outcome: OperationRow["outcome"],
	includeContent: IntrospectionIncludeContent,
): JsonValue | undefined {
	if (!row.result_item_id) {
		const direct = parseJsonValue(row.result_json);
		return direct === undefined ? undefined : { structured: direct };
	}
	if (includeContent !== "preview") return {};
	const item = parseJsonValue(row.result_item_json);
	if (item === undefined) return {};
	if (
		row.tool_id === "tool:agent.spawn" ||
		row.tool_id === "tool:user.input_request" ||
		outcome !== "success"
	) {
		return {
			ok: outcome === "success",
			summary: rawResultSummary(row.tool_id, outcome),
			structured: item,
		};
	}
	const normalized = objectRecord(item);
	const payload = objectRecord(normalized?.payload);
	if (!normalized || !payload) return {};
	return materializeInlineNormalizedResult(normalized, payload);
}

function materializeInlineNormalizedResult(
	normalized: Record<string, unknown>,
	payload: Record<string, unknown>,
): JsonValue {
	const result: Record<string, JsonValue> = {
		ok: normalized.ok === true,
		summary: typeof payload.summary === "string" ? payload.summary : "Tool completed.",
	};
	if (payload.structured !== undefined) result.structured = payload.structured as JsonValue;
	if (typeof payload.model_text === "string") result.modelText = payload.model_text;
	else if (payload.model_text_source === "summary") result.modelText = result.summary;
	else if (payload.model_text_source === "structured" && payload.structured !== undefined) {
		result.modelText = stableJson(payload.structured as JsonValue);
	}
	if (typeof payload.ui_text === "string") result.uiText = payload.ui_text;
	else if (payload.ui_text_source === "summary") result.uiText = result.summary;
	else if (payload.ui_text_source === "model_text" && result.modelText !== undefined) {
		result.uiText = result.modelText;
	}
	const refs = stringArray(payload.artifact_ids);
	if (refs.length > 0) result.contentRefs = refs;
	if (normalized.error !== null && normalized.error !== undefined) {
		result.error = normalized.error as JsonValue;
	}
	return result;
}

function rawResultSummary(toolId: string, outcome: OperationRow["outcome"]): string {
	if (toolId === "tool:agent.spawn") {
		if (outcome === "success") return "Agent child round completed.";
		if (outcome === "failure") return "Agent child round failed.";
		if (outcome === "denied") return "Agent spawn was denied.";
		if (outcome === "invalid") return "Agent spawn was invalid.";
		if (outcome === "cancelled") return "Agent child round was cancelled.";
		if (outcome === "interrupted") return "Agent child round was interrupted.";
		return "Agent child round reached a terminal state.";
	}
	if (toolId === "tool:user.input_request" && outcome === "success") {
		return "Input request was answered.";
	}
	if (outcome === "failure") return "Tool invocation failed.";
	if (outcome === "denied") return "Tool invocation was denied.";
	if (outcome === "invalid") return "Tool invocation was invalid.";
	return "Tool invocation reached a non-success terminal state.";
}

function operationFact(row: OperationRow): OperationDetailOperation {
	return {
		operation_id: row.operation_id,
		operation_kind: row.operation_kind,
		operation_status: row.operation_status,
		outcome: row.outcome,
		created_at: row.created_at,
		started_at: row.started_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at,
	};
}

function terminalContentVisible(row: OperationRow): boolean {
	return row.operation_status === "finished" || row.operation_status === "crashed";
}

function requiredOperation(
	byId: ReadonlyMap<string, OperationRow>,
	id: string,
): OperationRow {
	const row = byId.get(id);
	if (!row) throw new Error(`Operation ${id} vanished from its bounded page.`);
	return row;
}

function requiredJson(text: string, id: string): JsonValue {
	const value = parseJsonValue(text);
	if (value === undefined) throw new Error(`Operation ${id} has invalid JSON.`);
	return value;
}

function placeholders(ids: readonly string[]): string {
	return ids.map(() => "?").join(",");
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

type ModelSqlRow = {
	model_call_id: string; turn_id: string; call_ordinal: number;
	provider_id: string; model_id: string; response_first_item_id: string | null;
	response_last_item_id: string | null; usage_json: string | null;
	stop_reason: string | null; error_json: string | null; actor_id: string | null;
	conversation_id: string; node_run_id: string | null; flow_run_id: string | null;
	graph_node_id: string | null; attempt: number | null; graph_snapshot_id: string | null;
	response_first_item_ordinal: number | null; response_last_item_ordinal: number | null;
};

type TypeScriptSqlRow = {
	typescript_execution_id: string; input_json: string; result_json: string | null;
	diagnostics_json: string | null; node_run_id: string; flow_run_id: string;
	graph_node_id: string; attempt: number; graph_snapshot_id: string;
};

type ToolSqlRow = {
	tool_invocation_id: string; tool_id: string; source_model_call_id: string | null;
	source_tool_call_item_id: string | null; direct_turn_id: string | null;
	direct_node_run_id: string | null; direct_input_json: string | null;
	result_item_id: string | null; result_json: string | null; detail_json: string | null;
	error_json: string | null; source_item_json: string | null; result_item_json: string | null;
	conversation_id: string | null; turn_id: string | null; node_run_id: string | null;
	flow_run_id: string | null; graph_node_id: string | null; attempt: number | null;
	graph_snapshot_id: string | null; invocation_surface: string | null;
	operation_artifact_ids_json: string;
};
