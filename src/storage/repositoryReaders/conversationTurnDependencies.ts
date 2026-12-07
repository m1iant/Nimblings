import {
	inputRequestQuestion,
	type JsonValue,
} from "../../core";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	readConversationTurnAtEventSync,
	readInputRequestStateAtEventSync,
	readOperationStateAtEventSync,
} from "./conversationHistoryAtEvent";
import type {
	ConversationItemToolRow,
	ConversationTurnDependencyRow,
	ConversationTurnStatus,
} from "./conversations";
import {
	parseStoredJson,
} from "./conversationTranscriptItems";

export function readDependenciesByTurn(
	tx: StorageReader,
	turnIds: string[],
	throughEventSeq?: number,
): Map<string, ConversationTurnDependencyRow[]> {
	const byTurn = new Map<string, ConversationTurnDependencyRow[]>();
	if (turnIds.length === 0) return byTurn;
	const placeholders = turnIds.map(() => "?").join(",");
	const boundaryClause =
		throughEventSeq === undefined
			? ""
			: `
			AND EXISTS (
			  SELECT 1 FROM events visible
			  WHERE visible.operation_id=tool.tool_invocation_id
			    AND visible.event_seq <= ?
			)`;
	const params: Array<string | number> = [...turnIds, ...turnIds];
	if (throughEventSeq !== undefined) params.push(throughEventSeq);
	const rows = tx.sqlite
		.prepare(`
			SELECT COALESCE(call.turn_id, tool.direct_turn_id) AS turn_id,
			       tool.tool_invocation_id, tool.tool_id,
			       operation.operation_status, operation.outcome,
			       operation.created_at, tool.direct_input_json,
			       source_item.json_body AS source_input_json,
			       input.status AS input_status,
			       spawn.child_turn_id, child.status AS child_turn_status
			FROM tool_invocations tool
			LEFT JOIN model_calls call
			  ON call.model_call_id=tool.source_model_call_id
			LEFT JOIN conversation_items source_item
			  ON source_item.item_id=tool.source_tool_call_item_id
			JOIN operations operation
			  ON operation.operation_id=tool.tool_invocation_id
			LEFT JOIN input_requests input
			  ON input.input_request_id=tool.tool_invocation_id
			LEFT JOIN agent_spawns spawn
			  ON spawn.agent_spawn_id=tool.tool_invocation_id
			LEFT JOIN turns child ON child.turn_id=spawn.child_turn_id
			WHERE (call.turn_id IN (${placeholders})
			   OR tool.direct_turn_id IN (${placeholders}))
			${boundaryClause}
			ORDER BY operation.created_at, tool.tool_invocation_id
		`)
		.all(...params) as DependencySqlRow[];
	for (const row of rows) {
		if (!row.turn_id) continue;
		const operation =
			throughEventSeq === undefined
				? undefined
				: readOperationStateAtEventSync(
						tx,
						row.tool_invocation_id,
						throughEventSeq,
					);
		if (throughEventSeq !== undefined && !operation) continue;
		const operationStatus = operation?.operation_status ?? row.operation_status;
		const operationOutcome = operation?.outcome ?? row.outcome ?? undefined;
		const operationCreatedAt = operation?.created_at ?? row.created_at;
		const inputState =
			row.input_status && throughEventSeq !== undefined
				? readInputRequestStateAtEventSync(
						tx,
						row.tool_invocation_id,
						throughEventSeq,
					)
				: undefined;
		const childTurn =
			row.child_turn_id && throughEventSeq !== undefined
				? readConversationTurnAtEventSync(
						tx,
						row.child_turn_id,
						throughEventSeq,
					)
				: undefined;
		const values = byTurn.get(row.turn_id) ?? [];
		if (
			(row.input_status && throughEventSeq === undefined) ||
			inputState
		) {
			const storedInput = optionalJsonObject(
				row.direct_input_json ?? row.source_input_json,
				row.tool_invocation_id,
			);
			// Model-owned input lives in its ToolCall arguments; direct tools
			// persist the input object itself on the invocation.
			const argumentsValue = storedInput?.arguments_json;
			const directInput = row.direct_input_json !== null
				? storedInput
				: argumentsValue && typeof argumentsValue === "object" && !Array.isArray(argumentsValue)
					? argumentsValue
					: undefined;
			values.push({
				kind: "input_request",
				input_request_id: row.tool_invocation_id,
				tool_invocation_id: row.tool_invocation_id,
				status: inputState?.status ?? row.input_status ?? "pending",
				...inputRequestQuestion(directInput),
				created_at: inputState?.created_at ?? operationCreatedAt,
			});
		} else if (
			row.child_turn_id &&
			((throughEventSeq === undefined && row.child_turn_status) || childTurn)
		) {
			values.push({
				kind: "agent_spawn",
				agent_spawn_id: row.tool_invocation_id,
				child_turn_id: row.child_turn_id,
				child_turn_status:
					childTurn?.status ?? row.child_turn_status ?? "queued",
				operation_status: operationStatus,
			});
		} else {
			values.push({
				kind: "tool_operation",
				tool_invocation_id: row.tool_invocation_id,
				tool_id: row.tool_id,
				operation_status: operationStatus,
				...(operationOutcome ? { outcome: operationOutcome } : {}),
			});
		}
		byTurn.set(row.turn_id, values);
	}
	return byTurn;
}

export function readActiveModelCallsByTurn(
	tx: StorageReader,
	turnIds: string[],
	throughEventSeq?: number,
): Map<string, string> {
	const byTurn = new Map<string, string>();
	if (turnIds.length === 0) return byTurn;
	const placeholders = turnIds.map(() => "?").join(",");
	const currentActiveClause =
		throughEventSeq === undefined
			? "AND operation.operation_status IN ('starting','running')"
			: "";
	const rows = tx.sqlite
		.prepare(`
			SELECT call.turn_id, call.model_call_id
			FROM model_calls call
			JOIN operations operation ON operation.operation_id=call.model_call_id
			WHERE call.turn_id IN (${placeholders})
			  ${currentActiveClause}
			ORDER BY call.turn_id, call.call_ordinal DESC, call.model_call_id DESC
		`)
		.all(...turnIds) as Array<{ turn_id: string; model_call_id: string }>;
	for (const row of rows) {
		if (byTurn.has(row.turn_id)) continue;
		if (throughEventSeq !== undefined) {
			const operation = readOperationStateAtEventSync(
				tx,
				row.model_call_id,
				throughEventSeq,
			);
			if (
				!operation ||
				(operation.operation_status !== "starting" &&
					operation.operation_status !== "running")
			) {
				continue;
			}
		}
		byTurn.set(row.turn_id, row.model_call_id);
	}
	return byTurn;
}

function optionalJsonObject(
	value: string | null,
	ownerId: string,
): Record<string, JsonValue> | undefined {
	if (value === null) return undefined;
	const parsed = parseStoredJson(value, ownerId);
	return parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? (parsed as Record<string, JsonValue>)
		: undefined;
}

type DependencySqlRow = {
	turn_id: string | null;
	tool_invocation_id: string;
	tool_id: string;
	operation_status: ConversationItemToolRow["operation_status"];
	outcome: string | null;
	created_at: string;
	direct_input_json: string | null;
	source_input_json: string | null;
	input_status: "pending" | "answered" | "cancelled" | null;
	child_turn_id: string | null;
	child_turn_status: ConversationTurnStatus | null;
};
