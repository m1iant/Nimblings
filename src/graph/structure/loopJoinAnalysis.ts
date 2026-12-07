import { type GraphDiagnostic, graphError } from "../definition/diagnostics";
import { GraphTopologyIndex, createGraphCache, type GraphTopology } from "./topologyIndex";
import { dominates, immediateDominators, reversePostorder } from "./graphAlgorithms";
import type { GraphEdge } from "../definition/types";
import { GraphTokenGame } from "./tokenGame";
import { loopsWithSeveralEntries, naturalLoops } from "./loops";

/**
 * Block structure of a Graph, checked the way a workflow engine checks a
 * process model. Every execution edge orders its two nodes, so the
 * analysis treats them alike:
 *
 * - a loop is entered only through its first node (the flow graph is
 *   reducible) and is left only through a DecisionNode branch;
 * - a node with several inputs either merges alternatives that never arrive in
 *   the same round ("xor": it starts on whichever input arrives) or joins
 *   parallel branches ("and": it waits until every input arrived), never both;
 * - played as a token game over every DecisionNode outcome and every order of
 *   parallel steps, no join waits forever, no node is reached twice at once,
 *   no EndNode is reached while another branch still runs, and every run can
 *   reach an EndNode.
 *
 * The scheduler starts nodes by the same join kinds and loop edges.
 */

export type GraphJoinKind = "and" | "xor";

export type GraphFlowShape = {
	/** Edges that return to the first node of a loop: each starts another round. */
	loopBackEdgeIds: ReadonlySet<string>;
	/** Nodes with several forward inputs: "and" waits for all of them, "xor" starts on any one. */
	joinKinds: ReadonlyMap<string, GraphJoinKind>;
	diagnostics: GraphDiagnostic[];
};

const SHAPE_CACHE_LIMIT = 64;

const shapeCache = createGraphCache(
	SHAPE_CACHE_LIMIT,
	(graph: GraphTopology) => JSON.stringify([
		graph.nodes.map((node) => [node.graph_node_id, node.kind]),
		graph.edges.map((edge) => [
			edge.edge_id,
			edge.from.graph_node_id,
			edge.to.graph_node_id,
		]),
	]),
	(graph) => analyzeShape(new GraphTopologyIndex(graph)),
);

/** Loop edges and join kinds, without the soundness game. Cached by the Graph's nodes and edges. */
export function graphFlowShape(graph: GraphTopology): GraphFlowShape {
	return shapeCache(graph);
}

export function analyzeShape(index: GraphTopologyIndex): GraphFlowShape {
	const diagnostics: GraphDiagnostic[] = [];
	const loopBackEdgeIds = new Set<string>();
	const joinKinds = new Map<string, GraphJoinKind>();
	const shape = { loopBackEdgeIds, joinKinds, diagnostics };
	const start = index.start;
	if (!start) return shape;

	const order = reversePostorder(start.graph_node_id, (nodeId) => index.out(nodeId).map((edge) => edge.to.graph_node_id));
	const reachable = new Set(order);
	reportUnreachableAndDeadEnds(index, reachable, diagnostics);
	findLoopBackEdges(index, order, reachable, loopBackEdgeIds);
	const forwardOut = (nodeId: string) =>
		index.out(nodeId).filter((edge) => !loopBackEdgeIds.has(edge.edge_id));
	const forwardIn = (nodeId: string) =>
		index.in(nodeId).filter((edge) => !loopBackEdgeIds.has(edge.edge_id));

	if (reportLoopsWithSeveralEntries(index, order, forwardOut, forwardIn, diagnostics)) return shape;
	reportInvalidLoopExits(index, loopBackEdgeIds, diagnostics);
	classifyJoins(index, order, loopBackEdgeIds, forwardIn, joinKinds, diagnostics);
	return shape;
}

/** Nodes the StartNode never reaches, then reached nodes other than EndNodes with no outgoing edge. */
function reportUnreachableAndDeadEnds(
	index: GraphTopologyIndex,
	reachable: ReadonlySet<string>,
	diagnostics: GraphDiagnostic[],
): void {
	for (const node of index.graph.nodes) {
		if (reachable.has(node.graph_node_id)) continue;
		diagnostics.push(
			graphError(
				"GRAPH_FLOW_UNREACHABLE",
				"$.nodes",
				`Node ${node.graph_node_id} cannot be reached from the StartNode: no edge path leads to it. Connect it after the step it follows, or remove it`,
				{ ref: { graph_node_id: node.graph_node_id } },
			),
		);
	}
	for (const node of index.graph.nodes) {
		if (!reachable.has(node.graph_node_id) || node.kind === "EndNode") continue;
		if (index.out(node.graph_node_id).length > 0) continue;
		diagnostics.push(
			graphError(
				"GRAPH_FLOW_DEAD_END",
				"$.nodes",
				`Node ${node.graph_node_id} has no outgoing edge, so the run stops there without reaching an EndNode. Every step leads on to another step or to an EndNode`,
				{ ref: { graph_node_id: node.graph_node_id } },
			),
		);
	}
}

/** An edge goes back into a loop when its target dominates its source. */
function findLoopBackEdges(
	index: GraphTopologyIndex,
	order: readonly string[],
	reachable: ReadonlySet<string>,
	loopBackEdgeIds: Set<string>,
): void {
	const idom = immediateDominators(order, (nodeId) => index.in(nodeId).map((edge) => edge.from.graph_node_id));
	for (const edge of index.edges) {
		if (
			reachable.has(edge.from.graph_node_id) &&
			dominates(idom, edge.to.graph_node_id, edge.from.graph_node_id)
		) {
			loopBackEdgeIds.add(edge.edge_id);
		}
	}
}

/** Loops entered at more than one node; true when there is any, and the shape is not analyzed further. */
function reportLoopsWithSeveralEntries(
	index: GraphTopologyIndex,
	order: readonly string[],
	forwardOut: (nodeId: string) => GraphEdge[],
	forwardIn: (nodeId: string) => GraphEdge[],
	diagnostics: GraphDiagnostic[],
): boolean {
	const irreducible = loopsWithSeveralEntries(order, forwardOut, forwardIn);
	for (const loop of irreducible) {
		const entries = [...loop.entries]
			.map(([nodeId, from]) => `${nodeId} (from ${from.join(", ")})`)
			.join(" and at ");
		// A parallel branch feeding the middle of a loop needs a join before the loop, not a router.
		const fromParallel = [...loop.entries.values()].flat().some((from) => index.kind(from) !== "DecisionNode" && index.out(from).length > 1);
		diagnostics.push(
			graphError(
				"GRAPH_LOOP_MULTIPLE_ENTRIES",
				"$.edges",
				`The loop through ${loop.nodes.join(", ")} is entered at ${entries}. A loop is entered only through its first node, and every edge that goes back goes to that node. ${fromParallel
					? "A parallel branch must not feed a step inside the loop: join it before the loop, or keep what the loop needs from it in a Graph Variable or a file"
					: "When a round may start at different steps, make the loop's first node a DecisionNode that chooses the step for this round, and send every outside edge and every edge going back to it"}`,
				{
					details: {
						loop_nodes: loop.nodes,
						entries: Object.fromEntries(loop.entries),
					},
				},
			),
		);
	}
	return irreducible.length > 0;
}

/** An edge that leaves a loop from a node other than a DecisionNode. */
function reportInvalidLoopExits(
	index: GraphTopologyIndex,
	loopBackEdgeIds: ReadonlySet<string>,
	diagnostics: GraphDiagnostic[],
): void {
	for (const [header, body] of naturalLoops(index, loopBackEdgeIds)) {
		for (const nodeId of body) {
			if (index.kind(nodeId) === "DecisionNode") continue;
			for (const edge of index.out(nodeId)) {
				if (body.has(edge.to.graph_node_id)) continue;
				diagnostics.push(
					graphError(
						"GRAPH_LOOP_EXIT_INVALID",
						"$.edges",
						`Edge ${edge.edge_id} leaves the loop that starts at ${header} from ${nodeId}, which is not a DecisionNode. A loop is left only through a branch of a DecisionNode in the loop: lead ${nodeId} back into the loop and give the DecisionNode an exit branch to ${edge.to.graph_node_id}`,
						{
							ref: { edge_id: edge.edge_id },
							details: { loop_first_node: header, from: nodeId },
						},
					),
				);
			}
		}
	}
}

/** Whether each node with several forward inputs merges alternatives (xor) or joins parallel branches (and). */
function classifyJoins(
	index: GraphTopologyIndex,
	order: readonly string[],
	loopBackEdgeIds: ReadonlySet<string>,
	forwardIn: (nodeId: string) => GraphEdge[],
	joinKinds: Map<string, GraphJoinKind>,
	diagnostics: GraphDiagnostic[],
): void {
	// A join's kind depends only on the steps before it, so classify in run
	// order; a join not classified yet waits for all of its inputs meanwhile.
	const pending = new Set(order.filter((nodeId) => forwardIn(nodeId).length > 1));
	const game = new GraphTokenGame(
		index,
		loopBackEdgeIds,
		(nodeId) => joinKinds.get(nodeId) ?? (pending.has(nodeId) ? "and" : "xor"),
	);
	for (const nodeId of order) {
		if (!pending.has(nodeId)) continue;
		const inputs = forwardIn(nodeId);
		const together = inputPairsTogether(game, inputs);
		// Unclassified, the node keeps the scheduler's earlier rule and the token game is skipped; later
		// classifications still let it wait for all of its inputs, so they can only lean to "xor".
		if (together === "too_large") {
			diagnostics.push(graphError(
				"GRAPH_FLOW_TOO_LARGE",
				"$.edges",
				`Node ${nodeId} has too many combinations of parallel steps and DecisionNode choices before it to tell whether it merges alternatives or joins parallel branches; the Graph's joins and EndNodes were not checked`,
				{ ref: { graph_node_id: nodeId } },
			));
			continue;
		}
		pending.delete(nodeId);
		const pairs = (inputs.length * (inputs.length - 1)) / 2;
		joinKinds.set(nodeId, together.size === 0 ? "xor" : "and");
		if (together.size === 0 || together.size === pairs) continue;
		const parallel = [...together][0]?.split("|") ?? [];
		const alternative = inputPairs(inputs).find(
			([left, right]) => !together.has(`${left.edge_id}|${right.edge_id}`),
		);
		const sourceOf = (edgeId: string | undefined) =>
			inputs.find((edge) => edge.edge_id === edgeId)?.from.graph_node_id;
		diagnostics.push(
			graphError(
				"GRAPH_JOIN_MIXED",
				"$.edges",
				`Node ${nodeId} merges alternatives that never arrive in the same round (from ${alternative?.[0].from.graph_node_id} and ${alternative?.[1].from.graph_node_id}) and also joins parallel branches (from ${sourceOf(parallel[0])} and ${sourceOf(parallel[1])}). First merge the alternatives of each DecisionNode into one node, then join that node with the parallel branches`,
				{
					ref: { graph_node_id: nodeId },
					details: {
						alternative_edge_ids: alternative?.map((edge) => edge.edge_id),
						parallel_edge_ids: parallel,
					},
				},
			),
		);
	}
}

function inputPairs(inputs: readonly GraphEdge[]): [GraphEdge, GraphEdge][] {
	const pairs: [GraphEdge, GraphEdge][] = [];
	inputs.forEach((left, at) => {
		for (const right of inputs.slice(at + 1)) pairs.push([left, right]);
	});
	return pairs;
}

/**
 * Pairs of inputs that hold tokens at the same time in some reachable state. The node waits for all of
 * its inputs while it is classified, so a token stays on an input until the others arrive whatever the
 * order of the other steps: one order per DecisionNode outcome is enough.
 */
function inputPairsTogether(
	game: GraphTokenGame,
	inputs: readonly GraphEdge[],
): Set<string> | "too_large" {
	const pairs = inputPairs(inputs);
	const together = new Set<string>();
	const result = game.explore(true, (state) => {
		for (const [left, right] of pairs) {
			if (state[game.at(left)] === 1 && state[game.at(right)] === 1) {
				together.add(`${left.edge_id}|${right.edge_id}`);
			}
		}
		return together.size === pairs.length;
	});
	return result === "too_large" ? "too_large" : together;
}
