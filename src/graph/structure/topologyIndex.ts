import type { GraphEdge, GraphNode, GraphVariableDecl } from "../definition/types";

/** The nodes and edges the structure checks read. */
export type GraphTopology = {
	nodes: readonly GraphNode[];
	edges: readonly GraphEdge[];
	contract?: { variables?: readonly GraphVariableDecl[] };
};

/** Edges by node, ignoring edges whose endpoints are missing. */
export class GraphTopologyIndex {
	readonly nodesById = new Map<string, GraphNode>();
	readonly outgoing = new Map<string, GraphEdge[]>();
	readonly incoming = new Map<string, GraphEdge[]>();
	readonly edges: GraphEdge[] = [];
	readonly start: GraphNode | undefined;

	constructor(readonly graph: GraphTopology) {
		for (const node of graph.nodes) {
			this.nodesById.set(node.graph_node_id, node);
			this.outgoing.set(node.graph_node_id, []);
			this.incoming.set(node.graph_node_id, []);
		}
		for (const edge of graph.edges) {
			if (
				!this.nodesById.has(edge.from.graph_node_id) ||
				!this.nodesById.has(edge.to.graph_node_id)
			) {
				continue;
			}
			this.edges.push(edge);
			this.outgoing.get(edge.from.graph_node_id)?.push(edge);
			this.incoming.get(edge.to.graph_node_id)?.push(edge);
		}
		const starts = graph.nodes.filter((node) => node.kind === "StartNode");
		this.start = starts.length === 1 ? starts[0] : undefined;
	}

	out(nodeId: string): GraphEdge[] {
		return this.outgoing.get(nodeId) ?? [];
	}

	in(nodeId: string): GraphEdge[] {
		return this.incoming.get(nodeId) ?? [];
	}

	kind(nodeId: string): GraphNode["kind"] | undefined {
		return this.nodesById.get(nodeId)?.kind;
	}
}

/**
 * Wrap compute so it keeps its last `limit` results by key. The oldest key is
 * dropped first and a hit does not refresh a key (first in, first out); a
 * computation that throws keeps nothing. A hit returns the same object.
 */
export function createGraphCache<TInput, TValue>(
	limit: number,
	keyOf: (input: TInput) => string,
	compute: (input: TInput) => TValue,
): (input: TInput) => TValue {
	const cache = new Map<string, TValue>();
	return (input) => {
		const key = keyOf(input);
		const cached = cache.get(key);
		if (cached) return cached;
		const value = compute(input);
		if (cache.size >= limit) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
		cache.set(key, value);
		return value;
	};
}
