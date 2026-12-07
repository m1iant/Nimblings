import { GRAPH_LOOP_LABEL_MAX_CHARS, type GraphDefinition, graphLoops, parallelStructure } from "../graph";

/**
 * Areas the canvas draws behind nodes: every loop (nested loops inside the
 * loops that hold them) and every parallel section with one area per branch.
 * Regions nest or are disjoint, outer regions first.
 */
export type GraphRegionKind = "loop" | "parallel" | "branch";

export type GraphRegionDTO = {
	region_id: string;
	kind: GraphRegionKind;
	/** The text shown on the region: a loop's loop_label, "Parallel" or the branch name. */
	title: string;
	/** A loop saved without loop_label: its title is its first node's label. */
	unnamed?: true;
	/** A loop's first node; a loop saved before the block structure was checked may have none. */
	first_node_id?: string;
	node_ids: string[];
	/** A parallel section's or branch's fork and join; a replay reads branch arrivals from them. */
	fork_node_id?: string;
	join_node_id?: string;
	/** A branch's execution edge into the join and the node it leaves from. */
	join_edge_id?: string;
	exit_node_id?: string;
	parent_region_id?: string;
	depth: number;
};

const KIND_ORDER: Record<GraphRegionKind, number> = { parallel: 0, branch: 1, loop: 2 };

export function graphRegions(graph: Pick<GraphDefinition, "nodes" | "edges">): GraphRegionDTO[] {
	const nodeOrder = new Map(graph.nodes.map((node, at) => [node.graph_node_id, at]));
	const inGraphOrder = (nodeIds: Iterable<string>) =>
		[...nodeIds].sort((a, b) => (nodeOrder.get(a) ?? 0) - (nodeOrder.get(b) ?? 0));
	const loopLabels = new Map(graph.nodes.flatMap((node) => (node.loop_label?.trim() ? [[node.graph_node_id, node.loop_label.trim()]] : [])));
	const nodeLabels = new Map(graph.nodes.map((node) => [node.graph_node_id, node.label?.trim() || node.graph_node_id]));
	const candidates: Omit<GraphRegionDTO, "parent_region_id" | "depth">[] = [];
	for (const loop of graphLoops(graph)) {
		const first = loop.firstNodeId ?? loop.nodeIds[0];
		if (!first) continue;
		const label = loop.firstNodeId ? loopLabels.get(loop.firstNodeId) : undefined;
		const members = new Set(loop.nodeIds);
		const entries = new Set(
			graph.edges.flatMap((edge) =>
				members.has(edge.to.graph_node_id) && !members.has(edge.from.graph_node_id) ? [edge.to.graph_node_id] : [],
			),
		);
		const borrowed = nodeLabels.get(first) ?? first;
		candidates.push({
			// A loop entered at several nodes has no first node: it is named after its earliest node.
			region_id: loop.firstNodeId ? `loop:${first}` : `loop-entries:${first}`,
			kind: "loop",
			// An unnamed loop still says what it does: by the node each round starts at.
			title: label ?? (loop.firstNodeId || entries.size < 2 ? shorten(borrowed) : `${shorten(borrowed, 12)} (${entries.size} entries)`),
			...(label ? {} : { unnamed: true as const }),
			...(loop.firstNodeId ? { first_node_id: loop.firstNodeId } : {}),
			node_ids: inGraphOrder(loop.nodeIds),
		});
	}
	for (const section of parallelStructure(graph).sections) {
		candidates.push({
			region_id: `parallel:${section.forkId}`,
			kind: "parallel",
			title: `Parallel · ${section.branches.length} branches`,
			fork_node_id: section.forkId,
			join_node_id: section.joinId,
			node_ids: inGraphOrder([section.forkId, section.joinId, ...section.branches.flatMap((branch) => [...branch.nodeIds])]),
		});
		for (const branch of section.branches) {
			candidates.push({
				region_id: `branch:${section.forkId}:${branch.name}`,
				kind: "branch",
				title: branch.name,
				node_ids: inGraphOrder(branch.nodeIds),
				fork_node_id: section.forkId,
				join_node_id: section.joinId,
				join_edge_id: branch.exitEdgeId,
				exit_node_id: branch.exitNodeId,
			});
		}
	}
	// Larger regions first; at equal size a section holds its branches and a branch holds its loop.
	candidates.sort((a, b) => b.node_ids.length - a.node_ids.length || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
	const regions: GraphRegionDTO[] = [];
	const members: Set<string>[] = [];
	for (const candidate of candidates) {
		const shared = members.map((set) => candidate.node_ids.filter((nodeId) => set.has(nodeId)).length);
		if (shared.some((count) => count > 0 && count < candidate.node_ids.length)) continue;
		const parentAt = shared.findLastIndex((count) => count > 0);
		const parent = parentAt >= 0 ? regions[parentAt] : undefined;
		regions.push({
			...candidate,
			...(parent ? { parent_region_id: parent.region_id } : {}),
			depth: parent ? parent.depth + 1 : 0,
		});
		members.push(new Set(candidate.node_ids));
	}
	return regions;
}

function shorten(text: string, max = GRAPH_LOOP_LABEL_MAX_CHARS): string {
	const chars = [...text];
	return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}
