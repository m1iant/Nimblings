import { GraphTopologyIndex, type GraphTopology } from "./topologyIndex";
import { dominates, immediateDominators, reversePostorder } from "./graphAlgorithms";
import type { GraphEdge } from "../definition/types";

/** Immediate dominators by the Cooper–Harvey–Kennedy iteration. */
/** Cycles left after removing loop-back edges: each is a loop with several entries. */
export function loopsWithSeveralEntries(
	order: readonly string[],
	forwardOut: (nodeId: string) => GraphEdge[],
	forwardIn: (nodeId: string) => GraphEdge[],
): { nodes: string[]; entries: Map<string, string[]> }[] {
	const indexOf = new Map<string, number>();
	const lowLink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const components: string[][] = [];
	let counter = 0;
	const connect = (nodeId: string) => {
		indexOf.set(nodeId, counter);
		lowLink.set(nodeId, counter);
		counter += 1;
		stack.push(nodeId);
		onStack.add(nodeId);
		for (const edge of forwardOut(nodeId)) {
			const next = edge.to.graph_node_id;
			if (!indexOf.has(next)) {
				connect(next);
				lowLink.set(nodeId, Math.min(lowLink.get(nodeId) ?? 0, lowLink.get(next) ?? 0));
			} else if (onStack.has(next)) {
				lowLink.set(nodeId, Math.min(lowLink.get(nodeId) ?? 0, indexOf.get(next) ?? 0));
			}
		}
		if (lowLink.get(nodeId) !== indexOf.get(nodeId)) return;
		const component: string[] = [];
		for (;;) {
			const member = stack.pop();
			if (member === undefined) break;
			onStack.delete(member);
			component.push(member);
			if (member === nodeId) break;
		}
		if (component.length > 1) components.push(component);
	};
	for (const nodeId of order) {
		if (!indexOf.has(nodeId)) connect(nodeId);
	}
	const reachable = new Set(order);
	return components.map((component) => {
		const members = new Set(component);
		const entries = new Map<string, string[]>();
		for (const nodeId of order) {
			if (!members.has(nodeId)) continue;
			// An edge back to a node that comes first on every path to its source returns to an
			// inner loop's first node, and a node the run never reaches leads nowhere: neither is
			// a way into this loop.
			const from = forwardIn(nodeId)
				.map((edge) => edge.from.graph_node_id)
				.filter((source) => reachable.has(source) && !members.has(source));
			if (from.length > 0) entries.set(nodeId, from);
		}
		return { nodes: order.filter((nodeId) => members.has(nodeId)), entries };
	});
}

export type GraphLoop = {
	/** The node every round starts at; a loop entered at several nodes has none. */
	firstNodeId?: string;
	/** The loop's nodes in run order, the nodes of its inner loops included. */
	nodeIds: readonly string[];
	/** Index of the loop this one sits in, in the same list. */
	parent?: number;
};

/**
 * Every loop of a Graph, outer loops before the loops inside them. Loops are
 * nested or disjoint; on a Graph saved before the block structure was checked,
 * a loop entered at several nodes is listed without a first node, and a loop
 * that would cross a larger one is left out.
 */
export function graphLoops(graph: GraphTopology): GraphLoop[] {
	const index = new GraphTopologyIndex(graph);
	const start = index.start;
	if (!start) return [];
	const order = reversePostorder(start.graph_node_id, (nodeId) => index.out(nodeId).map((edge) => edge.to.graph_node_id));
	const position = new Map(order.map((nodeId, at) => [nodeId, at]));
	const idom = immediateDominators(order, (nodeId) => index.in(nodeId).map((edge) => edge.from.graph_node_id));
	const backEdgeIds = new Set(
		index.edges
			.filter((edge) => position.has(edge.from.graph_node_id) && dominates(idom, edge.to.graph_node_id, edge.from.graph_node_id))
			.map((edge) => edge.edge_id),
	);
	const inRunOrder = (nodeIds: Iterable<string>) =>
		[...nodeIds].filter((nodeId) => position.has(nodeId)).sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));
	const candidates: GraphLoop[] = [
		...[...naturalLoops(index, backEdgeIds)].map(([firstNodeId, body]) => ({ firstNodeId, nodeIds: inRunOrder(body) })),
		...loopsWithSeveralEntries(
			order,
			(nodeId) => index.out(nodeId).filter((edge) => !backEdgeIds.has(edge.edge_id)),
			(nodeId) => index.in(nodeId).filter((edge) => !backEdgeIds.has(edge.edge_id)),
		).map((loop) => ({ nodeIds: loop.nodes })),
	].sort((a, b) => b.nodeIds.length - a.nodeIds.length);
	const loops: GraphLoop[] = [];
	const members: Set<string>[] = [];
	for (const candidate of candidates) {
		const inside = members.map((set) => candidate.nodeIds.filter((nodeId) => set.has(nodeId)).length);
		// Larger loops come first, so a loop sharing nodes with a kept one sits inside it or crosses it.
		if (inside.some((shared) => shared > 0 && shared < candidate.nodeIds.length)) continue;
		if (inside.some((shared, at) => shared === candidate.nodeIds.length && members[at]?.size === shared)) continue;
		const parent = inside.findLastIndex((shared) => shared > 0);
		loops.push({ ...candidate, ...(parent >= 0 ? { parent } : {}) });
		members.push(new Set(candidate.nodeIds));
	}
	return loops;
}

/** Each loop's first node with the nodes of its body. */
export function naturalLoops(
	index: GraphTopologyIndex,
	loopBackEdgeIds: ReadonlySet<string>,
): Map<string, Set<string>> {
	const loops = new Map<string, Set<string>>();
	for (const edge of index.edges) {
		if (!loopBackEdgeIds.has(edge.edge_id)) continue;
		const header = edge.to.graph_node_id;
		const body = loops.get(header) ?? new Set([header]);
		const pending = [edge.from.graph_node_id];
		while (pending.length > 0) {
			const nodeId = pending.pop();
			if (nodeId === undefined || body.has(nodeId)) continue;
			body.add(nodeId);
			for (const incoming of index.in(nodeId)) pending.push(incoming.from.graph_node_id);
		}
		loops.set(header, body);
	}
	return loops;
}
