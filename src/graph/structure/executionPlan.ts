import { graphFlowShape } from "./loopJoinAnalysis";
import { indexParallelSections, parallelStructure, type ParallelSectionIndex } from "./parallelSections";
import type { GraphTopology } from "./topologyIndex";
import { createGraphCache } from "./topologyIndex";

/** Rules on groups of connections, not mutually exclusive edge types. */
export type ConnectionRule = "none" | "single" | "xor" | "and";
export type NodeExecutionPlan = {
	receive: ConnectionRule;
	send: ConnectionRule;
};
export type GraphExecutionPlan = {
	nodes: ReadonlyMap<string, NodeExecutionPlan>;
	loopBackEdgeIds: ReadonlySet<string>;
	sections: ParallelSectionIndex;
};

const planCache = createGraphCache(
	64,
	(graph: GraphTopology) => JSON.stringify([
		graph.nodes.map(node => [node.graph_node_id, node.kind, node.kind === "AINode" ? node.teammate_ref?.teammateId : null]),
		graph.edges.map(edge => [edge.edge_id, edge.from.graph_node_id, edge.to.graph_node_id, edge.condition, edge.input_name]),
	]),
	buildExecutionPlan,
);

/** Compile scheduling behavior from node protocols and topology. Also rebuilt when loading a snapshot. */
export function graphExecutionPlan(graph: GraphTopology): GraphExecutionPlan {
	return planCache(graph);
}

function buildExecutionPlan(graph: GraphTopology): GraphExecutionPlan {
	const shape = graphFlowShape(graph);
	const parallel = parallelStructure(graph);
	const invalid = [...shape.diagnostics, ...parallel.diagnostics].filter(item => item.severity === "error");
	if (invalid.length) throw new Error(`graph_execution_plan_invalid: ${invalid.map(item => item.message).join("; ")}`);
	const nodes = new Map<string, NodeExecutionPlan>();
	for (const node of graph.nodes) {
		const incoming = graph.edges.filter(edge => edge.to.graph_node_id === node.graph_node_id);
		const outgoing = graph.edges.filter(edge => edge.from.graph_node_id === node.graph_node_id);
		const forward = incoming.filter(edge => !shape.loopBackEdgeIds.has(edge.edge_id));
		nodes.set(node.graph_node_id, {
			receive: incoming.length === 0 ? "none" : forward.length <= 1 ? "single" : shape.joinKinds.get(node.graph_node_id)!,
			send: outgoing.length === 0 ? "none" : outgoing.length === 1 ? "single" : node.kind === "DecisionNode" ? "xor" : "and",
		});
	}
	return { nodes, loopBackEdgeIds: shape.loopBackEdgeIds, sections: indexParallelSections(graph) };
}
