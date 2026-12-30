import type { GraphEdge, GraphNodeKind } from "./types";

export type EdgeNodeKindsResult = { ok: true } | {
	ok: false;
	reason: "from_end" | "to_start" | "output_from_non_producer";
};
export const RESULT_PRODUCING_NODE_KINDS: readonly GraphNodeKind[] = [
	"InputNode", "AINode", "TypeScriptNode", "ShellNode", "ToolNode", "GraphCall",
];
const producers = new Set(RESULT_PRODUCING_NODE_KINDS);
export function nodeKindProducesResult(kind: GraphNodeKind): boolean {
	return producers.has(kind);
}
/** Whether an edge may lead from a node of fromKind to a node of toKind. */
export function checkEdgeNodeKinds(fromKind: GraphNodeKind, toKind: GraphNodeKind): EdgeNodeKindsResult {
	if (fromKind === "EndNode") return { ok: false, reason: "from_end" };
	if (toKind === "StartNode") return { ok: false, reason: "to_start" };
	if (toKind === "OutputNode" && !producers.has(fromKind) && fromKind !== "DecisionNode")
		return { ok: false, reason: "output_from_non_producer" };
	return { ok: true };
}

/** The name an edge's result has in the receiver's inputs: its input_name, else the source node ID. */
export function edgeInputName(edge: GraphEdge): string {
	return edge.input_name ?? edge.from.graph_node_id;
}
