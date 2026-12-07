import { type GuardChecker, type GuardExpression, type GuardInputSelector } from "../../core";
import { type GraphDiagnostic, graphError } from "../definition/diagnostics";
import { nodeKindProducesResult } from "../definition/connectionRules";
import type { DraftGraph, GraphEdge, GraphNode } from "../definition/types";
import { edgeInputName } from "../definition/connectionRules";

export function validateGuardConfiguration(draft: DraftGraph): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	const nodeById = new Map(
		draft.nodes.map((node) => [node.graph_node_id, node]),
	);
	const incomingEdgesByNodeId = new Map<string, GraphEdge[]>();
	for (const edge of draft.edges) {
		const edges = incomingEdgesByNodeId.get(edge.to.graph_node_id) ?? [];
		edges.push(edge);
		incomingEdgesByNodeId.set(edge.to.graph_node_id, edges);
	}

	for (const [nodeIndex, node] of draft.nodes.entries()) {
		const nodePath = `$.nodes[${nodeIndex}]`;
		if (node.incoming_contract?.kind === "regex") {
			try {
				new RegExp(node.incoming_contract.pattern);
			} catch (error) {
				diagnostics.push(
					graphError(
						"GRAPH_GUARD_INVALID",
						`${nodePath}.incoming_contract.pattern`,
						`Node ${node.graph_node_id} incoming_contract regex is invalid: ${error instanceof Error ? error.message : String(error)}`,
						{ ref: { graph_node_id: node.graph_node_id } },
					),
				);
			}
		}

		diagnostics.push(...validateGuardPlacement(node, nodePath));
		if (node.input_guard) {
			diagnostics.push(
				...validateGuardExpressionForNode({
					expression: node.input_guard.expression,
					node,
					nodePath: `${nodePath}.input_guard.expression`,
					incomingEdges: incomingEdgesByNodeId.get(node.graph_node_id) ?? [],
					nodeById,
				}),
			);
		}
		if (node.output_guard) {
			diagnostics.push(
				...validateGuardExpressionForNode({
					expression: node.output_guard.expression,
					node,
					nodePath: `${nodePath}.output_guard.expression`,
					incomingEdges: incomingEdgesByNodeId.get(node.graph_node_id) ?? [],
					nodeById,
				}),
			);
		}
	}

	return diagnostics;
}

function validateGuardPlacement(
	node: GraphNode,
	nodePath: string,
): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	const hasInputGuard = node.input_guard !== undefined;
	const hasOutputGuard = node.output_guard !== undefined;
	if (!hasInputGuard && !hasOutputGuard) return diagnostics;

	if (node.kind === "StartNode" || node.kind === "EndNode") {
		diagnostics.push(
			graphError(
				"GRAPH_GUARD_INVALID",
				nodePath,
				`${node.kind} ${node.graph_node_id} cannot attach ordinary Guard configuration`,
				{ ref: { graph_node_id: node.graph_node_id } },
			),
		);
		return diagnostics;
	}

	if (node.kind === "InputNode" || node.kind === "OutputNode") {
		diagnostics.push(
			graphError(
				"GRAPH_GUARD_INVALID",
				nodePath,
				`${node.kind} ${node.graph_node_id} does not use ordinary InputGuard or OutputGuard`,
				{ ref: { graph_node_id: node.graph_node_id } },
			),
		);
		return diagnostics;
	}

	if (node.kind === "DecisionNode" && hasOutputGuard) {
		diagnostics.push(
			graphError(
				"GRAPH_GUARD_INVALID",
				`${nodePath}.output_guard`,
				`DecisionNode ${node.graph_node_id} does not use OutputGuard`,
				{ ref: { graph_node_id: node.graph_node_id } },
			),
		);
	}

	return diagnostics;
}

function validateGuardExpressionForNode(input: {
	expression: GuardExpression;
	node: GraphNode;
	nodePath: string;
	incomingEdges: GraphEdge[];
	nodeById: ReadonlyMap<string, GraphNode>;
}): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	walkGuardExpression(
		input.expression,
		input.nodePath,
		(checker, checkerPath) => {
			if (checker.kind === "regex") {
				try {
					new RegExp(checker.pattern, checker.flags);
				} catch (error) {
					diagnostics.push(
						graphError(
							"GRAPH_GUARD_INVALID",
							`${checkerPath}.pattern`,
							`Guard regex checker is invalid: ${error instanceof Error ? error.message : String(error)}`,
							{ ref: { graph_node_id: input.node.graph_node_id } },
						),
					);
				}
			}

			const selector = guardCheckerInputSelector(checker);
			if (selector?.kind !== "data_input") return;
			const candidateEdges = input.incomingEdges.filter((edge) => {
				const source = input.nodeById.get(edge.from.graph_node_id);
				return source ? (nodeKindProducesResult(source.kind) || source.kind === "DecisionNode") : false;
			});
			const matches =
				"input_name" in selector
					? candidateEdges.filter(
							(edge) =>
								edgeInputName(edge) === selector.input_name,
						)
					: candidateEdges.filter(
							(edge) => edge.from.graph_node_id === selector.source_node_id,
						);
			if (matches.length === 1) return;

			diagnostics.push(
				graphError(
					"GRAPH_GUARD_INVALID",
					`${checkerPath}.input`,
					matches.length === 0
						? `Guard selector on ${input.node.graph_node_id} does not match an incoming result-producing execution edge`
						: `Guard selector on ${input.node.graph_node_id} is ambiguous across ${matches.length} incoming result edges`,
					{
						ref: { graph_node_id: input.node.graph_node_id },
						details: { selector },
					},
				),
			);
		},
	);
	return diagnostics;
}

function walkGuardExpression(
	expression: GuardExpression,
	path: string,
	visitChecker: (checker: GuardChecker, path: string) => void,
): void {
	if (expression.kind === "check") {
		visitChecker(expression.checker, `${path}.checker`);
		return;
	}

	if (expression.kind === "not") {
		walkGuardExpression(expression.item, `${path}.item`, visitChecker);
		return;
	}

	expression.items.forEach((item, index) => {
		walkGuardExpression(item, `${path}.items[${index}]`, visitChecker);
	});
}

function guardCheckerInputSelector(
	checker: GuardChecker,
): GuardInputSelector | null {
	switch (checker.kind) {
		case "json_parse":
		case "json_schema":
		case "not_null":
		case "type":
		case "regex":
		case "enum":
			return checker.input;
		default:
			return null;
	}
}
