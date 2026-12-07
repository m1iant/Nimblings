import type { GraphDefinition } from "../graph";
import type { CanvasBuildContext } from "./buildCanvas";
import type {
	GraphLayoutDTO,
	GraphLayoutEdgeDTO,
	GraphLayoutNodeDTO,
	GraphVisualEdgeDTO,
	GraphVisualNodeDTO,
} from "./canvasDto";
import { pushGrouped } from "./nodeRunOverlay";
import { measureGraphNode } from "./nodeMetrics";

const LAYER_SPACING = { right: 300, down: 150 } as const;
const ROW_SPACING = { right: 150, down: 270 } as const;

export function layeredFallbackLayout(
	input: CanvasBuildContext,
	nodes: readonly GraphVisualNodeDTO[],
	edges: readonly GraphVisualEdgeDTO[],
	direction: "right" | "down",
): GraphLayoutDTO {
	const layers = graphLayers(input.graph);
	const positions = new Map<string, GraphLayoutNodeDTO>();
	// The first node with each id, as nodes.find would return.
	const nodeById = new Map<string, GraphVisualNodeDTO>();
	for (const node of nodes) if (!nodeById.has(node.graph_node_id)) nodeById.set(node.graph_node_id, node);
	for (const [layerIndex, layer] of layers.entries()) {
		for (const [rowIndex, graphNodeId] of layer.entries()) {
			const primary = layerIndex * LAYER_SPACING[direction];
			const secondary = rowIndex * ROW_SPACING[direction];
			const size = measureGraphNode(nodeById.get(graphNodeId));
			positions.set(graphNodeId, {
				graph_node_id: graphNodeId,
				x: direction === "right" ? primary : secondary,
				y: direction === "right" ? secondary : primary,
				width: size.width,
				height: size.height,
			});
		}
	}
	return {
		engine: "deterministic_layered",
		direction,
		graph_hash: input.graph_hash,
		cache_key: `graphLayout:deterministic_layered:${direction}:${input.graph_hash}`,
		nodes: nodes.map(
			(node) => positions.get(node.graph_node_id) ?? fallbackLayout(node),
		),
		edges: edges.map((edge) => fallbackEdgeRoute(edge, positions)),
	};
}

function graphLayers(graph: GraphDefinition): string[][] {
	const nodeIds = graph.nodes.map((node) => node.graph_node_id);
	const outgoing = new Map<string, string[]>();
	for (const edge of graph.edges) {
		pushGrouped(
			outgoing,
			edge.from.graph_node_id,
			edge.to.graph_node_id,
		);
	}
	const startIds = graph.nodes
		.filter((node) => node.kind === "StartNode")
		.map((node) => node.graph_node_id);
	const queue = startIds.length > 0 ? [...startIds] : nodeIds.slice(0, 1);
	const rankByNode = new Map<string, number>();
	for (const id of queue) rankByNode.set(id, 0);
	for (let index = 0; index < queue.length; index += 1) {
		const from = queue[index];
		if (!from) continue;
		const nextRank = (rankByNode.get(from) ?? 0) + 1;
		for (const to of outgoing.get(from) ?? []) {
			if (rankByNode.has(to)) continue;
			rankByNode.set(to, nextRank);
			queue.push(to);
		}
	}
	const fallbackRank = Math.max(0, ...Array.from(rankByNode.values())) + 1;
	for (const id of nodeIds) {
		if (!rankByNode.has(id)) rankByNode.set(id, fallbackRank);
	}
	const layers = new Map<number, string[]>();
	for (const id of nodeIds) pushGrouped(layers, rankByNode.get(id) ?? 0, id);
	return [...layers.entries()]
		.sort(([left], [right]) => left - right)
		.map(([, ids]) => ids);
}

function fallbackLayout(node: GraphVisualNodeDTO): GraphLayoutNodeDTO {
	const size = measureGraphNode(node);
	return {
		graph_node_id: node.graph_node_id,
		x: 0,
		y: 0,
		width: size.width,
		height: size.height,
	};
}

function fallbackEdgeRoute(
	edge: GraphVisualEdgeDTO,
	positions: ReadonlyMap<string, GraphLayoutNodeDTO>,
): GraphLayoutEdgeDTO {
	const from = positions.get(edge.from_node_id);
	const to = positions.get(edge.to_node_id);
	if (!from || !to) return { edge_id: edge.edge_id };
	return {
		edge_id: edge.edge_id,
		bend_points: [
			{
				x: (from.x + to.x) / 2,
				y: (from.y + to.y) / 2,
			},
		],
	};
}
