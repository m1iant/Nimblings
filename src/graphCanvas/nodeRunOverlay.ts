import type {
	CanvasBuildContext,
	GraphCanvasInputRequestInput,
	GraphCanvasNodeRunInput,
	GraphCanvasOperationInput,
	GraphCanvasOutputEmissionInput,
} from "./buildCanvas";
import type {
	GraphNodeMarkerDTO,
	GraphNodeRuntimeOverlayDTO,
	GraphVisualBadgeDTO,
} from "./canvasDto";
import {
	inputRequestRef,
	nodeRunRef,
	operationRef,
	outputEmissionRef,
} from "./canvasRefs";
import type { FlowRunNodeExecutionState } from "./executionState";

export function groupActiveOperationsByNodeRunId(
	operations: readonly GraphCanvasOperationInput[],
): Map<string, GraphCanvasOperationInput[]> {
	const grouped = new Map<string, GraphCanvasOperationInput[]>();
	for (const operation of operations) {
		if (!operation.node_run_id) continue;
		pushGrouped(grouped, operation.node_run_id, operation);
	}
	return grouped;
}

export function groupActiveOperationsByGraphNodeId(
	operations: readonly GraphCanvasOperationInput[],
): Map<string, GraphCanvasOperationInput[]> {
	const grouped = new Map<string, GraphCanvasOperationInput[]>();
	for (const operation of operations) {
		if (!operation.graph_node_id) continue;
		pushGrouped(grouped, operation.graph_node_id, operation);
	}
	return grouped;
}

export function groupPendingInputsByGraphNodeId(
	requests: readonly GraphCanvasInputRequestInput[],
): Map<string, GraphCanvasInputRequestInput[]> {
	const grouped = new Map<string, GraphCanvasInputRequestInput[]>();
	for (const request of requests) {
		if (request.status === "answered") continue;
		pushGrouped(grouped, request.graph_node_id, request);
	}
	return grouped;
}

export function groupOutputsByGraphNodeId(
	outputs: readonly GraphCanvasOutputEmissionInput[],
): Map<string, GraphCanvasOutputEmissionInput[]> {
	const grouped = new Map<string, GraphCanvasOutputEmissionInput[]>();
	for (const output of outputs)
		pushGrouped(grouped, output.graph_node_id, output);
	return grouped;
}

export function pushGrouped<TKey, T>(
	grouped: Map<TKey, T[]>,
	key: TKey,
	value: T,
): void {
	const values = grouped.get(key);
	if (values) values.push(value);
	else grouped.set(key, [value]);
}

export function nodeRunOverlay(
	input: CanvasBuildContext,
	nodeRun: GraphCanvasNodeRunInput | undefined,
	activeOperations: readonly GraphCanvasOperationInput[],
	executionState: FlowRunNodeExecutionState,
): GraphNodeRuntimeOverlayDTO {
	return {
		node_run_id: nodeRun?.node_run_id,
		status: nodeRun?.status,
		execution_state: executionState,
		current: nodeRun ? isCurrentNodeStatus(nodeRun.status) : false,
		waiting_kind: nodeRun ? waitingKind(nodeRun.status) : undefined,
		...(nodeRun?.needs_user_input ? { needs_user_input: true as const } : {}),
		...(nodeRun?.started ? { started: true as const } : {}),
		active_operation_refs: activeOperations.map((operation) =>
			operationRef(input.session_id, operation.operation_id),
		),
		latest_error_ref: nodeRun?.has_error
			? nodeRunRef(input, nodeRun.node_run_id)
			: undefined,
	};
}

export function nodeBadges(
	input: CanvasBuildContext,
	nodeRun: GraphCanvasNodeRunInput | undefined,
	activeOperations: readonly GraphCanvasOperationInput[],
	pendingInputs: readonly GraphCanvasInputRequestInput[],
	outputs: readonly GraphCanvasOutputEmissionInput[],
): GraphVisualBadgeDTO[] | undefined {
	const badges: GraphVisualBadgeDTO[] = [];
	if (nodeRun?.occupant_name) {
		badges.push({
			kind: "teammate",
			status: nodeRun.status,
			label: nodeRun.occupant_name,
			target_ref: nodeRunRef(input, nodeRun.node_run_id),
			priority: 90,
		});
	}
	if (nodeRun?.status === "failed" || nodeRun?.has_error) {
		badges.push({
			kind: "error",
			status: nodeRun.status,
			label: "error",
			target_ref: nodeRunRef(input, nodeRun.node_run_id),
			priority: 100,
		});
	}
	for (const request of pendingInputs) {
		badges.push({
			kind: "pending_input",
			status: request.status,
			label: "input",
			target_ref: inputRequestRef(input.session_id, request.input_request_id),
			priority: 80,
		});
	}
	for (const operation of activeOperations) {
		const kind = operationBadgeKind(operation.operation_kind);
		if (!kind) continue;
		badges.push({
			kind,
			status: operation.operation_status,
			label: operation.operation_kind,
			target_ref: operationRef(input.session_id, operation.operation_id),
			priority: 60,
		});
	}
	if (outputs.length > 0) {
		const latestOutput = outputs[outputs.length - 1];
		badges.push({
			kind: "output",
			status: "emitted",
			label: String(outputs.length),
			target_ref: outputEmissionRef(
				input.session_id,
				latestOutput.output_emission_id,
			),
			priority: 40,
		});
	}
	return badges.length > 0 ? badges.sort(compareBadges) : undefined;
}

function compareBadges(
	left: GraphVisualBadgeDTO,
	right: GraphVisualBadgeDTO,
): number {
	return (
		(right.priority ?? 0) - (left.priority ?? 0) ||
		left.kind.localeCompare(right.kind) ||
		(left.label ?? "").localeCompare(right.label ?? "")
	);
}

function operationBadgeKind(
	operationKind: string,
): GraphVisualBadgeDTO["kind"] | undefined {
	const normalized = operationKind.toLowerCase();
	if (normalized.includes("shell")) return "shell";
	if (normalized.includes("mailbox")) return "mailbox";
	if (normalized.includes("repair")) return "repair";
	if (normalized === "model" || normalized.includes(":model")) return "model";
	if (normalized === "tool" || normalized.includes(":tool")) return "tool";
	if (
		normalized === "guard" ||
		normalized === "policy" ||
		normalized.includes(":guard")
	) {
		return "guard";
	}
	if (normalized === "output" || normalized.includes(":output"))
		return "output";
	return undefined;
}

export function nodeMarkers(
	nodeRun: GraphCanvasNodeRunInput | undefined,
	outputs: readonly GraphCanvasOutputEmissionInput[],
	incomingCount: number,
): GraphNodeMarkerDTO[] | undefined {
	const markers: GraphNodeMarkerDTO[] = [];
	if (nodeRun && isCurrentNodeStatus(nodeRun.status)) {
		markers.push({ kind: "current", label: nodeRun.status });
	}
	if (incomingCount > 1) {
		markers.push({ kind: "join", label: String(incomingCount) });
	}
	if (outputs.length > 0) {
		markers.push({ kind: "has_output", label: String(outputs.length) });
	}
	return markers.length > 0 ? markers : undefined;
}

function isCurrentNodeStatus(status: string): boolean {
	return (
		status === "ready" ||
		status === "running" ||
		status === "waiting_input" ||
		status === "waiting_interaction" ||
		status === "waiting_agent" ||
		status === "waiting_tool"
	);
}

function waitingKind(
	status: string,
): GraphNodeRuntimeOverlayDTO["waiting_kind"] {
	if (status === "waiting_input") return "input";
	if (status === "waiting_interaction") return "interaction";
	// Waiting on a spawned Agent is the node's own work and is not shown as a wait.
	return undefined;
}
