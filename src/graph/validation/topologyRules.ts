import { didYouMean } from "../../core";
import { type GraphDiagnostic, graphError } from "../definition/diagnostics";
import { checkEdgeNodeKinds, type EdgeNodeKindsResult } from "../definition/connectionRules";

import type { DraftGraph, GraphEdge, GraphNode } from "../definition/types";
import { edgeInputName } from "../definition/connectionRules";
import { reachableFrom } from "../structure/graphAlgorithms";

export function validateGraphTopology(draft: DraftGraph): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	const nodesById = new Map<string, GraphNode>();
	const edgesById = new Map<string, GraphEdge>();

	draft.nodes.forEach((node, index) => {
		const existing = nodesById.get(node.graph_node_id);
		if (existing) {
			diagnostics.push(
				graphError(
					"GRAPH_DUPLICATE_NODE_ID",
					`$.nodes[${index}].graph_node_id`,
					`Duplicate graph_node_id ${node.graph_node_id}`,
					{ ref: { graph_node_id: node.graph_node_id } },
				),
			);
		}
		nodesById.set(node.graph_node_id, node);
	});

	draft.edges.forEach((edge, index) => {
		const existing = edgesById.get(edge.edge_id);
		if (existing) {
			diagnostics.push(
				graphError(
					"GRAPH_DUPLICATE_EDGE_ID",
					`$.edges[${index}].edge_id`,
					`Duplicate edge_id ${edge.edge_id}`,
					{ ref: { edge_id: edge.edge_id } },
				),
			);
		}
		edgesById.set(edge.edge_id, edge);
	});

	diagnostics.push(...validateStartEnd(draft));
	diagnostics.push(...validateEndpoints(draft, nodesById));
	diagnostics.push(...validateEdgeShape(draft));
	diagnostics.push(...validateEdgeNodeKinds(draft, nodesById));
	diagnostics.push(...validateExecutionInputs(draft));
	diagnostics.push(...validateEdgeLabels(draft, nodesById));
	diagnostics.push(...validateOutputNodes(draft));
	diagnostics.push(...validateExecutionCycles(draft, nodesById));

	return diagnostics;
}

function validateStartEnd(draft: DraftGraph): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	const startNodes = draft.nodes.filter((node) => node.kind === "StartNode");
	const endNodes = draft.nodes.filter((node) => node.kind === "EndNode");

	if (startNodes.length !== 1 || endNodes.length === 0) {
		diagnostics.push(
			graphError(
				"GRAPH_START_END_COUNT",
				"$.nodes",
				`DraftGraph must contain exactly one StartNode and at least one EndNode; it has ${startNodes.length} StartNode${startNodes.length === 1 ? "" : "s"} and ${endNodes.length} EndNode${endNodes.length === 1 ? "" : "s"}`,
				{
					details: {
						start_count: startNodes.length,
						end_count: endNodes.length,
					},
				},
			),
		);
		return diagnostics;
	}

	const start = startNodes[0];
	const startIncoming = draft.edges.filter(
		(edge) => edge.to.graph_node_id === start.graph_node_id,
	);
	const startOutgoing = draft.edges.filter(
		(edge) =>

			edge.from.graph_node_id === start.graph_node_id,
	);
	if (startIncoming.length !== 0 || startOutgoing.length === 0) {
		diagnostics.push(
			graphError(
				"GRAPH_START_END_DEGREE",
				"$.nodes",
				"StartNode must have no incoming edges and at least one outgoing execution edge",
				{ ref: { graph_node_id: start.graph_node_id } },
			),
		);
	}

	for (const end of endNodes) {
		const endOutgoing = draft.edges.filter(
			(edge) => edge.from.graph_node_id === end.graph_node_id,
		);
		const endIncoming = draft.edges.filter(
			(edge) =>
				 edge.to.graph_node_id === end.graph_node_id,
		);
		if (endOutgoing.length !== 0 || endIncoming.length === 0) {
			diagnostics.push(
				graphError(
					"GRAPH_START_END_DEGREE",
					"$.nodes",
					"EndNode must have no outgoing edges and at least one incoming execution edge",
					{ ref: { graph_node_id: end.graph_node_id } },
				),
			);
		}
	}

	// Several EndNodes record different outcomes of a run; each label names one.
	if (endNodes.length > 1) {
		const seen = new Map<string, string>();
		for (const end of endNodes) {
			const label = end.label?.trim() ?? "";
			const key = label.toLowerCase();
			const twin = seen.get(key);
			if (label && !twin) {
				seen.set(key, end.graph_node_id);
				continue;
			}
			diagnostics.push(
				graphError(
					"GRAPH_END_LABEL_INVALID",
					"$.nodes",
					label
						? `EndNodes ${twin} and ${end.graph_node_id} have the same label "${label}". With several EndNodes, each label names the outcome its runs end with, for example Done, Failed or Stopped`
						: `EndNode ${end.graph_node_id} has no label. With several EndNodes, each label names the outcome its runs end with, for example Done, Failed or Stopped`,
					{ ref: { graph_node_id: end.graph_node_id } },
				),
			);
		}
	}

	return diagnostics;
}

function validateEndpoints(
	draft: DraftGraph,
	nodesById: Map<string, GraphNode>,
): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];

	draft.edges.forEach((edge, index) => {
		const fromNode = nodesById.get(edge.from.graph_node_id);
		const toNode = nodesById.get(edge.to.graph_node_id);

		if (!fromNode) {
			diagnostics.push(
				graphError(
					"GRAPH_ENDPOINT_NOT_FOUND",
					`$.edges[${index}].from.graph_node_id`,
					`Edge ${edge.edge_id} references missing source node ${edge.from.graph_node_id}${didYouMean(edge.from.graph_node_id, [...nodesById.keys()])}. Node ids in this draft: ${listNodeIdsForMessage(nodesById)}`,
					{
						ref: {
							edge_id: edge.edge_id,
							graph_node_id: edge.from.graph_node_id,
						},
					},
				),
			);
		}

		if (!toNode) {
			diagnostics.push(
				graphError(
					"GRAPH_ENDPOINT_NOT_FOUND",
					`$.edges[${index}].to.graph_node_id`,
					`Edge ${edge.edge_id} references missing target node ${edge.to.graph_node_id}${didYouMean(edge.to.graph_node_id, [...nodesById.keys()])}. Node ids in this draft: ${listNodeIdsForMessage(nodesById)}`,
					{
						ref: {
							edge_id: edge.edge_id,
							graph_node_id: edge.to.graph_node_id,
						},
					},
				),
			);
		}

		if (edge.from.graph_node_id === edge.to.graph_node_id) {
			diagnostics.push(
				graphError(
					"GRAPH_SELF_LOOP",
					`$.edges[${index}]`,
					`Edge ${edge.edge_id} cannot target its own source node`,
					{
						ref: {
							edge_id: edge.edge_id,
							graph_node_id: edge.from.graph_node_id,
						},
					},
				),
			);
		}
	});

	return diagnostics;
}

/** Up to 20 node ids, so a wrong id can be corrected without re-reading the draft. */
function listNodeIdsForMessage(nodesById: Map<string, GraphNode>): string {
	const ids = [...nodesById.keys()];
	return `${ids.slice(0, 20).join(", ") || "(none)"}${ids.length > 20 ? `, … (${ids.length} nodes)` : ""}`;
}

function validateEdgeShape(draft: DraftGraph): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	const directedPairs = new Map<string, GraphEdge>();
	const decisionEdges: DecisionEdgeCounts = {
		defaultEdges: new Map<string, number>(),
		caseValues: new Map<string, Set<string>>(),
		booleanTrueEdges: new Map<string, number>(),
	};
	const nodesById = new Map(
		draft.nodes.map((node) => [node.graph_node_id, node]),
	);

	// One pass in edge order: each edge's duplicate check comes before its condition check.
	draft.edges.forEach((edge, index) => {
		checkDuplicateEdge(edge, index, directedPairs, nodesById, diagnostics);
		checkDecisionCondition(edge, index, nodesById.get(edge.from.graph_node_id), decisionEdges, diagnostics);
	});
	reportRepeatedDecisionEdges(decisionEdges, diagnostics);

	return diagnostics;
}

type DecisionEdgeCounts = {
	defaultEdges: Map<string, number>;
	caseValues: Map<string, Set<string>>;
	booleanTrueEdges: Map<string, number>;
};

/** Two edges from the same node to the same node; the later edge is reported against the one seen just before it. */
function checkDuplicateEdge(
	edge: GraphEdge,
	index: number,
	directedPairs: Map<string, GraphEdge>,
	nodesById: Map<string, GraphNode>,
	diagnostics: GraphDiagnostic[],
): void {
	const directedPair = `${edge.kind}:${edge.from.graph_node_id}->${edge.to.graph_node_id}`;
	const existing = directedPairs.get(directedPair);
	if (existing) {
		diagnostics.push(
			graphError(
				"GRAPH_DUPLICATE_DIRECTED_PAIR",
				`$.edges[${index}]`,
				nodesById.get(edge.from.graph_node_id)?.kind === "DecisionNode"
					? `Edges ${existing.edge_id} and ${edge.edge_id} both go from DecisionNode ${edge.from.graph_node_id} to ${edge.to.graph_node_id}. Two nodes are joined by one ${edge.kind} edge: when several outcomes lead to ${edge.to.graph_node_id}, let the Decision's code return one case for all of them and keep one edge with that case`
					: `Edges ${existing.edge_id} and ${edge.edge_id} both go from ${edge.from.graph_node_id} to ${edge.to.graph_node_id}. Two nodes are joined by one ${edge.kind} edge: remove ${edge.edge_id}`,
				{ ref: { edge_id: edge.edge_id }, details: { first_edge_id: existing.edge_id } },
			),
		);
	}
	directedPairs.set(directedPair, edge);
}

/** A condition only on a DecisionNode's edges, required there; repeated case values reported now, repeated defaults and trues counted. */
function checkDecisionCondition(
	edge: GraphEdge,
	index: number,
	fromNode: GraphNode | undefined,
	counts: DecisionEdgeCounts,
	diagnostics: GraphDiagnostic[],
): void {
	if (edge.condition && fromNode?.kind !== "DecisionNode") {
		diagnostics.push(
			graphError(
				"GRAPH_INVALID_DECISION_EDGE",
				`$.edges[${index}].condition`,
				"Only DecisionNode outgoing execution edges may carry a condition",
				{
					ref: {
						edge_id: edge.edge_id,
						graph_node_id: edge.from.graph_node_id,
					},
				},
			),
		);
	}

	if (fromNode?.kind === "DecisionNode") {
		if (!edge.condition) {
			diagnostics.push(
				graphError(
					"GRAPH_INVALID_DECISION_EDGE",
					`$.edges[${index}].condition`,
					"DecisionNode outgoing execution edges require an explicit condition",
					{
						ref: {
							edge_id: edge.edge_id,
							graph_node_id: edge.from.graph_node_id,
						},
					},
				),
			);
		} else if (edge.condition.kind === "default") {
			counts.defaultEdges.set(
				fromNode.graph_node_id,
				(counts.defaultEdges.get(fromNode.graph_node_id) ?? 0) + 1,
			);
		} else if (edge.condition.kind === "decision_case") {
			const values =
				counts.caseValues.get(fromNode.graph_node_id) ?? new Set<string>();
			if (values.has(edge.condition.value)) {
				diagnostics.push(
					graphError(
						"GRAPH_INVALID_DECISION_EDGE",
						`$.edges[${index}].condition.value`,
						`DecisionNode ${fromNode.graph_node_id} has duplicate decision_case value ${edge.condition.value}`,
						{
							ref: {
								edge_id: edge.edge_id,
								graph_node_id: edge.from.graph_node_id,
							},
						},
					),
				);
			}
			values.add(edge.condition.value);
			counts.caseValues.set(fromNode.graph_node_id, values);
		} else if (
			edge.condition.kind === "boolean" &&
			edge.condition.expected === true
		) {
			counts.booleanTrueEdges.set(
				fromNode.graph_node_id,
				(counts.booleanTrueEdges.get(fromNode.graph_node_id) ?? 0) + 1,
			);
		}
	}
}

/** After every edge: first each DecisionNode with several defaults, then each with several boolean trues. */
function reportRepeatedDecisionEdges(counts: DecisionEdgeCounts, diagnostics: GraphDiagnostic[]): void {
	for (const [graphNodeId, count] of counts.defaultEdges) {
		if (count > 1) {
			diagnostics.push(
				graphError(
					"GRAPH_INVALID_DECISION_EDGE",
					"$.edges",
					`DecisionNode ${graphNodeId} has more than one default outgoing edge`,
					{ ref: { graph_node_id: graphNodeId } },
				),
			);
		}
	}

	for (const [graphNodeId, count] of counts.booleanTrueEdges) {
		if (count > 1) {
			diagnostics.push(
				graphError(
					"GRAPH_INVALID_DECISION_EDGE",
					"$.edges",
					`DecisionNode ${graphNodeId} has more than one boolean true outgoing edge`,
					{ ref: { graph_node_id: graphNodeId } },
				),
			);
		}
	}
}

function validateEdgeNodeKinds(
	draft: DraftGraph,
	nodesById: Map<string, GraphNode>,
): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];

	draft.edges.forEach((edge, index) => {
		const fromNode = nodesById.get(edge.from.graph_node_id);
		const toNode = nodesById.get(edge.to.graph_node_id);
		if (!fromNode || !toNode) return;

		const result = checkEdgeNodeKinds(fromNode.kind, toNode.kind);
		if (result.ok) return;

		diagnostics.push(
			graphError(
				"GRAPH_INVALID_HANDOFF",
				`$.edges[${index}]`,
				graphAdjacencyErrorMessage(edge, fromNode, toNode, result.reason),
				{
					ref: { edge_id: edge.edge_id },
					details: {
						previous_node_kind: fromNode.kind,
									next_node_kind: toNode.kind,
						reason: result.reason,
					},
				},
			),
		);
	});

	return diagnostics;
}

function graphAdjacencyErrorMessage(
	edge: GraphEdge, fromNode: GraphNode, toNode: GraphNode,
	reason: Extract<EdgeNodeKindsResult, { ok: false }>["reason"],
): string {
	if (reason === "from_end") return `EndNode ${fromNode.graph_node_id} cannot have outgoing edges`;
	if (reason === "to_start") return `StartNode ${toNode.graph_node_id} cannot have incoming edges`;
	return `OutputNode ${toNode.graph_node_id} requires a result producer or a DecisionNode forwarding its upstream result (edge ${edge.edge_id})`;
}

/** Input naming and value contracts; AND/XOR and loop structure are checked over the whole graph. */
function validateExecutionInputs(draft: DraftGraph): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	for (const node of draft.nodes) {
		const incoming = draft.edges.filter(edge => edge.to.graph_node_id === node.graph_node_id);
		const names = incoming.map(edge => edgeInputName(edge));
		if (new Set(names).size !== names.length) diagnostics.push(graphError(
			"GRAPH_INPUT_NAME_INVALID", "$.edges",
			`Node ${node.graph_node_id} has duplicate input names. Each incoming connection must have a distinct input name (default: source node ID).`,
			{ ref: { graph_node_id: node.graph_node_id } },
		));
		if (node.kind === "AINode") diagnostics.push(...validateAINodeInputs(draft, node, incoming));
	}
	return diagnostics;
}

/**
 * Whether a way of at least one edge leads from fromNodeId to toNodeId. An empty node id is never
 * walked through (validateGraphBehavior may get a draft that was not strictly parsed), but it can
 * still be the target.
 */
function directedPathExists(
	edges: readonly GraphEdge[],
	fromNodeId: string,
	toNodeId: string,
): boolean {
	if (!fromNodeId) return false;
	const successorsOf = (nodeId: string) =>
		nodeId
			? edges.filter((edge) => edge.from.graph_node_id === nodeId).map((edge) => edge.to.graph_node_id)
			: [];
	return successorsOf(fromNodeId).some(
		(next) => next === toNodeId || reachableFrom(next, successorsOf).has(toNodeId),
	);
}

/** Node kinds whose result reaches an AINode as a string: a TypeScriptNode return, an upstream AINode's `text`, an InputNode answer. */
const AI_NODE_STRING_PRODUCERS = new Set<GraphNode["kind"]>([
	"TypeScriptNode",
	"AINode",
	"InputNode",
]);

function validateAINodeInputs(
	draft: DraftGraph,
	node: GraphNode,
	incomingEdges: readonly GraphEdge[],
): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	const nodesById = new Map(draft.nodes.map(item => [item.graph_node_id, item]));
	const incomingByNode = new Map<string, GraphEdge[]>();
	for (const edge of draft.edges) {
		const inputs = incomingByNode.get(edge.to.graph_node_id) ?? [];
		inputs.push(edge);
		incomingByNode.set(edge.to.graph_node_id, inputs);
	}
	for (const edge of incomingEdges) {
		// Decisions forward their input, including through chains and loop backedges.
		// Stop at a real producer: its own inputs do not determine its output type.
		const pending = [{ nodeId: edge.from.graph_node_id, decisions: [] as string[] }];
		const visited = new Set<string>();
		for (const candidate of pending) {
			if (visited.has(candidate.nodeId)) continue;
			visited.add(candidate.nodeId);
			const producer = nodesById.get(candidate.nodeId);
			if (!producer) continue;
			if (producer.kind === "DecisionNode") {
				for (const input of incomingByNode.get(producer.graph_node_id) ?? []) {
					pending.push({ nodeId: input.from.graph_node_id, decisions: [producer.graph_node_id, ...candidate.decisions] });
				}
				continue;
			}
			if (AI_NODE_STRING_PRODUCERS.has(producer.kind) || producer.kind === "StartNode" || producer.kind === "OutputNode") continue;
			const via = candidate.decisions.length ? ` via DecisionNode ${candidate.decisions.join(" -> ")}` : "";
			diagnostics.push(
				graphError(
					"GRAPH_AI_NODE_INPUT_INVALID",
					"$.edges",
					`Execution edge ${edge.edge_id} hands a ${producer.kind} result from ${producer.graph_node_id}${via} to AINode ${node.graph_node_id}, but an AINode only receives a string: a TypeScriptNode return, an upstream AINode's text, or an InputNode answer. Put a TypeScriptNode on this path before the AINode that checks the result object and returns its message`,
					{
						ref: { edge_id: edge.edge_id },
						details: {
							graph_node_id: node.graph_node_id,
							producer_node_id: producer.graph_node_id,
							producer_kind: producer.kind,
							...(candidate.decisions.length ? { decision_node_ids: candidate.decisions } : {}),
						},
					},
				),
			);
		}
	}
	return diagnostics;
}

export const GRAPH_EDGE_LABEL_MAX_CHARS = 6;

/**
 * Edge labels name a routing outcome and nothing else: only an edge leaving a
 * DecisionNode or an edge that re-enters a loop may carry one, at most six
 * teammates. Everything else is read from the node labels.
 */
function validateEdgeLabels(
	draft: DraftGraph,
	nodesById: Map<string, GraphNode>,
): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	draft.edges.forEach((edge, index) => {
		if (edge.label === undefined) return;
		const path = `$.edges[${index}].label`;
		const fromDecision =
			nodesById.get(edge.from.graph_node_id)?.kind === "DecisionNode";
		const reentersLoop = directedPathExists(
			draft.edges,
			edge.to.graph_node_id,
			edge.from.graph_node_id,
		);
		if (!fromDecision && !reentersLoop) {
			diagnostics.push(
				graphError(
					"GRAPH_EDGE_LABEL_INVALID",
					path,
					`Edge ${edge.edge_id} must not carry a label: only an edge leaving a DecisionNode or an edge that returns into a loop names its routing outcome. Describe the step in the node labels instead`,
					{ ref: { edge_id: edge.edge_id } },
				),
			);
			return;
		}
		if ([...edge.label].length > GRAPH_EDGE_LABEL_MAX_CHARS) {
			diagnostics.push(
				graphError(
					"GRAPH_EDGE_LABEL_INVALID",
					path,
					`Edge ${edge.edge_id} label "${edge.label}" is longer than ${GRAPH_EDGE_LABEL_MAX_CHARS} characters; name only the routing outcome, such as pass, revise or retry`,
					{ ref: { edge_id: edge.edge_id } },
				),
			);
		}
	});
	return diagnostics;
}

function validateOutputNodes(draft: DraftGraph): GraphDiagnostic[] {
	return draft.nodes.filter(node => node.kind === "OutputNode").flatMap(node => {
		const incoming = draft.edges.filter(edge => edge.to.graph_node_id === node.graph_node_id);
		const outgoing = draft.edges.filter(edge => edge.from.graph_node_id === node.graph_node_id);
		return incoming.length === 1 && outgoing.length <= 1 ? [] : [graphError(
			"GRAPH_INVALID_OUTPUT_NODE", "$.edges",
			"OutputNode must have exactly one incoming execution edge from a result producer or forwarding DecisionNode, and at most one outgoing edge",
			{ ref: { graph_node_id: node.graph_node_id } },
		)];
	});
}

function validateExecutionCycles(
	draft: DraftGraph,
	nodesById: Map<string, GraphNode>,
): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	// Every execution connection participates in structured-loop validation.
	const edges = draft.edges;
	const components = findStronglyConnectedComponents(draft.nodes, edges);

	for (const component of components) {
		const hasSelfLoop = edges.some(
			(edge) =>
				edge.from.graph_node_id === edge.to.graph_node_id &&
				component.includes(edge.from.graph_node_id),
		);
		if (component.length < 2 && !hasSelfLoop) continue;

		const componentSet = new Set(component);
		const hasDecision = component.some(
			(graphNodeId) => nodesById.get(graphNodeId)?.kind === "DecisionNode",
		);
		const hasExit = edges.some(
			(edge) =>
				componentSet.has(edge.from.graph_node_id) &&
				!componentSet.has(edge.to.graph_node_id),
		);

		if (!hasDecision || !hasExit) {
			diagnostics.push(
				graphError(
					"GRAPH_UNBOUNDED_LOOP",
					"$.edges",
					`A loop must include a DecisionNode and an exit edge: ${component.join(" -> ")}`,
					{ details: { component } },
				),
			);
		}
	}

	return diagnostics;
}

function findStronglyConnectedComponents(
	nodes: readonly GraphNode[],
	edges: readonly GraphEdge[],
): string[][] {
	const outgoing = adjacency(nodes, edges);
	const reverse = new Map<string, string[]>();
	for (const node of nodes) reverse.set(node.graph_node_id, []);
	for (const edge of edges) {
		reverse.get(edge.to.graph_node_id)?.push(edge.from.graph_node_id);
	}

	const visited = new Set<string>();
	const order: string[] = [];
	const visit = (graphNodeId: string) => {
		if (visited.has(graphNodeId)) return;
		visited.add(graphNodeId);
		for (const next of outgoing.get(graphNodeId) ?? []) visit(next);
		order.push(graphNodeId);
	};
	for (const node of nodes) visit(node.graph_node_id);

	const assigned = new Set<string>();
	const components: string[][] = [];
	const assign = (graphNodeId: string, component: string[]) => {
		if (assigned.has(graphNodeId)) return;
		assigned.add(graphNodeId);
		component.push(graphNodeId);
		for (const next of reverse.get(graphNodeId) ?? []) assign(next, component);
	};

	for (const graphNodeId of order.reverse()) {
		if (assigned.has(graphNodeId)) continue;
		const component: string[] = [];
		assign(graphNodeId, component);
		components.push(component);
	}

	return components;
}

function adjacency(
	nodes: readonly GraphNode[],
	edges: readonly GraphEdge[],
): Map<string, string[]> {
	const outgoing = new Map<string, string[]>();
	for (const node of nodes) outgoing.set(node.graph_node_id, []);
	for (const edge of edges) {
		outgoing.get(edge.from.graph_node_id)?.push(edge.to.graph_node_id);
	}
	return outgoing;
}
