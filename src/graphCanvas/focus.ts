import { runtimeRefKey } from "../core";
import type { RuntimeRef } from "../core";

export type GraphFocusState = "normal" | "selected" | "related" | "dimmed";

export type GraphFocusGraphInput = {
	nodes: readonly {
		graph_node_id: string;
		target_ref: RuntimeRef;
		scope_refs: readonly RuntimeRef[];
	}[];
	edges: readonly {
		edge_id: string;
		from_node_id: string;
		to_node_id: string;
	}[];
	variables: readonly {
		name: string;
		reader_graph_node_ids?: readonly string[];
		writer_graph_node_ids?: readonly string[];
	}[];
	focus_index?: {
		node_ids_by_ref: Readonly<Record<string, readonly string[]>>;
		edge_ids_by_ref: Readonly<Record<string, readonly string[]>>;
	};
};

export type GraphFocusSelectionInput = {
	graph_node_id?: string;
	edge_id?: string;
	variable_name?: string;
	target_ref?: RuntimeRef;
	related_graph_node_ids?: readonly string[];
};

export type GraphFocusResolution = {
	enabled: boolean;
	selected_node_ids: Set<string>;
	selected_edge_ids: Set<string>;
	related_node_ids: Set<string>;
	related_edge_ids: Set<string>;
};

export function resolveGraphFocus(
	graph: GraphFocusGraphInput,
	selection: GraphFocusSelectionInput | undefined,
): GraphFocusResolution {
	const focus: GraphFocusResolution = {
		enabled: false,
		selected_node_ids: new Set(),
		selected_edge_ids: new Set(),
		related_node_ids: new Set(),
		related_edge_ids: new Set(),
	};
	if (!selection) return focus;
	if (selection.graph_node_id) {
		focus.selected_node_ids.add(selection.graph_node_id);
	}
	if (selection.edge_id) {
		focus.selected_edge_ids.add(selection.edge_id);
	}
	if (selection.variable_name) {
		const variable = graph.variables.find(
			(candidate) => candidate.name === selection.variable_name,
		);
		for (const graphNodeId of [
			...(variable?.reader_graph_node_ids ?? []),
			...(variable?.writer_graph_node_ids ?? []),
		]) {
			focus.related_node_ids.add(graphNodeId);
		}
	}
	if (selection.target_ref) {
		applyTargetRefFocus(graph, selection.target_ref, focus);
	}
	for (const graphNodeId of selection.related_graph_node_ids ?? []) {
		if (!focus.selected_node_ids.has(graphNodeId)) {
			focus.related_node_ids.add(graphNodeId);
		}
	}
	applyIncidentFocus(graph, focus);
	focus.enabled =
		focus.selected_node_ids.size > 0 ||
		focus.selected_edge_ids.size > 0 ||
		focus.related_node_ids.size > 0 ||
		focus.related_edge_ids.size > 0;
	return focus;
}

export function nodeFocusState(
	focus: GraphFocusResolution,
	graphNodeId: string,
): GraphFocusState {
	if (!focus.enabled) return "normal";
	if (focus.selected_node_ids.has(graphNodeId)) return "selected";
	if (focus.related_node_ids.has(graphNodeId)) return "related";
	return "dimmed";
}

export function edgeFocusState(
	focus: GraphFocusResolution,
	edgeId: string,
): GraphFocusState {
	if (!focus.enabled) return "normal";
	if (focus.selected_edge_ids.has(edgeId)) return "selected";
	if (focus.related_edge_ids.has(edgeId)) return "related";
	return "dimmed";
}

function applyTargetRefFocus(
	graph: GraphFocusGraphInput,
	targetRef: RuntimeRef,
	focus: GraphFocusResolution,
): void {
	const key = runtimeRefKey(targetRef);
	for (const node of graph.nodes) {
		if (runtimeRefKey(node.target_ref) === key) {
			focus.selected_node_ids.add(node.graph_node_id);
			continue;
		}
		if (node.scope_refs.some((ref) => runtimeRefKey(ref) === key)) {
			focus.related_node_ids.add(node.graph_node_id);
		}
	}
	for (const graphNodeId of graph.focus_index?.node_ids_by_ref[key] ?? []) {
		if (!focus.selected_node_ids.has(graphNodeId)) {
			focus.related_node_ids.add(graphNodeId);
		}
	}
	for (const edgeId of graph.focus_index?.edge_ids_by_ref[key] ?? []) {
		focus.related_edge_ids.add(edgeId);
	}
}

function applyIncidentFocus(
	graph: GraphFocusGraphInput,
	focus: GraphFocusResolution,
): void {
	for (const edge of graph.edges) {
		const touchesSelectedNode =
			focus.selected_node_ids.has(edge.from_node_id) ||
			focus.selected_node_ids.has(edge.to_node_id);
		if (touchesSelectedNode) {
			focus.related_edge_ids.add(edge.edge_id);
			if (!focus.selected_node_ids.has(edge.from_node_id)) {
				focus.related_node_ids.add(edge.from_node_id);
			}
			if (!focus.selected_node_ids.has(edge.to_node_id)) {
				focus.related_node_ids.add(edge.to_node_id);
			}
		}
		if (focus.selected_edge_ids.has(edge.edge_id)) {
			focus.related_node_ids.add(edge.from_node_id);
			focus.related_node_ids.add(edge.to_node_id);
		}
	}
}
