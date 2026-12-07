import type { JsonValue } from "../../core";
import type {
	ModelCallRow,
	SessionDbHandle,
	StorageTransaction,
	ToolInvocationRow,
	StorageReader,
} from "../types";
import { parseJsonValue } from "../utils";
import {
	materializeToolResult,
} from "../operations/toolResultCodec";
import {
	readNormalizedToolResultItemSync,
} from "../operations/toolResultItemReader";

export function readModelCallSync(
	tx: StorageReader,
	modelCallId: string,
): ModelCallRow | null {
	const row = tx.sqlite
		.prepare(`${MODEL_CALL_SELECT} WHERE call.model_call_id = ?`)
		.get(modelCallId) as ModelCallSqlRow | undefined;
	return row ? modelCallFromRow(row) : null;
}

const MODEL_CALL_SELECT = `
	SELECT call.model_call_id, call.provider_id, call.model_id,
	       call.response_first_item_id, call.response_last_item_id,
	       call.usage_json, call.stop_reason, call.error_json,
	       operation.operation_id, operation.operation_status, operation.outcome,
	       operation.created_at, operation.updated_at, operation.terminal_at,
	       COALESCE(turn_row.actor_id, conversation.owner_actor_id) AS actor_id,
	       turn_row.conversation_id, turn_row.turn_id,
	       turn_row.node_run_id, node.flow_run_id, node.graph_node_id,
	       flow.graph_snapshot_id AS graph_version_id,
	       (SELECT MIN(event.event_seq) FROM events event
	        WHERE event.operation_id=operation.operation_id) AS created_event_seq,
	       (SELECT MAX(event.event_seq) FROM events event
	        WHERE event.operation_id=operation.operation_id) AS last_event_seq
	FROM model_calls call
	JOIN operations operation ON operation.operation_id=call.model_call_id
	JOIN turns turn_row ON turn_row.turn_id=call.turn_id
	JOIN conversations conversation
	  ON conversation.conversation_id=turn_row.conversation_id
	LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
	LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
`;

export function listModelCallsSync(
	tx: StorageReader,
	input: {
		flow_run_id?: string;
		conversation_id?: string;
		operation_id?: string;
	} = {},
): ModelCallRow[] {
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.flow_run_id) {
		clauses.push("node.flow_run_id = ?");
		params.push(input.flow_run_id);
	}
	if (input.conversation_id) {
		clauses.push("turn_row.conversation_id = ?");
		params.push(input.conversation_id);
	}
	if (input.operation_id) {
		clauses.push("operation.operation_id = ?");
		params.push(input.operation_id);
	}
	const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
	const rows = tx.sqlite
		.prepare(
			`${MODEL_CALL_SELECT}${where} ORDER BY operation.created_at, call.model_call_id`,
		)
		.all(...params) as ModelCallSqlRow[];
	return rows.map(modelCallFromRow);
}

const TOOL_INVOCATION_FROM = `
FROM tool_invocations tool
	JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
	LEFT JOIN model_calls source_call
	  ON source_call.model_call_id=tool.source_model_call_id
	LEFT JOIN conversation_items source_item
	  ON source_item.item_id=tool.source_tool_call_item_id
	LEFT JOIN turns source_turn ON source_turn.turn_id=source_call.turn_id
	LEFT JOIN turns direct_turn ON direct_turn.turn_id=tool.direct_turn_id
	LEFT JOIN conversations source_conversation
	  ON source_conversation.conversation_id=source_turn.conversation_id
	LEFT JOIN conversations direct_conversation
	  ON direct_conversation.conversation_id=direct_turn.conversation_id
	LEFT JOIN node_runs node ON node.node_run_id=COALESCE(
	  source_turn.node_run_id, direct_turn.node_run_id, tool.direct_node_run_id
	)
	LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
`;

const TOOL_INVOCATION_SELECT = `
	SELECT tool.tool_invocation_id, tool.tool_id,
	       tool.source_model_call_id, tool.source_tool_call_item_id,
	       source_item.item_kind AS source_item_kind,
	       source_item.json_body AS source_item_json_body,
	       tool.direct_turn_id, tool.direct_node_run_id,
	       tool.direct_input_json, tool.result_item_id, tool.result_json,
	       tool.detail_json, tool.error_json,
	       operation.operation_id, operation.operation_status, operation.outcome,
	       operation.created_at, operation.updated_at, operation.terminal_at,
	       COALESCE(source_turn.turn_id, direct_turn.turn_id) AS turn_id,
	       COALESCE(source_turn.conversation_id, direct_turn.conversation_id) AS conversation_id,
	       COALESCE(source_turn.actor_id, source_conversation.owner_actor_id,
	                direct_turn.actor_id, direct_conversation.owner_actor_id) AS actor_id,
	       COALESCE(source_turn.node_run_id, direct_turn.node_run_id,
	                tool.direct_node_run_id) AS node_run_id,
	       node.flow_run_id, node.graph_node_id,
	       flow.graph_snapshot_id AS graph_version_id,
	       (SELECT MIN(event.event_seq) FROM events event
	        WHERE event.operation_id=operation.operation_id) AS created_event_seq,
	       (SELECT MAX(event.event_seq) FROM events event
	        WHERE event.operation_id=operation.operation_id) AS last_event_seq
	${TOOL_INVOCATION_FROM}
`;

const TOOL_INVOCATION_SUMMARY_SELECT = `
SELECT tool.tool_invocation_id, tool.tool_id, tool.source_tool_call_item_id,
       source_item.item_kind AS source_item_kind,
       source_item.json_body AS source_item_json_body,
       tool.direct_input_json, operation.operation_id,
       COALESCE(source_turn.conversation_id, direct_turn.conversation_id) AS conversation_id,
       COALESCE(source_turn.node_run_id, direct_turn.node_run_id, tool.direct_node_run_id) AS node_run_id,
       node.flow_run_id, node.graph_node_id
${TOOL_INVOCATION_FROM}
`;


export function readToolInvocationSync(
	tx: StorageReader,
	toolInvocationId: string,
): ToolInvocationRow | null {
	const row = tx.sqlite
		.prepare(
			`${TOOL_INVOCATION_SELECT} WHERE tool.tool_invocation_id = ?`,
		)
		.get(toolInvocationId) as ToolInvocationSqlRow | undefined;
	return row ? toolInvocationFromRow(tx, row) : null;
}

/**
 * Conversation and FlowRun summaries only need enough ToolInvocation data to
 * attach an Operation and derive its compact target. Reading the full row here would
 * materialize normalized ToolResults (including Introspection evidence), which
 * is intentionally reserved for the on-demand Operation detail path.
 */
export type ToolInvocationOperationSummaryRow = Pick<
	ToolInvocationRow,
	| "tool_invocation_id"
	| "operation_id"
	| "tool_id"
	| "input_json"
	| "conversation_id"
	| "flow_run_id"
	| "node_run_id"
	| "graph_node_id"
>;

export function listToolInvocationOperationSummariesSync(
	tx: StorageReader,
	input: {
		conversation_id?: string;
		flow_run_id?: string;
		operation_ids?: readonly string[];
	} = {},
): ToolInvocationOperationSummaryRow[] {
	if (input.operation_ids?.length === 0) return [];
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.conversation_id) {
		clauses.push("COALESCE(source_turn.conversation_id, direct_turn.conversation_id) = ?");
		params.push(input.conversation_id);
	}
	if (input.flow_run_id) {
		clauses.push("node.flow_run_id = ?");
		params.push(input.flow_run_id);
	}
	if (input.operation_ids) {
		clauses.push(
			`operation.operation_id IN (${input.operation_ids.map(() => "?").join(", ")})`,
		);
		params.push(...input.operation_ids);
	}
	const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
	const rows = tx.sqlite
		.prepare(
			`${TOOL_INVOCATION_SUMMARY_SELECT}${where} ORDER BY operation.created_at, tool.tool_invocation_id`,
		)
		.all(...params) as ToolInvocationOperationSummarySqlRow[];
	return rows.map((row) => ({
		tool_invocation_id: row.tool_invocation_id,
		operation_id: row.operation_id,
		tool_id: row.tool_id,
		input_json: materializeToolInvocationInput(row),
		conversation_id: row.conversation_id ?? undefined,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
	}));
}

export function listToolInvocationsSync(
	tx: StorageReader,
	input: {
		flow_run_id?: string;
		conversation_id?: string;
		operation_id?: string;
		model_call_id?: string;
		tool_id?: string;
	} = {},
): ToolInvocationRow[] {
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.flow_run_id) {
		clauses.push("node.flow_run_id = ?");
		params.push(input.flow_run_id);
	}
	if (input.conversation_id) {
		clauses.push("COALESCE(source_turn.conversation_id, direct_turn.conversation_id) = ?");
		params.push(input.conversation_id);
	}
	if (input.operation_id) {
		clauses.push("operation.operation_id = ?");
		params.push(input.operation_id);
	}
	if (input.model_call_id) {
		clauses.push("tool.source_model_call_id = ?");
		params.push(input.model_call_id);
	}
	if (input.tool_id) {
		clauses.push("tool.tool_id = ?");
		params.push(input.tool_id);
	}
	const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
	const rows = tx.sqlite
		.prepare(
			`${TOOL_INVOCATION_SELECT}${where} ORDER BY operation.created_at, tool.tool_invocation_id`,
		)
		.all(...params) as ToolInvocationSqlRow[];
	return rows.map((row) => toolInvocationFromRow(tx, row));
}

function modelCallFromRow(row: ModelCallSqlRow): ModelCallRow {
	if (row.created_event_seq === null || row.last_event_seq === null) {
		throw new Error(`model_call_event_boundary_missing: ${row.model_call_id}`);
	}
	return {
		model_call_id: row.model_call_id,
		operation_id: row.operation_id,
		provider_id: row.provider_id,
		model_id: row.model_id,
		operation_status: row.operation_status,
		outcome: row.outcome ?? undefined,
		response_first_item_id: row.response_first_item_id ?? undefined,
		response_last_item_id: row.response_last_item_id ?? undefined,
		usage_json: parseJsonValue(row.usage_json),
		stop_reason: row.stop_reason ?? undefined,
		error_json: parseJsonValue(row.error_json),
		actor_id: row.actor_id ?? undefined,
		conversation_id: row.conversation_id ?? undefined,
		turn_id: row.turn_id ?? undefined,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_version_id: row.graph_version_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
		created_at: row.created_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at ?? undefined,
		created_event_seq: row.created_event_seq,
		last_event_seq: row.last_event_seq,
	};
}


function toolInvocationFromRow(
	tx: StorageReader,
	row: ToolInvocationSqlRow,
): ToolInvocationRow {
	const inputJson = materializeToolInvocationInput(row);
	const result = row.result_item_id
		? materializeToolResult(
				tx,
				readNormalizedToolResultItemSync(tx, row.result_item_id),
			)
		: parseJsonValue(row.result_json);
	const sourceBody = toolCallBodyFromRow(row);
	const linkedArtifacts = (
		tx.sqlite
			.prepare(`
				SELECT artifact_id FROM artifact_links
				WHERE operation_id=? ORDER BY role, ordinal
			`)
			.all(row.tool_invocation_id) as Array<{ artifact_id: string }>
	).map((artifact) => artifact.artifact_id);
	const artifactIds = [
		...new Set([
			...linkedArtifacts,
			...(result && typeof result === "object" && "contentRefs" in result
				? ((result.contentRefs as string[] | undefined) ?? [])
				: []),
		]),
	];
	return {
		tool_invocation_id: row.tool_invocation_id,
		operation_id: row.operation_id,
		tool_id: row.tool_id,
		operation_status: row.operation_status,
		outcome: row.outcome ?? undefined,
		input_json: inputJson,
		result_json: result as ToolInvocationRow["result_json"],
		detail_json: parseJsonValue(row.detail_json),
		...(artifactIds.length > 0 ? { artifact_ids: artifactIds } : {}),
		error_json: parseJsonValue(row.error_json),
		actor_id: row.actor_id ?? undefined,
		conversation_id: row.conversation_id ?? undefined,
		turn_id: row.turn_id ?? undefined,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_version_id: row.graph_version_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
		source_model_call_id: row.source_model_call_id ?? undefined,
		source_model_tool_call_id:
			typeof sourceBody?.model_tool_call_id === "string"
				? sourceBody.model_tool_call_id
				: undefined,
		source_tool_call_item_id: row.source_tool_call_item_id ?? undefined,
		result_item_id: row.result_item_id ?? undefined,
		created_at: row.created_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at ?? undefined,
		created_event_seq: row.created_event_seq ?? undefined,
		last_event_seq: row.last_event_seq ?? undefined,
	};
}

function materializeToolInvocationInput(
	row: ToolInvocationInputSqlRow,
): ToolInvocationRow["input_json"] {
	if (!row.source_tool_call_item_id) {
		return parseJsonValue(row.direct_input_json);
	}
	const item = toolCallBodyFromRow(row);
	if (
		!item ||
		item.arguments_json === undefined
	) {
		throw new Error(
			`ToolInvocation ${row.tool_invocation_id} source item is inconsistent.`,
		);
	}
	return item.arguments_json;
}

function toolCallBodyFromRow(
	row: ToolInvocationInputSqlRow,
): Record<string, JsonValue> | undefined {
	if (row.source_item_kind !== "tool_call") return undefined;
	const parsed = parseJsonValue(row.source_item_json_body);
	return parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? parsed
		: undefined;
}

type ModelCallSqlRow = {
	model_call_id: string;
	operation_id: string;
	provider_id: string;
	model_id: string;
	operation_status: string;
	outcome: string | null;
	response_first_item_id: string | null;
	response_last_item_id: string | null;
	usage_json: string | null;
	stop_reason: string | null;
	error_json: string | null;
	actor_id: string | null;
	conversation_id: string | null;
	turn_id: string | null;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_version_id: string | null;
	graph_node_id: string | null;
	created_at: string;
	updated_at: string;
	terminal_at: string | null;
	created_event_seq: number | null;
	last_event_seq: number | null;
};

type ToolInvocationSqlRow = {
	tool_invocation_id: string;
	operation_id: string;
	tool_id: string;
	operation_status: string;
	outcome: string | null;
	source_model_call_id: string | null;
	source_tool_call_item_id: string | null;
	source_item_kind: string | null;
	source_item_json_body: string | null;
	direct_turn_id: string | null;
	direct_node_run_id: string | null;
	direct_input_json: string | null;
	result_item_id: string | null;
	result_json: string | null;
	detail_json: string | null;
	error_json: string | null;
	actor_id: string | null;
	conversation_id: string | null;
	turn_id: string | null;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_version_id: string | null;
	graph_node_id: string | null;
	created_at: string;
	updated_at: string;
	terminal_at: string | null;
	created_event_seq: number | null;
	last_event_seq: number | null;
};

type ToolInvocationInputSqlRow = Pick<
	ToolInvocationSqlRow,
	| "tool_invocation_id"
	| "direct_input_json"
	| "source_tool_call_item_id"
	| "source_item_kind"
	| "source_item_json_body"
>;

type ToolInvocationOperationSummarySqlRow = ToolInvocationInputSqlRow &
	Pick<
		ToolInvocationSqlRow,
		| "operation_id"
		| "tool_id"
		| "conversation_id"
		| "flow_run_id"
		| "node_run_id"
		| "graph_node_id"
	>;
