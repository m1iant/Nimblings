import { type JsonValue, materializeUserVisibleRuntimeText } from "../../core";
import type {
	IntrospectionIncludeContent,
	IntrospectionListPage,
	IntrospectionListRequest,
	IntrospectionListScanBoundary,
	IntrospectionQueryFilter,
	IntrospectionReadFacade,
} from "../../introspection";
import type {
	ModelCallDetailFact,
	OperationDetailFacts,
	ToolInvocationDetailFact,
	TypeScriptExecutionDetailFact,
} from "../operations/operationDetailFactReader";
import {
	listIntrospectionAgentSpawnsSync,
} from "./introspectionHistoryListReadPlans";
import { readIntrospectionOperationListFactsSync } from "./introspectionOperationListReadPlan";
import { listMatchingOperationsSync } from "./operations";
import type {
	ListOperationsInput,
	OperationListPage,
} from "./operations";
import {
	listOperationsSync,
} from "./operations";
import type {
	OperationRow,
	StorageTransaction,
	StorageReader,
} from "../types";

export function createStorageIntrospectionReadFacade(
	tx: StorageReader,
	options: { snapshotEventSeq?: number; matchOperationsBeforeLimit?: boolean } = {},
): IntrospectionReadFacade {
	const snapshotEventSeq = options.snapshotEventSeq;
	const listOperations = options.matchOperationsBeforeLimit ? listMatchingOperationsSync : listOperationsSync;
	return {
		listOperations(request) {
			const eventSeq = operationBoundaryEventSeq(tx, snapshotEventSeq);
			const plan = operationListPlan(request.filter);
			if (!plan.matches) return emptyListPage();
			const page = listOperations(tx, {
				...plan.input,
				through_event_seq: eventSeq,
				scan_before_event_seq: descendingEventBoundary(request.scan_boundary),
				limit: request.limit,
			});
			return operationJsonPage(page, (row) =>
				toJson(operationListIntrospectionRow(row, eventSeq)),
			);
		},
		listTypeScriptExecutions(request) {
			const page = listOperationAggregatesAtBoundary(tx, snapshotEventSeq, request, {
				operation_kind: "typescript",
			}, listOperations);
			return mapListPage(page, (facts) =>
				toJson(
					typeScriptFactIntrospectionRow(
						facts.typeScriptExecution as TypeScriptExecutionDetailFact,
						facts.view_boundary,
						request.include_content,
					),
				),
			);
		},
		listToolInvocations(request) {
			const page = listOperationAggregatesAtBoundary(tx, snapshotEventSeq, request, {
				operation_kind: "tool",
			}, listOperations);
			return mapListPage(page, (facts) =>
				toJson(
					toolFactIntrospectionRow(
						facts.toolInvocation as ToolInvocationDetailFact,
						facts.view_boundary,
						request.include_content,
					),
				),
			);
		},
		listModelCalls(request) {
			const page = listOperationAggregatesAtBoundary(tx, snapshotEventSeq, request, {
				operation_kind: "model",
			}, listOperations);
			return mapListPage(page, (facts) =>
				toJson(
					modelFactIntrospectionRow(
						facts.modelCall as ModelCallDetailFact,
						facts.view_boundary,
					),
				),
			);
		},
		listAgentSpawns(request) {
			return listIntrospectionAgentSpawnsSync(tx, {
				filter: request.filter,
				limit: request.limit,
				through_event_seq: operationBoundaryEventSeq(tx, snapshotEventSeq),
			}).map(toJson);
		},
	};
}

type TypedListPage<T> = {
	items: readonly T[];
	inspected_count: number;
	search_exhausted: boolean;
	next_scan_boundary?: IntrospectionListScanBoundary;
};

function emptyTypedListPage<T>(): TypedListPage<T> {
	return { items: [], inspected_count: 0, search_exhausted: true };
}

function emptyListPage(): IntrospectionListPage {
	return emptyTypedListPage();
}

function descendingEventBoundary(
	boundary: IntrospectionListScanBoundary | undefined,
): number | undefined {
	if (!boundary) return undefined;
	if (boundary.kind !== "event_seq" || boundary.direction !== "descending") {
		throw new Error("Introspection continuation has the wrong normalized order.");
	}
	return boundary.event_seq;
}

function mapListPage<T>(
	page: TypedListPage<T>,
	map: (item: T) => JsonValue,
): IntrospectionListPage {
	return { ...page, items: page.items.map(map) };
}

function operationJsonPage(
	page: OperationListPage,
	map: (item: OperationRow) => JsonValue,
): IntrospectionListPage {
	return {
		items: page.items.map(map),
		inspected_count: page.inspected_count,
		search_exhausted: page.search_exhausted,
		...(page.next_before_event_seq === undefined
			? {}
			: {
					next_scan_boundary: {
						kind: "event_seq",
						direction: "descending",
						event_seq: page.next_before_event_seq,
					} as const,
				}),
	};
}

function operationBoundaryEventSeq(
	tx: StorageReader,
	snapshotEventSeq: number | undefined,
): number {
	if (snapshotEventSeq !== undefined) return snapshotEventSeq;
	return (
		tx.sqlite
			.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events")
			.get() as { event_seq: number }
	).event_seq;
}

export function modelCallRequestEventSeq(
	tx: StorageReader,
	modelCallId: string,
): number {
	const row = tx.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE event_type='operation.starting' AND operation_id=?
			ORDER BY event_seq
			LIMIT 1
		`)
		.get(modelCallId) as { event_seq: number } | undefined;
	if (!row) {
		throw new Error(
			`ModelCall ${modelCallId} has no registered request boundary.`,
		);
	}
	return row.event_seq;
}

type OperationListPlan =
	| { matches: true; input: ListOperationsInput }
	| { matches: false };

function operationListPlan(
	filter: IntrospectionQueryFilter | undefined,
): OperationListPlan {
	const operationIds = [
		filter?.operation_id,
		filter?.model_call_id,
		filter?.tool_invocation_id,
		filter?.typescript_execution_id,
	].filter((value): value is string => value !== undefined);
	const operationId = operationIds[0];
	if (operationId && operationIds.some((value) => value !== operationId)) {
		return { matches: false };
	}
	return {
		matches: true,
		input: {
			operation_id: operationId,
			actor_id: filter?.actor_id,
			flow_run_id: filter?.flow_run_id,
			conversation_id: filter?.conversation_id,
			turn_id: filter?.turn_id,
			node_run_id: filter?.node_run_id,
			graph_snapshot_id: filter?.graph_snapshot_id,
			graph_node_id: filter?.graph_node_id,
			operation_kind: isOperationKind(filter?.operation_kind)
				? filter.operation_kind
				: undefined,
			operation_status: isOperationStatus(filter?.operation_status)
				? filter.operation_status
				: undefined,
			outcome: isOperationOutcome(filter?.outcome) ? filter.outcome : undefined,
			tool_id: filter?.tool_id,
			source_kind:
				filter?.source_kind === "model" ||
				filter?.source_kind === "direct_turn" ||
				filter?.source_kind === "direct_node"
					? filter.source_kind
					: undefined,
			invocation_surface: filter?.invocation_surface,
			provider_id: filter?.provider_id,
			model_id: filter?.model_id,
			after_event_seq: filter?.after_event_seq,
			before_event_seq: filter?.before_event_seq,
		},
	};
}

function listOperationAggregatesAtBoundary(
	tx: StorageReader,
	snapshotEventSeq: number | undefined,
	request: IntrospectionListRequest,
	extra: Pick<ListOperationsInput, "operation_kind">,
	listOperations: typeof listOperationsSync,
	): TypedListPage<OperationDetailFacts> {
	const eventSeq = operationBoundaryEventSeq(tx, snapshotEventSeq);
	const plan = operationListPlan(request.filter);
	if (!plan.matches) return emptyTypedListPage();
	const page = listOperations(tx, {
		...plan.input,
		...extra,
		through_event_seq: eventSeq,
		scan_before_event_seq: descendingEventBoundary(request.scan_boundary),
		limit: request.limit,
	});
	const items = readIntrospectionOperationListFactsSync(
		tx,
		page.items,
		eventSeq,
		request.include_content,
	);
	return {
		items,
		inspected_count: page.inspected_count,
		search_exhausted: page.search_exhausted,
		...(page.next_before_event_seq === undefined
			? {}
			: {
					next_scan_boundary: {
						kind: "event_seq",
						direction: "descending",
						event_seq: page.next_before_event_seq,
					} as const,
				}),
	};
}

function operationListIntrospectionRow(
	row: OperationRow,
	eventSeq: number,
): Record<string, unknown> {
	return {
		view_boundary: { kind: "event_snapshot", event_seq: eventSeq },
		...row,
	};
}

function toolFactIntrospectionRow(
	row: ToolInvocationDetailFact,
	viewBoundary: OperationDetailFacts["view_boundary"],
	includeContent: IntrospectionIncludeContent,
): Record<string, unknown> {
	return {
		view_boundary: viewBoundary,
		tool_invocation_id: row.tool_invocation_id,
		operation_id: row.operation_id,
		tool_id: row.tool_id,
		source_kind: row.source_kind,
		invocation_surface: row.invocation_surface,
		operation_status: row.operation_status,
		outcome: row.outcome,
		source: {
			kind: row.source_kind,
			model_call_id: row.source_model_call_id,
			tool_call_item_id: row.source_tool_call_item_id,
			model_tool_call_id: row.source_model_tool_call_id,
		},
		input: {
			present: row.input_json !== undefined,
			value_kind: jsonValueKind(row.input_json),
			...(includeContent === "preview" && row.input_json !== undefined
				? { value: row.input_json }
				: {}),
		},
		result: {
			present: row.result_json !== undefined,
			value_kind: jsonValueKind(row.result_json),
			result_item_id:
				includeContent === "refs" ? row.result_item_id : undefined,
			operation_artifact_ids:
				includeContent === "refs" ? row.operation_artifact_ids : undefined,
			...(includeContent === "preview" && row.result_json !== undefined
				? { value: row.result_json }
				: {}),
		},
		provenance: {
			conversation_id: row.conversation_id,
			turn_id: row.turn_id,
			flow_run_id: row.flow_run_id,
			node_run_id: row.node_run_id,
			graph_snapshot_id: row.graph_snapshot_id,
			graph_node_id: row.graph_node_id,
			attempt: row.attempt,
		},
		created_at: row.created_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at,
	};
}

function typeScriptFactIntrospectionRow(
	row: TypeScriptExecutionDetailFact,
	viewBoundary: OperationDetailFacts["view_boundary"],
	includeContent: IntrospectionIncludeContent,
): Record<string, unknown> {
	return {
		view_boundary: viewBoundary,
		typescript_execution_id: row.typescript_execution_id,
		operation_id: row.operation_id,
		operation_status: row.operation_status,
		outcome: row.outcome,
		input: {
			value_kind: jsonValueKind(row.input_json),
			...(includeContent === "preview" ? { value: row.input_json } : {}),
		},
		result: {
			present: row.result_json !== undefined,
			value_kind: jsonValueKind(row.result_json),
			...(includeContent === "preview" && row.result_json !== undefined
				? { value: row.result_json }
				: {}),
		},
		diagnostics: {
			present: row.diagnostics_json !== undefined,
			count: jsonArray(row.diagnostics_json).length,
		},
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
		graph_snapshot_id: row.graph_snapshot_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		created_at: row.created_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at,
	};
}

function isOperationKind(
	value: string | undefined,
): value is OperationRow["operation_kind"] {
	return (
		value === "model" ||
		value === "tool" ||
		value === "typescript" ||
		value === "shell"
	);
}

function isOperationStatus(
	value: string | undefined,
): value is OperationRow["operation_status"] {
	return (
		value === "starting" ||
		value === "running" ||
		value === "finished" ||
		value === "crashed"
	);
}

function isOperationOutcome(
	value: string | undefined,
): value is NonNullable<OperationRow["outcome"]> {
	return (
		value === "success" ||
		value === "failure" ||
		value === "denied" ||
		value === "invalid" ||
		value === "cancelled" ||
		value === "interrupted" ||
		value === "unknown"
	);
}

function modelFactIntrospectionRow(
	row: ModelCallDetailFact,
	viewBoundary: OperationDetailFacts["view_boundary"],
): Record<string, unknown> {
	const stopReason = row.stop_reason
		? materializeUserVisibleRuntimeText(row.stop_reason)
		: undefined;
	return {
		view_boundary: viewBoundary,
		model_call_id: row.model_call_id,
		operation_id: row.operation_id,
		provider_id: row.provider_id,
		model_id: row.model_id,
		operation_status: row.operation_status,
		outcome: row.outcome,
		call_ordinal: row.call_ordinal,
		response: {
			has_response_items: row.response_first_item_id !== undefined,
			...(row.response_first_item_id
				? {
						response_first_item_id: row.response_first_item_id,
						response_last_item_id: row.response_last_item_id,
					}
				: {}),
			first_item_ordinal: row.response_first_item_ordinal,
			last_item_ordinal: row.response_last_item_ordinal,
			item_count: row.response_item_count,
		},
		provenance: {
			actor_id: row.actor_id,
			conversation_id: row.conversation_id,
			turn_id: row.turn_id,
			flow_run_id: row.flow_run_id,
			node_run_id: row.node_run_id,
			graph_snapshot_id: row.graph_snapshot_id,
			graph_node_id: row.graph_node_id,
		},
		usage_present: row.usage_json !== undefined,
		stop_reason: stopReason?.text,
		stop_reason_omitted: stopReason?.omitted || undefined,
		stop_reason_omitted_chars: stopReason?.omittedChars || undefined,
		error_present: row.error_json !== undefined,
		created_at: row.created_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at,
	};
}

function jsonArray(value: JsonValue | undefined): JsonValue[] {
	return Array.isArray(value) ? value : [];
}

function jsonValueKind(value: JsonValue | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function toJson(value: unknown): JsonValue {
	const serialized = JSON.stringify(value);
	if (serialized === undefined) {
		throw new Error("Introspection projection must be JSON-serializable.");
	}
	// JSON.parse already guarantees the exact JsonValue grammar. Revalidating
	// the parsed tree through the recursively branching generic Zod union made a
	// bounded 100-event timeline page consume the runtime thread exponentially.
	return JSON.parse(serialized) as JsonValue;
}
