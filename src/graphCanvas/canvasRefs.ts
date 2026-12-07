import {
	type RuntimeRef,
	runtimeRefKey,
	uniqueRuntimeRefs,
} from "../core";
import type { GraphNode } from "../graph";
import type {
	BuildGraphCanvasDTOInput,
	CanvasBuildContext,
	GraphCanvasNodeRunInput,
} from "./buildCanvas";
import type {
	GraphFocusIndexDTO,
	GraphOpenActionDTO,
	GraphVisualEdgeDTO,
	GraphVisualNodeDTO,
} from "./canvasDto";

function graphNodeOpenAction(node: GraphVisualNodeDTO): GraphOpenActionDTO {
	return node.page_ref
		? { kind: "open_page", page_ref: node.page_ref }
		: { kind: "focus_only" };
}

export function buildFocusIndex(
	nodes: readonly GraphVisualNodeDTO[],
	edges: readonly GraphVisualEdgeDTO[],
): GraphFocusIndexDTO {
	const nodeIdsByRef: Record<string, string[]> = {};
	const edgeIdsByRef: Record<string, string[]> = {};
	const nodeOpenActionsById: Record<string, GraphOpenActionDTO> = {};
	for (const node of nodes) {
		for (const ref of [node.target_ref, ...node.scope_refs]) {
			pushFocusIndex(nodeIdsByRef, runtimeRefKey(ref), node.graph_node_id);
		}
		nodeOpenActionsById[node.graph_node_id] = graphNodeOpenAction(node);
	}
	for (const edge of edges) {
		for (const ref of edge.scope_refs ?? []) {
			pushFocusIndex(edgeIdsByRef, runtimeRefKey(ref), edge.edge_id);
		}
	}
	return {
		node_ids_by_ref: nodeIdsByRef,
		edge_ids_by_ref: edgeIdsByRef,
		node_open_actions_by_id: nodeOpenActionsById,
	};
}

function pushFocusIndex(
	index: Record<string, string[]>,
	key: string,
	value: string,
): void {
	const values = index[key];
	if (values) {
		if (!values.includes(value)) values.push(value);
	} else {
		index[key] = [value];
	}
}

export function graphNodeTargetRef(
	input: CanvasBuildContext,
	graphNodeId: string,
): RuntimeRef {
	if (input.graph_version_id) {
		return {
			kind: "graph_node",
			session_id: input.session_id,
			graph_version_id: input.graph_version_id,
			graph_node_id: graphNodeId,
		};
	}
	if (input.preview_ref?.kind === "graph_preview") {
		return {
			kind: "graph_preview_node",
			session_id: input.session_id,
			graph_preview_id: input.preview_ref.graph_preview_id,
			graph_node_id: graphNodeId,
		};
	}
	throw new Error(
		"Graph node visual ref requires graph_version_id or graph_preview ref.",
	);
}

export function graphNodeTeammateRef(
	input: CanvasBuildContext,
	node: GraphNode,
): RuntimeRef | undefined {
	const teammateId = definitionTeammateId(node);
	return teammateId ? teammateRef(input, teammateId) : undefined;
}

function definitionTeammateId(node: GraphNode): string | undefined {
	if (node.kind !== "AINode") return undefined;
	return node.teammate_ref?.teammateId;
}

function teammateRef(
	input: CanvasBuildContext,
	teammateId: string,
): RuntimeRef {
	return {
		kind: "teammate",
		session_id: input.session_id,
		teammate_id: teammateId,
	};
}

export function nodeRunRuntimeScopeRefs(
	input: CanvasBuildContext,
	nodeRun: GraphCanvasNodeRunInput,
): RuntimeRef[] {
	return uniqueRuntimeRefs([
		nodeRun.actor_id ? actorRef(input, nodeRun.actor_id) : undefined,
		nodeRun.conversation_id
			? conversationRef(input, nodeRun.conversation_id)
			: undefined,
		nodeRun.conversation_id && nodeRun.turn_id
			? conversationTurnRef(input, nodeRun.conversation_id, nodeRun.turn_id)
			: undefined,
	]);
}

function actorRef(
	input: CanvasBuildContext,
	actorId: string,
): RuntimeRef {
	return {
		kind: "actor",
		session_id: input.session_id,
		actor_id: actorId,
	};
}

function conversationRef(
	input: CanvasBuildContext,
	conversationId: string,
): RuntimeRef {
	return {
		kind: "conversation",
		session_id: input.session_id,
		conversation_id: conversationId,
	};
}

function conversationTurnRef(
	input: CanvasBuildContext,
	conversationId: string,
	turnId: string,
): RuntimeRef {
	return {
		kind: "conversation_turn",
		session_id: input.session_id,
		conversation_id: conversationId,
		turn_id: turnId,
	};
}

export function graphScopeRef(input: BuildGraphCanvasDTOInput): RuntimeRef {
	if (input.graph_version_id) {
		return {
			kind: "graph_version",
			session_id: input.session_id,
			graph_version_id: input.graph_version_id,
		};
	}
	if (input.preview_ref?.kind === "graph_preview") {
		return input.preview_ref;
	}
	throw new Error(
		"GraphVisualizerDTO requires graph_version_id or graph_preview ref.",
	);
}

export function flowRunScopeRefs(input: CanvasBuildContext): RuntimeRef[] {
	const refs: RuntimeRef[] = [input.graph_ref];
	const flowRunId = input.flow_run_id ?? input.runtime?.flow_run_id;
	if (flowRunId) {
		refs.push({
			kind: "flow_run",
			session_id: input.session_id,
			flow_run_id: flowRunId,
		});
	}
	return refs;
}

export function nodeRunRef(
	input: CanvasBuildContext,
	nodeRunId: string,
): RuntimeRef {
	const flowRunId = input.flow_run_id ?? input.runtime?.flow_run_id;
	if (!flowRunId) {
		throw new Error("NodeRun visual ref requires flow_run_id.");
	}
	return {
		kind: "node_run",
		session_id: input.session_id,
		flow_run_id: flowRunId,
		node_run_id: nodeRunId,
	};
}

export function operationRef(sessionId: string, operationId: string): RuntimeRef {
	return {
		kind: "operation",
		session_id: sessionId,
		operation_id: operationId,
	};
}

export function inputRequestRef(
	sessionId: string,
	inputRequestId: string,
): RuntimeRef {
	return {
		kind: "input_request",
		session_id: sessionId,
		input_request_id: inputRequestId,
	};
}

export function outputEmissionRef(
	sessionId: string,
	outputEmissionId: string,
): RuntimeRef {
	return {
		kind: "output_node_emission",
		session_id: sessionId,
		output_emission_id: outputEmissionId,
	};
}
