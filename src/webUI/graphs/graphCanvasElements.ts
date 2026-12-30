import type { Node } from "@xyflow/react";
import type { FlowRunPageDTO } from "../../server";
import type { GraphCanvasDTO, GraphCanvasFocusState, GraphVisualNodeDTO } from "../../graphCanvas";
import { nodeFocusState, resolveGraphFocus } from "../../graphCanvas/focus";
import { type GraphGuardSelection, type GraphSelection, graphVisualizerSelection } from "./graphFocus";
import type { PlaybackNodeState } from "./graphPlayback";
import { displayNodeKind } from "./graphLabels";
import type { GraphViewState } from "./graphViewStorage";

/** New layouts place untouched nodes; only explicit drags survive structure changes. */
export function retainedGraphNodePositions(
	nodes: ReadonlyArray<Pick<Node, "id" | "position">>, movedNodeIds: ReadonlySet<string>, changedLayout: boolean,
): NonNullable<GraphViewState["positions"]> {
	return Object.fromEntries(nodes.filter((node) => !changedLayout || movedNodeIds.has(node.id)).map((node) => [node.id, node.position]));
}

export function projectGraphNodes(
	graph: GraphCanvasDTO,
	runtime: FlowRunPageDTO | undefined,
	selection: GraphSelection | null,
	positions: GraphViewState["positions"],
	setSelection: (selection: GraphSelection) => void,
	overlay?: NodeVisitMarks,
	draftScope?: { sessionId: string; graphId: string },
): Node[] {
	const focus = resolveGraphFocus(graph, graphVisualizerSelection(selection));
	const layoutById = new Map(
		graph.layout.nodes.map((node) => [node.graph_node_id, node]),
	);
	return graph.nodes.map((node) => {
		const layout = layoutById.get(node.graph_node_id);
		const width = layout?.width ?? 180;
		const height = layout?.height ?? 108;
		return {
			id: node.graph_node_id,
			ariaLabel: `${displayNodeKind(node.node_kind)}: ${node.label}`,
			type: "nimblingsNode",
			position: positions?.[node.graph_node_id] ?? {
				x: layout?.x ?? 0,
				y: layout?.y ?? 0,
			},
			width,
			height,
			style: { width, height },
			data: {
				node,
				sessionId: draftScope?.sessionId,
				graphId: draftScope?.graphId,
				focusState: nodeFocusState(focus, node.graph_node_id),
				flowStatus: runtime?.flow_status,
				selection,
				onGuard: setSelection,
				visitNo: overlay?.visitCounts.get(node.graph_node_id),
				playback: overlay?.playback ? overlay.playback.get(node.graph_node_id) ?? "pending" : undefined,
			},
			draggable: true,
		};
	});
}

export type GraphNodeData = {
	node: GraphVisualNodeDTO;
	sessionId?: string;
	graphId?: string;
	flowStatus?: string;
	focusState: GraphCanvasFocusState;
	selection: GraphSelection | null;
	onGuard: (selection: GraphGuardSelection) => void;
	/** How many times the Run has reached this node so far (the playback count during playback). */
	visitNo?: number;
	/** Playback state; "pending" means the playback has not reached the node yet. */
	playback?: PlaybackNodeState | "pending";
};

export type NodeVisitMarks = {
	visitCounts: ReadonlyMap<string, number>;
	playback?: ReadonlyMap<string, PlaybackNodeState>;
};

/**
 * Returns `current` itself when no node projection changed, otherwise a new
 * array that keeps the previous object for every unchanged node so the
 * memoized GraphNode skips those renders. Positions are carried over by the
 * caller, so a node counts as unchanged when everything it renders is equal.
 */
export function reuseUnchangedGraphNodes(current: Node[], next: Node[]): Node[] {
	const currentById = new Map(current.map((node) => [node.id, node]));
	let changed = current.length !== next.length;
	const merged = next.map((node, index) => {
		const previous = currentById.get(node.id);
		if (
			!previous ||
			graphNodeProjectionKey(previous) !== graphNodeProjectionKey(node) ||
			(previous.data as GraphNodeData).onGuard !==
				(node.data as GraphNodeData).onGuard
		) {
			changed = true;
			// Dropping measured makes React Flow discard handle bounds and temporarily
			// unmount every connected edge. Keep them through focus/runtime updates;
			// a changed size or node type still needs fresh measurements.
			return previous && previous.type === node.type && previous.width === node.width && previous.height === node.height
				? { ...node, measured: previous.measured }
				: node;
		}
		if (current[index] !== previous) changed = true;
		return previous;
	});
	return changed ? merged : current;
}

function graphNodeProjectionKey(node: Node): string {
	const data = node.data as GraphNodeData;
	return JSON.stringify({
		id: node.id,
		ariaLabel: node.ariaLabel,
		width: node.width,
		height: node.height,
		position: node.position,
		node: data.node,
		focusState: data.focusState,
		flowStatus: data.flowStatus,
		selection: data.selection,
		visitNo: data.visitNo,
		playback: data.playback,
	});
}

export function graphHasSelection(
	graph: GraphCanvasDTO,
	selection: GraphSelection | null | undefined,
): boolean {
	if (!selection) return selection === null;
	if (selection.kind === "edge") {
		return graph.edges.some((edge) => edge.edge_id === selection.id);
	}
	if (selection.kind === "variable") {
		return graph.variables.some((variable) => variable.name === selection.id);
	}
	if (selection.kind === "target") {
		const focus = resolveGraphFocus(graph, graphVisualizerSelection(selection));
		return (
			focus.selected_node_ids.size > 0 ||
			focus.related_node_ids.size > 0 ||
			focus.selected_edge_ids.size > 0 ||
			focus.related_edge_ids.size > 0
		);
	}
	const node = graph.nodes.find(
		(candidate) =>
			candidate.graph_node_id ===
			(selection.kind === "guard" ? selection.nodeId : selection.id),
	);
	if (!node) return false;
	return selection.kind !== "guard"
		? true
		: Boolean(node.guards?.some((guard) => guard.port === selection.port));
}
