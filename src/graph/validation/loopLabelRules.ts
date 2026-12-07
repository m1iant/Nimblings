import { type GraphDiagnostic, graphError, graphWarning } from "../definition/diagnostics";
import { type GraphTopology } from "../structure/topologyIndex";
import { graphLoops } from "../structure/loops";

export const GRAPH_LOOP_LABEL_MAX_CHARS = 20;

/** A loop with more nodes than this needs a loop_label. */
export const GRAPH_LOOP_LABEL_NODE_LIMIT = 7;

/** loop_label sits on a loop's first node, stays short, and names every loop larger than the limit. */
export function validateLoopLabels(graph: GraphTopology): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	const loops = graphLoops(graph);
	const firstNodes = new Set(loops.flatMap((loop) => (loop.firstNodeId ? [loop.firstNodeId] : [])));
	for (const node of graph.nodes) {
		const label = node.loop_label;
		if (label === undefined) continue;
		const nodeId = node.graph_node_id;
		if (!firstNodes.has(nodeId)) {
			const around = loops.findLast((loop) => loop.firstNodeId && loop.nodeIds.includes(nodeId));
			diagnostics.push(graphError(
				"GRAPH_LOOP_LABEL_INVALID",
				"$.nodes",
				`Node ${nodeId} has loop_label "${label}", but no loop starts at it. ${around
					? `It is inside the loop that starts at ${around.firstNodeId}: put the loop_label on ${around.firstNodeId}`
					: "It is in no loop: remove its loop_label"}`,
				{ ref: { graph_node_id: nodeId } },
			));
			continue;
		}
		const length = [...label.trim()].length;
		if (length > GRAPH_LOOP_LABEL_MAX_CHARS || /[\r\n]/.test(label) || length === 0) {
			diagnostics.push(graphError(
				"GRAPH_LOOP_LABEL_INVALID",
				"$.nodes",
				`Node ${nodeId} loop_label "${label}" is ${length > GRAPH_LOOP_LABEL_MAX_CHARS ? `${length} characters long` : "not one line of text"}. A loop_label names what the loop does in one line of at most ${GRAPH_LOOP_LABEL_MAX_CHARS} characters, such as "Fix failing tests" or "Each chapter"`,
				{ ref: { graph_node_id: nodeId } },
			));
		}
	}
	for (const loop of loops) {
		const firstNodeId = loop.firstNodeId;
		if (!firstNodeId || loop.nodeIds.length <= GRAPH_LOOP_LABEL_NODE_LIMIT) continue;
		if (graph.nodes.find((node) => node.graph_node_id === firstNodeId)?.loop_label !== undefined) continue;
		diagnostics.push(graphWarning(
			"GRAPH_LOOP_LABEL_MISSING",
			"$.nodes",
			`The loop that starts at ${firstNodeId} has ${loop.nodeIds.length} nodes (${loop.nodeIds.join(", ")}) and no name. Give ${firstNodeId} a loop_label: what the loop does, in at most ${GRAPH_LOOP_LABEL_MAX_CHARS} characters (such as "Review each chapter"), so the canvas can show it. To save the Graph without a name, submit it again with force: true`,
			{ ref: { graph_node_id: firstNodeId }, details: { loop_nodes: loop.nodeIds } },
		));
	}
	return diagnostics;
}
