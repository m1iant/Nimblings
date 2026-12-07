import { type GraphDefinition, parseGraphSnapshotDocumentStrict } from "../../graph";
import type { ModelResponse } from "../../model";
import type { ToolResult } from "../../tools";
import {
	type FactViewBoundary,
	type JsonValue,
} from "../../core";
import {
	asOperationDetailFactError,
	operationDetailFactError,
} from "./operationDetailFactErrors";
import {
	materializeModelResponseSync,
} from "./modelResponseStore";
import type {
	OperationRow,
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	parseJsonValue,
} from "../utils";
import {
	shellProcessByToolOperationSync,
	shellProcessForVisibleToolSnapshotSync,
	requiredShellProcessByOperationSync,
} from "./shellProcessDetailReader";
import {
	agentSpawnFromRow,
	toolInvocationFromRow,
} from "./operationToolInvocationDetailReader";
import {
	inputRequestFromRow,
	inputSubtypeVisible,
} from "./operationInputRequestDetailReader";

/**
 * Read-only adapter for the current shared-primary-key operation facts.
 *
 * Operation detail is deliberately assembled from these authoritative rows;
 * it must not depend on the retired detail-ref projection or event replay.
 */
export type OperationDetailFacts = {
	view_boundary: FactViewBoundary;
	operation: OperationDetailOperation;
	modelCall?: ModelCallDetailFact;
	modelResponse?: ModelResponse;
	toolInvocation?: ToolInvocationDetailFact;
	agentSpawn?: AgentSpawnDetailFact;
	inputRequest?: InputRequestDetailFact;
	typeScriptExecution?: TypeScriptExecutionDetailFact;
	shellProcess?: ShellProcessDetailFact;
};

export type OperationDetailOperation = {
	operation_id: string;
	operation_kind: OperationRow["operation_kind"];
	operation_status: OperationRow["operation_status"];
	outcome?: OperationRow["outcome"];
	created_at: string;
	started_at?: string;
	updated_at: string;
	terminal_at?: string;
};

export type ModelCallDetailFact = {
	model_call_id: string;
	operation_id: string;
	provider_id: string;
	model_id: string;
	call_ordinal: number;
	operation_status: string;
	outcome?: string;
	response_first_item_id?: string;
	response_last_item_id?: string;
	response_first_item_ordinal?: number;
	response_last_item_ordinal?: number;
	response_item_count: number;
	usage_json?: JsonValue;
	stop_reason?: string;
	error_json?: JsonValue;
	actor_id?: string;
	conversation_id: string;
	turn_id: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_snapshot_id?: string;
	graph_node_id?: string;
	attempt?: number;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
};

export type ToolInvocationDetailFact = {
	tool_invocation_id: string;
	operation_id: string;
	tool_kind?: string;
	tool_id: string;
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	input_json?: JsonValue;
	result_json?: JsonValue;
	result?: ToolResult;
	result_item_id?: string;
	operation_artifact_ids: string[];
	operation_artifacts_truncated: boolean;
	detail_json?: JsonValue;
	error_json?: JsonValue;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_snapshot_id?: string;
	graph_node_id?: string;
	attempt?: number;
	source_model_call_id?: string;
	source_tool_call_item_id?: string;
	source_model_tool_call_id?: string;
	source_kind: "model" | "direct_turn" | "direct_node";
	created_at: string;
	updated_at: string;
	terminal_at?: string;
};

export type InputRequestDetailFact = {
	input_request_id: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_node_id?: string;
	conversation_id?: string;
	turn_id?: string;
	source_kind: "model_tool_call" | "input_node";
	status: "pending" | "answered" | "cancelled";
	arguments_json: JsonValue;
	question: string;
	answer_label?: string;
	answer?: JsonValue;
	answer_command_id?: string;
	answer_result_kind?: "conversation_item" | "direct_result";
	answer_result_item_id?: string;
	tool_invocation_id: string;
	model_call_id?: string;
	created_at: string;
	answered_at?: string;
	cancelled_at?: string;
};

export type AgentSpawnDetailFact = {
	agent_spawn_id: string;
	parent_actor_id: string;
	parent_conversation_id: string;
	parent_turn_id: string;
	child_actor_id: string;
	child_actor_kind: "ordinary" | "teammate" | "nimbling";
	child_teammate_id?: string;
	child_conversation_id: string;
	child_turn_id: string;
	child_turn_status: string;
	child_turn_ordinal: number;
	child_created_at: string;
	child_started_at?: string;
	child_terminal_at?: string;
};

export type TypeScriptExecutionDetailFact = {
	typescript_execution_id: string;
	operation_id: string;
	operation_status: string;
	outcome?: string;
	input_json: JsonValue;
	result_json?: JsonValue;
	diagnostics_json?: JsonValue;
	flow_run_id: string;
	node_run_id: string;
	graph_snapshot_id: string;
	graph_node_id: string;
	attempt: number;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
};

export type ShellProcessDetailFact = {
	process_ref: string;
	origin_tool_invocation_id: string;
	operation: OperationDetailOperation;
	tool_id: "tool:shell.exec";
	invocation_surface?: string;
	command: string;
	cwd?: string;
	shell?: string;
	readiness_json?: JsonValue;
	cleanup_policy?: ShellCleanupPolicy;
	terminal?: ShellProcessTerminalFact;
	stdout?: ShellStoredOutputFact;
	stderr?: ShellStoredOutputFact;
	diagnostics_json?: JsonValue;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_snapshot_id?: string;
	graph_node_id?: string;
	model_call_id?: string;
};

export type ShellCleanupPolicy = {
	kill_on_flow_terminal?: boolean;
	kill_on_session_close?: boolean;
};

export type ShellStoredOutputFact = {
	bytes: number;
	truncated: boolean;
	tail?: string;
};

export type ShellProcessTerminalFact =
	| { kind: "exit"; exit_code: number; timed_out: false }
	| { kind: "signal"; signal: string; timed_out: false }
	| {
			kind: "timeout";
			timed_out: true;
			exit_code?: number;
			signal?: string;
	  }
	| { kind: "cancelled" }
	| { kind: "interrupted" }
	| { kind: "unknown" }
	| { kind: "crashed" };

export async function readOperationDetailFacts(
	db: SessionDbHandle,
	operationId: string,
	options: OperationDetailReadOptions = {},
): Promise<OperationDetailFacts | null> {
	return db.transaction((tx) =>
		readOperationDetailFactsSync(tx, operationId, options),
	);
}

export type OperationDetailReadOptions = {
	/** Exact current runtime Tool owner. Missing registrations are omitted. */
	resolveToolKind?: (toolId: string) => string | undefined;
};

export function readOperationDetailFactsSync(
	tx: StorageReader,
	operationId: string,
	options: OperationDetailReadOptions = {},
): OperationDetailFacts | null {
	const raw = tx.sqlite
		.prepare(`
			SELECT operation_id, operation_kind, operation_status, outcome,
			       created_at, started_at, updated_at, terminal_at
			FROM operations WHERE operation_id=?
		`)
		.get(operationId) as FreshOperationSqlRow | undefined;
	if (!raw) return null;
	const operation = operationFromFreshRow(raw);
	return readOperationDetailFactsForBoundarySync(
		tx,
		operationId,
		operation,
		{ kind: "current_latest" },
		options,
	);
}

export function readOperationDetailFactsForBoundarySync(
	tx: StorageReader,
	operationId: string,
	operation: OperationDetailOperation,
	viewBoundary: OperationDetailFacts["view_boundary"],
	options: OperationDetailReadOptions = {},
	readSnapshotOperation?: (
		operationId: string,
	) => OperationDetailOperation | null,
): OperationDetailFacts {
	assertExactOperationSubtype(tx, operation);
	if (operation.operation_kind === "model") {
		const modelCall = modelCallFromRow(tx, operationId, operation);
		if (!modelCall) {
			return operationDetailFactError(
				"operation_subtype_invalid",
				`Model Operation ${operationId} has no ModelCall child.`,
			);
		}
		let modelResponse: ModelResponse | undefined;
		if (isTerminalOperation(operation)) {
			try {
				modelResponse =
					materializeModelResponseSync(tx, operationId) ?? undefined;
			} catch (error) {
				throw asOperationDetailFactError(
					error,
					"operation_model_response_invalid",
					`ModelCall ${operationId} response is invalid`,
				);
			}
			if (operation.outcome === "success" && !modelResponse) {
				return operationDetailFactError(
					"operation_model_response_invalid",
					`Successful ModelCall ${operationId} has no response.`,
				);
			}
		}
		return {
			view_boundary: viewBoundary,
			operation,
			modelCall,
			...(modelResponse ? { modelResponse } : {}),
		};
	}
	if (operation.operation_kind === "typescript") {
		const typeScriptExecution = typeScriptExecutionFromRow(
			tx,
			operationId,
			operation,
		);
		if (!typeScriptExecution) {
			return operationDetailFactError(
				"operation_subtype_invalid",
				`TypeScript Operation ${operationId} has no TypeScriptExecution child.`,
			);
		}
		return {
			view_boundary: viewBoundary,
			operation,
			typeScriptExecution,
		};
	}
	if (operation.operation_kind === "shell") {
		return {
			view_boundary: viewBoundary,
			operation,
			shellProcess: requiredShellProcessByOperationSync(
				tx,
				operationId,
				operation,
				viewBoundary,
			),
		};
	}
	const toolInvocation = toolInvocationFromRow(
		tx,
		operationId,
		operation,
		viewBoundary,
		options,
	);
	if (!toolInvocation) {
		return operationDetailFactError(
			"operation_subtype_invalid",
			`Tool Operation ${operationId} has no ToolInvocation child.`,
		);
	}
	const inputRequestVisible = inputSubtypeVisible(
		tx,
		toolInvocation,
		viewBoundary,
	);
	const inputRequest = inputRequestVisible
		? inputRequestFromRow(tx, toolInvocation, viewBoundary)
		: null;
	// A questionnaire refused before it asked (invalid, denied or stopped first) never had an InputRequest.
	const askedUser = operation.operation_status === "running" || operation.outcome === "success";
	if (
		(inputRequestVisible || viewBoundary.kind === "current_latest" || isTerminalOperation(operation)) &&
		toolInvocation.tool_id === "tool:user.input_request" &&
		!inputRequest &&
		askedUser
	) {
		return operationDetailFactError(
			"operation_subtype_invalid",
			`Input ToolInvocation ${operationId} has no InputRequest child.`,
		);
	}
	const shellProcess =
		viewBoundary.kind === "current_latest"
			? shellProcessByToolOperationSync(
					tx,
					toolInvocation.tool_invocation_id,
				)
			: readSnapshotOperation
				? shellProcessForVisibleToolSnapshotSync(
						tx,
						toolInvocation,
						viewBoundary,
						readSnapshotOperation,
					)
				: null;
	const agentSpawn =
		toolInvocation.tool_id === "tool:agent.spawn"
			? agentSpawnFromRow(tx, toolInvocation, operation, viewBoundary)
			: null;
	return {
		view_boundary: viewBoundary,
		operation,
		toolInvocation,
		...(inputRequest ? { inputRequest } : {}),
		...(agentSpawn ? { agentSpawn } : {}),
		...(shellProcess ? { shellProcess } : {}),
	};
}

/** Reads the selected immutable GraphSnapshot payload from its Fresh owner. */
export async function readGraphSnapshotPayload(
	db: StorageReader,
	graphSnapshotId: string,
): Promise<GraphDefinition | null> {
	const row = db.sqlite
		.prepare(
			"SELECT graph_json FROM graph_snapshots WHERE graph_snapshot_id=?",
		)
		.get(graphSnapshotId) as
		| { graph_json: string }
		| undefined;
	if (!row) return null;
	const value = jsonValue(row.graph_json);
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const parsed = parseGraphSnapshotDocumentStrict(value);
	if (!parsed.ok) {
		return null;
	}
	return parsed.value.graph;
}

export type ShellProcessListOptions = {
	afterProcessRef?: string;
	flowRunId?: string;
	limit?: number;
};

function assertExactOperationSubtype(
	tx: StorageReader,
	operation: OperationDetailOperation,
): void {
	const counts = tx.sqlite
		.prepare(`
			SELECT
			  EXISTS(SELECT 1 FROM model_calls WHERE model_call_id=@id) AS model_count,
			  EXISTS(SELECT 1 FROM tool_invocations WHERE tool_invocation_id=@id) AS tool_count,
			  EXISTS(SELECT 1 FROM typescript_executions
			         WHERE typescript_execution_id=@id) AS typescript_count,
			  EXISTS(SELECT 1 FROM shell_processes WHERE process_ref=@id) AS shell_count
		`)
		.get({ id: operation.operation_id }) as {
		model_count: number;
		tool_count: number;
		typescript_count: number;
		shell_count: number;
	};
	const present = {
		model: counts.model_count,
		tool: counts.tool_count,
		typescript: counts.typescript_count,
		shell: counts.shell_count,
	};
	const total = Object.values(present).reduce((sum, value) => sum + value, 0);
	if (total !== 1 || present[operation.operation_kind] !== 1) {
		operationDetailFactError(
			"operation_subtype_invalid",
			`Operation ${operation.operation_id} has an invalid shared-PK subtype.`,
		);
	}
}

export function isTerminalOperation(
	operation: OperationDetailOperation,
): boolean {
	return (
		operation.operation_status === "finished" ||
		operation.operation_status === "crashed"
	);
}

export function requiredJsonValue(
	text: string,
	code: Parameters<typeof operationDetailFactError>[0],
	diagnostic: string,
): JsonValue {
	const value = jsonValue(text);
	if (value === undefined) return operationDetailFactError(code, diagnostic);
	return value;
}

function modelCallFromRow(
	tx: StorageReader,
	operationId: string,
	operation: OperationDetailOperation,
): ModelCallDetailFact | null {
	const row = tx.sqlite
		.prepare(`
			SELECT model.model_call_id, model.turn_id, model.call_ordinal,
			       model.provider_id, model.model_id,
			       model.response_first_item_id, model.response_last_item_id,
			       model.usage_json, model.stop_reason, model.error_json,
			       COALESCE(turn_row.actor_id, conversation.owner_actor_id) AS actor_id,
			       turn_row.conversation_id, node_run.node_run_id, node_run.flow_run_id,
			       node_run.graph_node_id, node_run.attempt, flow_run.graph_snapshot_id,
			       first_item.item_ordinal AS response_first_item_ordinal,
			       last_item.item_ordinal AS response_last_item_ordinal
			FROM model_calls model
			JOIN turns turn_row ON turn_row.turn_id=model.turn_id
			JOIN conversations conversation
			  ON conversation.conversation_id=turn_row.conversation_id
			LEFT JOIN node_runs node_run ON node_run.node_run_id=turn_row.node_run_id
			LEFT JOIN flow_runs flow_run ON flow_run.flow_run_id=node_run.flow_run_id
			LEFT JOIN conversation_items first_item
			  ON first_item.item_id=model.response_first_item_id
			LEFT JOIN conversation_items last_item
			  ON last_item.item_id=model.response_last_item_id
			WHERE model.model_call_id=?
		`)
		.get(operationId) as FreshModelCallSqlRow | undefined;
	if (!row) return null;
	const terminalContentVisible = isTerminalOperation(operation);
	return {
		model_call_id: row.model_call_id,
		operation_id: row.model_call_id,
		provider_id: row.provider_id,
		model_id: row.model_id,
		call_ordinal: row.call_ordinal,
		operation_status: operation.operation_status,
		outcome: operation.outcome,
		response_first_item_id: terminalContentVisible
			? (row.response_first_item_id ?? undefined)
			: undefined,
		response_last_item_id: terminalContentVisible
			? (row.response_last_item_id ?? undefined)
			: undefined,
		response_first_item_ordinal: terminalContentVisible
			? (row.response_first_item_ordinal ?? undefined)
			: undefined,
		response_last_item_ordinal: terminalContentVisible
			? (row.response_last_item_ordinal ?? undefined)
			: undefined,
		response_item_count:
			!terminalContentVisible ||
			row.response_first_item_ordinal === null ||
			row.response_last_item_ordinal === null
				? 0
				: row.response_last_item_ordinal - row.response_first_item_ordinal + 1,
		usage_json: terminalContentVisible ? jsonValue(row.usage_json) : undefined,
		stop_reason: terminalContentVisible
			? (row.stop_reason ?? undefined)
			: undefined,
		error_json: terminalContentVisible ? jsonValue(row.error_json) : undefined,
		actor_id: row.actor_id ?? undefined,
		conversation_id: row.conversation_id,
		turn_id: row.turn_id,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_snapshot_id: row.graph_snapshot_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
		attempt: row.attempt ?? undefined,
		created_at: operation.created_at,
		updated_at: operation.updated_at,
		terminal_at: operation.terminal_at,
	};
}

export type InputRequestLifecycle = {
	status: "pending" | "answered" | "cancelled";
	created_at: string;
	answered_at?: string;
	cancelled_at?: string;
};

export type VisibleInputAnswerCommand = {
	command_id: string;
	answer_json: string;
};

function typeScriptExecutionFromRow(
	tx: StorageReader,
	operationId: string,
	operation: OperationDetailOperation,
): TypeScriptExecutionDetailFact | null {
	const row = tx.sqlite
		.prepare(`
			SELECT execution.typescript_execution_id, execution.node_run_id,
			       execution.input_json, execution.result_json,
			       execution.diagnostics_json,
			       node_run.flow_run_id, node_run.graph_node_id, node_run.attempt,
			       flow_run.graph_snapshot_id
			FROM typescript_executions execution
			JOIN node_runs node_run ON node_run.node_run_id=execution.node_run_id
			JOIN flow_runs flow_run ON flow_run.flow_run_id=node_run.flow_run_id
			WHERE execution.typescript_execution_id=?
		`)
		.get(operationId) as FreshTypeScriptExecutionSqlRow | undefined;
	if (!row) return null;
	return {
		typescript_execution_id: row.typescript_execution_id,
		operation_id: row.typescript_execution_id,
		operation_status: operation.operation_status,
		outcome: operation.outcome,
		input_json: requiredJsonValue(
			row.input_json,
			"operation_typescript_invalid",
			`TypeScriptExecution ${operationId} input is invalid`,
		),
		result_json: isTerminalOperation(operation)
			? jsonValue(row.result_json)
			: undefined,
		diagnostics_json: isTerminalOperation(operation)
			? jsonValue(row.diagnostics_json)
			: undefined,
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
		graph_snapshot_id: row.graph_snapshot_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		created_at: operation.created_at,
		updated_at: operation.updated_at,
		terminal_at: operation.terminal_at,
	};
}

export function operationFromFreshRow(
	row: FreshOperationSqlRow,
): OperationDetailOperation {
	return {
		operation_id: row.operation_id,
		operation_kind: row.operation_kind,
		operation_status: row.operation_status,
		outcome: row.outcome ?? undefined,
		created_at: row.created_at,
		started_at: row.started_at ?? undefined,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at ?? undefined,
	};
}

export function jsonValue(text: string | null | undefined): JsonValue | undefined {
	return parseJsonValue(text);
}

export function asRecord(
	value: JsonValue | undefined,
): Record<string, JsonValue> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: undefined;
}

type FreshOperationSqlRow = {
	operation_id: string;
	operation_kind: OperationRow["operation_kind"];
	operation_status: OperationRow["operation_status"];
	outcome: OperationRow["outcome"] | null;
	created_at: string;
	started_at: string | null;
	updated_at: string;
	terminal_at: string | null;
};

type FreshModelCallSqlRow = {
	model_call_id: string;
	turn_id: string;
	call_ordinal: number;
	provider_id: string;
	model_id: string;
	response_first_item_id: string | null;
	response_last_item_id: string | null;
	usage_json: string | null;
	stop_reason: string | null;
	error_json: string | null;
	actor_id: string | null;
	conversation_id: string;
	node_run_id: string | null;
	flow_run_id: string | null;
	graph_node_id: string | null;
	graph_snapshot_id: string | null;
	attempt: number | null;
	response_first_item_ordinal: number | null;
	response_last_item_ordinal: number | null;
};

export type OperationDetailToolInvocationSqlRow = {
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
	conversation_id: string | null;
	turn_id: string | null;
	node_run_id: string | null;
	flow_run_id: string | null;
	graph_node_id: string | null;
	graph_snapshot_id: string | null;
	attempt: number | null;
	actor_kind: string | null;
	is_spawned_agent: number;
};

export type InvocationOriginRow = Pick<
	OperationDetailToolInvocationSqlRow,
	| "source_model_call_id"
	| "direct_node_run_id"
	| "graph_snapshot_id"
	| "graph_node_id"
	| "actor_kind"
	| "is_spawned_agent"
>;

type FreshTypeScriptExecutionSqlRow = {
	typescript_execution_id: string;
	node_run_id: string;
	input_json: string;
	result_json: string | null;
	diagnostics_json: string | null;
	flow_run_id: string;
	graph_node_id: string;
	attempt: number;
	graph_snapshot_id: string;
};

export type ShellProcessSqlRow = {
	process_ref: string;
	origin_tool_invocation_id: string;
	command: string;
	cwd: string | null;
	shell: string | null;
	readiness_json: string | null;
	exit_code: number | null;
	signal: string | null;
	timed_out: number | null;
	stdout_bytes: number;
	stderr_bytes: number;
	stdout_truncated: number;
	stderr_truncated: number;
	stdout_tail: string | null;
	stderr_tail: string | null;
	diagnostics_json: string | null;
	operation_status: OperationRow["operation_status"];
	outcome: OperationRow["outcome"] | null;
	created_at: string;
	started_at: string | null;
	updated_at: string;
	terminal_at: string | null;
	direct_input_json: string | null;
	source_input_json: string | null;
	source_model_call_id: string | null;
	direct_node_run_id: string | null;
	actor_kind: string | null;
	is_spawned_agent: number;
	turn_id: string | null;
	conversation_id: string | null;
	node_run_id: string | null;
	flow_run_id: string | null;
	graph_node_id: string | null;
	graph_snapshot_id: string | null;
};
