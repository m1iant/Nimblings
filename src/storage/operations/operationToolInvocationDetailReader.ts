import { type GraphDefinition, parseGraphSnapshotDocumentStrict } from "../../graph";
import type { ToolResult } from "../../tools";
import {
	type JsonValue,
	throughEventSeqOf,
} from "../../core";
import { classifyInvocationSurface } from "./invocationSurface";
import { readCurrentModelToolCallItemSync } from "./currentToolCallParser";
import { listArtifactLinksForOperationSync } from "./artifactFactReader";
import {
	asOperationDetailFactError,
	operationDetailFactError,
} from "./operationDetailFactErrors";
import {
	readModelToolCallItemSync,
} from "./modelResponseStore";
import {
	materializeToolResult,
} from "./toolResultCodec";
import {
	readNormalizedToolResultItemSync,
} from "./toolResultItemReader";
import { readAgentSpawnSync } from "../repositoryReaders/messagesAgents";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	type AgentSpawnDetailFact,
	type InvocationOriginRow,
	type OperationDetailFacts,
	type OperationDetailOperation,
	type OperationDetailReadOptions,
	type ToolInvocationDetailFact,
	type OperationDetailToolInvocationSqlRow,
	isTerminalOperation,
	jsonValue,
} from "./operationDetailFactReader";
import {
	inputAnswerCommandEventVisibleSync,
} from "./operationInputRequestDetailReader";

export function agentSpawnFromRow(
	tx: StorageReader,
	tool: ToolInvocationDetailFact,
	operation: OperationDetailOperation,
	viewBoundary: OperationDetailFacts["view_boundary"],
): AgentSpawnDetailFact | null {
	const row = readAgentSpawnSync(
		tx,
		tool.tool_invocation_id,
		throughEventSeqOf(viewBoundary),
	);
	if (!row) {
		if (operation.outcome === "success") {
			return operationDetailFactError(
				"operation_lineage_invalid",
				`Successful Agent ToolInvocation ${tool.tool_invocation_id} has no AgentSpawn child.`,
			);
		}
		return null;
	}
	if (
		tool.source_kind !== "model" ||
		!tool.turn_id ||
		!tool.conversation_id ||
		row.parent_turn_id !== tool.turn_id ||
		row.parent_conversation_id !== tool.conversation_id ||
		!isAgentChildActorKind(row.child_actor_kind)
	) {
		return operationDetailFactError(
			"operation_lineage_invalid",
			`Agent ToolInvocation ${tool.tool_invocation_id} has invalid child Turn lineage.`,
		);
	}
	return {
		agent_spawn_id: row.agent_spawn_id,
		parent_actor_id: row.parent_actor_id,
		parent_conversation_id: row.parent_conversation_id,
		parent_turn_id: row.parent_turn_id,
		child_actor_id: row.child_actor_id,
		child_actor_kind: row.child_actor_kind,
		...(row.child_teammate_id ? { child_teammate_id: row.child_teammate_id } : {}),
		child_conversation_id: row.child_conversation_id,
		child_turn_id: row.child_turn_id,
		child_turn_status: row.child_turn_status,
		child_turn_ordinal: row.child_turn_ordinal,
		child_created_at: row.created_at,
		child_started_at: row.child_started_at,
		child_terminal_at: row.child_terminal_at,
	};
}

function isAgentChildActorKind(
	value: string,
): value is AgentSpawnDetailFact["child_actor_kind"] {
	return value === "ordinary" || value === "teammate" || value === "nimbling";
}

function assertToolResultItemLineage(
	tx: StorageReader,
	tool: OperationDetailToolInvocationSqlRow,
	resultItemId: string,
): void {
	const row = tx.sqlite
		.prepare(`
			SELECT result.item_kind, result.conversation_id,
			       result.producer_turn_id, result.item_ordinal,
			       source.item_ordinal AS source_item_ordinal
			FROM conversation_items result
			JOIN conversation_items source ON source.item_id=@source_item_id
			WHERE result.item_id=@result_item_id
		`)
		.get({
			source_item_id: tool.source_tool_call_item_id,
			result_item_id: resultItemId,
		}) as
		| {
				item_kind: string;
				conversation_id: string;
				producer_turn_id: string | null;
				item_ordinal: number;
				source_item_ordinal: number;
		  }
		| undefined;
	if (
		!row ||
		row.item_kind !== "tool_result" ||
		row.conversation_id !== tool.conversation_id ||
		row.producer_turn_id !== tool.turn_id ||
		row.item_ordinal <= row.source_item_ordinal
	) {
		operationDetailFactError(
			"operation_tool_result_invalid",
			`ToolInvocation ${tool.tool_invocation_id} result Item owner mismatches.`,
		);
	}
}

export function toolInvocationFromRow(
	tx: StorageReader,
	operationId: string,
	operation: OperationDetailOperation,
	viewBoundary: OperationDetailFacts["view_boundary"],
	options: OperationDetailReadOptions,
): ToolInvocationDetailFact | null {
	const row = readToolInvocationDetailRow(tx, operationId);
	if (!row) return null;
	const terminalContentVisible =
		isTerminalOperation(operation) &&
		(row.tool_id !== "tool:user.input_request" ||
			inputAnswerCommandEventVisibleSync(
				tx,
				row.tool_invocation_id,
				viewBoundary,
			) ||
			// A refusal's ordinary result Item is not a user's answer. Fenced
			// questionnaires have no result Item or terminal result Artifacts.
			(row.result_item_id !== null && operation.outcome !== "success"));
	const directResult = terminalContentVisible
		? jsonValue(row.result_json)
		: undefined;
	const toolKind = options.resolveToolKind?.(row.tool_id);
	const invocationSurface = invocationSurfaceForRow(tx, row);
	const { inputJson, result, sourceModelToolCallId, sourceKind } =
		row.source_model_call_id
			? readModelToolInvocationSource(
					tx,
					row,
					operationId,
					row.source_model_call_id,
					terminalContentVisible,
				)
			: readDirectToolInvocationSource(row, operationId);
	const { operationArtifactPage, operationArtifactIds } =
		readToolInvocationArtifacts(tx, operationId, viewBoundary, terminalContentVisible);
	return {
		tool_invocation_id: row.tool_invocation_id,
		operation_id: row.tool_invocation_id,
		...(toolKind ? { tool_kind: toolKind } : {}),
		tool_id: row.tool_id,
		...(invocationSurface ? { invocation_surface: invocationSurface } : {}),
		operation_status: operation.operation_status,
		outcome: operation.outcome,
		input_json: inputJson,
		result_json: result
			? (result as unknown as JsonValue)
			: directResult === undefined
				? undefined
				: { structured: directResult },
		result,
		result_item_id: terminalContentVisible
			? (row.result_item_id ?? undefined)
			: undefined,
		operation_artifact_ids: operationArtifactIds,
		operation_artifacts_truncated: operationArtifactPage.has_more,
		detail_json: terminalContentVisible
			? jsonValue(row.detail_json)
			: undefined,
		// Refusal/cancellation errors are terminal facts, independent of an answer.
		error_json: isTerminalOperation(operation) ? jsonValue(row.error_json) : undefined,
		conversation_id: row.conversation_id ?? undefined,
		turn_id: row.turn_id ?? undefined,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_snapshot_id: row.graph_snapshot_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
		attempt: row.attempt ?? undefined,
		source_model_call_id: row.source_model_call_id ?? undefined,
		source_tool_call_item_id: row.source_tool_call_item_id ?? undefined,
		source_model_tool_call_id: sourceModelToolCallId,
		source_kind: sourceKind,
		created_at: operation.created_at,
		updated_at: operation.updated_at,
		terminal_at: operation.terminal_at,
	};
}

type ToolInvocationSource = {
	inputJson?: JsonValue;
	result?: ToolResult;
	sourceModelToolCallId?: string;
	sourceKind: ToolInvocationDetailFact["source_kind"];
};

function readToolInvocationDetailRow(
	tx: StorageReader,
	operationId: string,
): OperationDetailToolInvocationSqlRow | undefined {
	return tx.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id, tool.tool_id, tool.source_model_call_id,
			       tool.source_tool_call_item_id, tool.direct_turn_id,
			       tool.direct_node_run_id, tool.direct_input_json, tool.result_item_id,
			       tool.result_json, tool.detail_json, tool.error_json,
			       turn_row.conversation_id, COALESCE(tool.direct_turn_id, model.turn_id) AS turn_id,
			       COALESCE(tool.direct_node_run_id, turn_node.node_run_id) AS node_run_id,
			       COALESCE(direct_node.flow_run_id, turn_node.flow_run_id) AS flow_run_id,
			       COALESCE(direct_node.graph_node_id, turn_node.graph_node_id) AS graph_node_id,
			       COALESCE(direct_node.attempt, turn_node.attempt) AS attempt,
			       COALESCE(direct_flow.graph_snapshot_id, turn_flow.graph_snapshot_id) AS graph_snapshot_id,
			       actor.actor_kind,
			       EXISTS(SELECT 1 FROM agent_spawns spawn JOIN turns spawned_turn ON spawned_turn.turn_id=spawn.child_turn_id
			              WHERE spawned_turn.actor_id=turn_row.actor_id) AS is_spawned_agent
			FROM tool_invocations tool
			LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
			LEFT JOIN turns turn_row ON turn_row.turn_id=COALESCE(tool.direct_turn_id, model.turn_id)
			LEFT JOIN actors actor ON actor.actor_id=turn_row.actor_id
			LEFT JOIN node_runs direct_node ON direct_node.node_run_id=tool.direct_node_run_id
			LEFT JOIN flow_runs direct_flow ON direct_flow.flow_run_id=direct_node.flow_run_id
			LEFT JOIN node_runs turn_node ON turn_node.node_run_id=turn_row.node_run_id
			LEFT JOIN flow_runs turn_flow ON turn_flow.flow_run_id=turn_node.flow_run_id
			WHERE tool.tool_invocation_id=?
		`)
		.get(operationId) as OperationDetailToolInvocationSqlRow | undefined;
}

function readModelToolInvocationSource(
	tx: StorageReader,
	row: OperationDetailToolInvocationSqlRow,
	operationId: string,
	sourceModelCallId: string,
	terminalContentVisible: boolean,
): ToolInvocationSource {
	let inputJson: JsonValue | undefined;
	let result: ToolResult | undefined;
	let sourceModelToolCallId: string | undefined;
	const sourceKind = "model";
	if (!row.source_tool_call_item_id) {
		return operationDetailFactError(
			"operation_tool_source_invalid",
			`Model ToolInvocation ${operationId} has no source Item.`,
		);
	}
	const source = readCurrentModelToolCallItemSync(
		tx,
		row.source_tool_call_item_id,
	);
	if (!source) {
		return operationDetailFactError(
			"operation_tool_source_invalid",
			`ToolInvocation ${operationId} source Item is malformed.`,
		);
	}
	try {
		const exact = readModelToolCallItemSync(tx, {
			model_call_id: sourceModelCallId,
			model_tool_call_id: source.model_tool_call_id,
			tool_id: row.tool_id,
		});
		if (exact.item_id !== row.source_tool_call_item_id) {
			return operationDetailFactError(
				"operation_tool_source_invalid",
				`ToolInvocation ${operationId} source Item identity mismatches.`,
			);
		}
		inputJson = exact.arguments_json;
		sourceModelToolCallId = source.model_tool_call_id;
	} catch (error) {
		throw asOperationDetailFactError(
			error,
			"operation_tool_source_invalid",
			`ToolInvocation ${operationId} source is invalid`,
		);
	}
	if (terminalContentVisible && row.result_item_id) {
		assertToolResultItemLineage(tx, row, row.result_item_id);
		try {
			result = materializeToolResult(
				tx,
				readNormalizedToolResultItemSync(tx, row.result_item_id),
			);
		} catch (error) {
			throw asOperationDetailFactError(
				error,
				"operation_tool_result_invalid",
				`ToolInvocation ${operationId} result is invalid`,
			);
		}
	}
	return { inputJson, result, sourceModelToolCallId, sourceKind };
}

function readDirectToolInvocationSource(
	row: OperationDetailToolInvocationSqlRow,
	operationId: string,
): ToolInvocationSource {
	if ((row.direct_turn_id === null) === (row.direct_node_run_id === null)) {
		return operationDetailFactError(
			"operation_tool_source_invalid",
			`Direct ToolInvocation ${operationId} has contradictory owners.`,
		);
	}
	const sourceKind = row.direct_turn_id ? "direct_turn" : "direct_node";
	const inputJson = jsonValue(row.direct_input_json);
	if (inputJson === undefined) {
		return operationDetailFactError(
			"operation_tool_source_invalid",
			`Direct ToolInvocation ${operationId} has no input.`,
		);
	}
	return { inputJson, sourceKind };
}

function readToolInvocationArtifacts(
	tx: StorageReader,
	operationId: string,
	viewBoundary: OperationDetailFacts["view_boundary"],
	terminalContentVisible: boolean,
) {
	const operationArtifactPage = terminalContentVisible
		? listArtifactLinksForOperationSync(tx, operationId, {
				view_boundary: viewBoundary,
			})
		: { items: [], has_more: false };
	const operationArtifactIds = operationArtifactPage.items.map(
		(link) => link.artifact_id,
	);
	return { operationArtifactPage, operationArtifactIds };
}

export function invocationSurfaceForRow(
	tx: StorageReader,
	row: InvocationOriginRow,
): string | undefined {
	return classifyInvocationSurface({
		fromModelCall: Boolean(row.source_model_call_id),
		nodeKind: row.source_model_call_id || row.direct_node_run_id ? invocationGraphNodeKind(tx, row) : undefined,
		actorKind: row.actor_kind ?? undefined,
		isSpawnedAgent: row.is_spawned_agent === 1,
	});
}

function invocationGraphNodeKind(
	tx: StorageReader,
	row: Pick<InvocationOriginRow, "graph_snapshot_id" | "graph_node_id">,
): GraphDefinition["nodes"][number]["kind"] | undefined {
	if (!row.graph_snapshot_id || !row.graph_node_id) return undefined;
	const snapshot = tx.sqlite
		.prepare(
			"SELECT graph_json FROM graph_snapshots WHERE graph_snapshot_id=?",
		)
		.get(row.graph_snapshot_id) as
		| { graph_json: string }
		| undefined;
	if (!snapshot) return undefined;
	const value = jsonValue(snapshot.graph_json);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const parsed = parseGraphSnapshotDocumentStrict(value);
	if (!parsed.ok) {
		return undefined;
	}
	return parsed.value.graph.nodes.find(
		(node) => node.graph_node_id === row.graph_node_id,
	)?.kind;
}
