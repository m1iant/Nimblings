import type { GuardExpression } from "../core";
import {
	preflightAndCompileTypeScript,
	type TypeScriptCompileBindings,
	type TypeScriptDiagnostic,
	type TypeScriptExecutionKind,
} from "../typescriptExecution";
import { type GraphDiagnostic, graphError } from "./definition/diagnostics";
import { parseDraftGraphStrict } from "./definition/schema";
import { hashGraphPayload } from "./revisionIdentity";
import type {
	DraftGraph,
	GraphEdge,
	GraphNode,
	GraphContract,
	GraphSubgraphCallRecord,
} from "./definition/types";
import { expandGraphCalls } from "./subgraph/expand";
import { visibleVariablesForNode } from "./subgraph/variableScope";
import {
	type TeammateResolutionCapability,
	type GraphActorContext,
	type GraphValidationDeps,
	validateDraftGraph,
} from "./validation/validate";


export type CompiledGraph = {
	contract: GraphContract;
	nodes: GraphNode[];
	edges: GraphEdge[];
	subgraph_calls?: GraphSubgraphCallRecord[];
	authored_draft_graph?: DraftGraph;
	graph_hash: string;
};

export type GraphCompileDeps = GraphValidationDeps;

export type CompileGraphInput = {
	draft: DraftGraph;
	actor: GraphActorContext;
	projectRoot: string;
	rootGraphId?: string;
};

export type CompileGraphResult =
	| { ok: true; compiled: CompiledGraph; diagnostics: GraphDiagnostic[] }
	| { ok: false; diagnostics: GraphDiagnostic[] };

export async function compileGraph(
	input: CompileGraphInput,
	deps: GraphCompileDeps = {},
): Promise<CompileGraphResult> {
	const parsed = parseDraftGraphStrict(input.draft);
	if (!parsed.ok) {
		return { ok: false, diagnostics: parsed.diagnostics };
	}
	const authoredDraft = parsed.value;
	const hasGraphCall = authoredDraft.nodes.some((node) => node.kind === "GraphCall");

	let draftToValidate: DraftGraph = authoredDraft;
	let subgraphCalls: GraphSubgraphCallRecord[] = [];
	if (hasGraphCall) {
		const expanded = await expandGraphCalls({
			draft: authoredDraft,
			subgraphResolver: deps.subgraphResolver,
			rootGraphId: input.rootGraphId,
		});
		if (!expanded.ok) {
			return { ok: false, diagnostics: expanded.diagnostics };
		}
		draftToValidate = expanded.expanded;
		subgraphCalls = expanded.subgraphCalls;
	}

	const validation = await validateDraftGraph(
		{ ...input, draft: draftToValidate },
		deps,
	);
	if (!validation.ok) return validation;

	const typeScriptDiagnostics = compileEmbeddedTypeScript(validation.draft);
	if (typeScriptDiagnostics.length > 0) {
		return {
			ok: false,
			diagnostics: [...validation.diagnostics, ...typeScriptDiagnostics],
		};
	}

	const resolvedContract = await resolveGraphContract(
		validation.draft,
		input.projectRoot,
		deps.teammateResolver,
	);
	if (!resolvedContract.ok) {
		return {
			ok: false,
			diagnostics: [...validation.diagnostics, ...resolvedContract.diagnostics],
		};
	}

	const payload = {
		contract: resolvedContract.contract,
		nodes: validation.draft.nodes,
		edges: validation.draft.edges,
		...(subgraphCalls.length > 0 ? { subgraph_calls: subgraphCalls } : {}),
	};

	const compiled: CompiledGraph = {
		...payload,
		...(hasGraphCall ? { authored_draft_graph: authoredDraft } : {}),
		graph_hash: hashGraphPayload(payload),
	};

	return { ok: true, compiled, diagnostics: validation.diagnostics };
}

function compileEmbeddedTypeScript(draft: DraftGraph): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];

	for (const [nodeIndex, node] of draft.nodes.entries()) {
		const visible = visibleVariablesForNode(node, draft.contract.variables);
		const variables = visible.map(({ localName, type }) => ({
			name: localName,
			type,
		}));
		const allVariableNames = variables.map((variable) => variable.name);

		if (node.kind === "TypeScriptNode") {
			const code = node.config.code;
			const boundary = node.subgraph_boundary;
			const path =
				boundary?.role === "enter"
					? `$.nodes[${nodeIndex}].config.prepare`
					: boundary?.role === "exit"
						? `$.nodes[${nodeIndex}].config.receive`
						: `$.nodes[${nodeIndex}].config.code`;
			if (!code) {
				diagnostics.push(
					graphError(
						"GRAPH_COMPILE_INVALID",
						path,
						`TypeScriptNode ${node.graph_node_id} requires config.code`,
						{ ref: { graph_node_id: node.graph_node_id } },
					),
				);
			} else if (boundary?.role === "enter") {
				diagnostics.push(
					...compileNodeTypeScript({
						node,
						kind: "subgraph_prepare",
						code,
						path,
						bindings: {
							variables,
							readableVariables: node.config.reads_variables !== undefined
								? node.config.reads_variables
								: allVariableNames,
							writableVariables: [],
							targetVariables: boundary.target_variables.map((item) => ({
								name: item.local_name,
								type: item.type,
							})),
						},
					}),
				);
			} else if (boundary?.role === "exit") {
				diagnostics.push(
					...compileNodeTypeScript({
						node,
						kind: "subgraph_receive",
						code,
						path,
						bindings: {
							variables,
							readableVariables: node.config.reads_variables !== undefined
								? node.config.reads_variables
								: allVariableNames,
							writableVariables: node.config.writes_variables !== undefined
								? node.config.writes_variables
								: allVariableNames,
						},
					}),
				);
			} else {
				diagnostics.push(
					...compileNodeTypeScript({
						node,
						kind: "node",
						code,
						path,
						bindings: {
							variables,
							readableVariables: node.config.reads_variables !== undefined
								? node.config.reads_variables
								: allVariableNames,
							writableVariables: node.config.writes_variables !== undefined
								? node.config.writes_variables
								: allVariableNames,
						},
					}),
				);
			}
		}

		if (node.kind === "DecisionNode") {
			diagnostics.push(
				...compileNodeTypeScript({
					node,
					kind: "decision",
					code: node.config.code,
					path: `$.nodes[${nodeIndex}].config.code`,
					bindings: {
						variables,
						readableVariables: allVariableNames,
						writableVariables: [],
					},
				}),
			);
		}

		for (const guard of typeScriptGuardsForNode(node, nodeIndex)) {
			diagnostics.push(
				...compileNodeTypeScript({
					node,
					kind: "guard",
					code: guard.code,
					path: guard.path,
					bindings: {
						variables,
						readableVariables: allVariableNames,
						writableVariables: [],
					},
				}),
			);
		}
	}

	return diagnostics;
}

function compileNodeTypeScript(input: {
	node: GraphNode;
	kind: TypeScriptExecutionKind;
	code: string;
	path: string;
	bindings: TypeScriptCompileBindings;
}): GraphDiagnostic[] {
	const result = preflightAndCompileTypeScript({
		kind: input.kind,
		code: input.code,
		bindings: input.bindings,
	});
	if (result.ok) return [];
	return result.diagnostics.map((diagnostic) =>
		graphTypeScriptDiagnostic(input.node, input.path, diagnostic),
	);
}

function graphTypeScriptDiagnostic(
	node: GraphNode,
	path: string,
	diagnostic: TypeScriptDiagnostic,
): GraphDiagnostic {
	const sourceLocation = typeScriptSourceLocation(diagnostic.path);
	const boundary = node.subgraph_boundary;
	const origin = node.subgraph_origin;
	const subject = boundary
		? `GraphCall ${boundary.call_site_id} (${boundary.role === "enter" ? "prepare" : "receive"} -> ${boundary.target_graph_name} ${boundary.target_preview_id})`
		: origin
			? `${node.kind} ${node.graph_node_id} (subgraph ${origin.source_graph_name} ${origin.source_preview_id} node ${origin.source_node_id} at call ${origin.call_site_id})`
			: `${node.kind} ${node.graph_node_id}`;
	return graphError(
		"GRAPH_COMPILE_INVALID",
		path,
		`${subject} TypeScript failed: ${diagnostic.message}${sourceLocation}`,
		{
			ref: { graph_node_id: node.graph_node_id },
			details: {
				typescript_diagnostic_code: diagnostic.code,
				...(diagnostic.path ? { typescript_source_path: diagnostic.path } : {}),
				...(boundary
					? {
							call_site_id: boundary.call_site_id,
							call_path: boundary.call_path,
							target_graph_id: boundary.target_graph_id,
							target_preview_id: boundary.target_preview_id,
						}
					: {}),
				...(origin
					? {
							call_site_id: origin.call_site_id,
							call_path: origin.call_path,
							source_graph_id: origin.source_graph_id,
							source_preview_id: origin.source_preview_id,
							source_node_id: origin.source_node_id,
						}
					: {}),
			},
		},
	);
}

function typeScriptSourceLocation(path: TypeScriptDiagnostic["path"]): string {
	if (!path || path.length < 4) return "";
	return ` (source ${String(path[0])} ${String(path[1])}, ${String(path[2])} ${String(path[3])})`;
}

function typeScriptGuardsForNode(
	node: GraphNode,
	nodeIndex: number,
): Array<{ code: string; path: string }> {
	const guards: Array<{ code: string; path: string }> = [];
	if (node.input_guard) {
		collectTypeScriptGuards(
			node.input_guard.expression,
			`$.nodes[${nodeIndex}].input_guard.expression`,
			guards,
		);
	}
	if (node.output_guard) {
		collectTypeScriptGuards(
			node.output_guard.expression,
			`$.nodes[${nodeIndex}].output_guard.expression`,
			guards,
		);
	}
	return guards;
}

function collectTypeScriptGuards(
	expression: GuardExpression,
	path: string,
	output: Array<{ code: string; path: string }>,
): void {
	if (expression.kind === "check") {
		if (expression.checker.kind === "typescript_guard") {
			output.push({
				code: expression.checker.code,
				path: `${path}.checker.code`,
			});
		}
		return;
	}
	if (expression.kind === "not") {
		collectTypeScriptGuards(expression.item, `${path}.item`, output);
		return;
	}
	for (const [index, item] of expression.items.entries()) {
		collectTypeScriptGuards(item, `${path}.items[${index}]`, output);
	}
}

async function resolveGraphContract(
	draft: DraftGraph,
	projectRoot: string,
	teammateResolver: TeammateResolutionCapability | undefined,
): Promise<
	| { ok: true; contract: GraphContract }
	| { ok: false; diagnostics: ReturnType<typeof graphError>[] }
> {
	if (draft.contract.teammate_refs.length === 0) {
		return {
			ok: true,
			contract: {
				variables: draft.contract.variables,
				teammate_refs: [],
			},
		};
	}

	// Non-empty teammate refs always come with a resolver here: validateDraftGraph reports
	// GRAPH_TEAMMATE_RESOLVER_REQUIRED otherwise, and compileGraph returns before this point.
	const resolver = teammateResolver!;
	const resolved: GraphContract["teammate_refs"] = [];
	const diagnostics: ReturnType<typeof graphError>[] = [];

	for (const ref of draft.contract.teammate_refs) {
		const result = await resolver.resolveTeammateRef(ref, {
			projectRoot,
		});
		if (!result.ok) {
			diagnostics.push(
				graphError(
					"GRAPH_TEAMMATE_RESOLUTION_FAILED",
					"$.contract.teammate_refs",
					result.message ??
						`Failed to resolve teammate reference ${ref.teammateId}`,
					{ ref: { teammate_id: ref.teammateId } },
				),
			);
		} else {
			resolved.push({ teammateId: result.ref.teammateId });
		}
	}

	if (diagnostics.length > 0) {
		return { ok: false, diagnostics };
	}

	return {
		ok: true,
		contract: {
			variables: draft.contract.variables,
			teammate_refs: resolved,
		},
	};
}
