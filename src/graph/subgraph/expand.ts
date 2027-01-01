import type { JsonValue, RequestedAbilityPolicy } from "../../core";
import { type GraphDiagnostic, graphError } from "../definition/diagnostics";
import { isGraphLocalId } from "../definition/localIds";
import type {
	DraftGraph,
	GraphCallNode,
	GraphDefinition,
	GraphEdge,
	GraphNode,
	GraphNodeSubgraphBoundary,
	GraphNodeSubgraphOrigin,
	GraphNodeSubgraphTargetVariable,
	GraphSubgraphCallRecord,
	GraphTeammateRef,
	GraphVariableDecl,
	TypeScriptNode,
} from "../definition/types";
import { edgeIdFor } from "../source/parse";
import { SCOPED_SUBGRAPH_VARIABLE_PREFIX } from "./variableScope";

export const MAX_GRAPH_CALL_DEPTH = 4;
export const MAX_EXPANDED_GRAPH_NODES = 200;

export type ResolvedSubgraphTarget = {
	graph_id: string;
	graph_preview_id: string;
	graph_snapshot_id: string;
	name: string;
	graph: GraphDefinition;
	graph_hash: string;
};

export type SubgraphResolutionCapability = {
	resolveSubgraphPreview: (
		graphPreviewId: string,
	) => Promise<
		| { ok: true; target: ResolvedSubgraphTarget }
		| { ok: false; message?: string }
	>;
};

export type ExpandSubgraphsResult =
	| {
			ok: true;
			expanded: DraftGraph;
			subgraphCalls: GraphSubgraphCallRecord[];
			diagnostics: GraphDiagnostic[];
	  }
	| {
			ok: false;
			diagnostics: GraphDiagnostic[];
	  };

/**
 * Compile-time expansion of all `GraphCall` nodes into a single root Graph with
 * explicit `SubgraphEnter` / `SubgraphExit` boundary micro-nodes, isolated
 * scoped variable storage keys, monotonic ability-policy narrowing, and full
 * source provenance.
 */
export async function expandGraphCalls(input: {
	draft: DraftGraph;
	subgraphResolver?: SubgraphResolutionCapability;
	/** Ancestor graph IDs (if known, e.g. when updating an existing Graph) to reject direct self-calls. */
	rootGraphId?: string;
}): Promise<ExpandSubgraphsResult> {
	const hasGraphCall = input.draft.nodes.some((node) => node.kind === "GraphCall");
	if (!hasGraphCall) {
		return { ok: true, expanded: input.draft, subgraphCalls: [], diagnostics: [] };
	}
	if (!input.subgraphResolver) {
		const firstIndex = input.draft.nodes.findIndex((node) => node.kind === "GraphCall");
		const firstNode = input.draft.nodes[firstIndex];
		const nodeId = firstNode?.graph_node_id ?? "GraphCall";
		const previewRef = firstNode?.kind === "GraphCall" ? firstNode.config.graph_preview_id : "";
		return {
			ok: false,
			diagnostics: [
				graphError(
					"GRAPH_SUBGRAPH_RESOLVER_REQUIRED",
					`$.nodes[${firstIndex}].config.graph_preview_id`,
					`GraphCall ${nodeId} requires a subgraph resolver to expand referenced Graph ${previewRef}.`,
					{ ref: { graph_node_id: nodeId } },
				),
			],
		};
	}

	const diagnostics: GraphDiagnostic[] = [];
	const ancestorGraphIds = input.rootGraphId ? [input.rootGraphId] : [];
	const result = await expandLevel({
		draft: input.draft,
		resolver: input.subgraphResolver,
		ancestorGraphIds,
		ancestorPreviewIds: [],
		callPath: [],
		parentCallSiteId: undefined,
		inheritedPolicies: [],
		depth: 0,
		diagnostics,
	});

	if (diagnostics.some((d) => d.severity === "error") || !result) {
		return { ok: false, diagnostics };
	}

	if (result.draft.nodes.length > MAX_EXPANDED_GRAPH_NODES) {
		diagnostics.push(
			graphError(
				"GRAPH_SUBGRAPH_NODE_LIMIT_EXCEEDED",
				"$.nodes",
				`Expanded Graph has ${result.draft.nodes.length} nodes, exceeding the maximum of ${MAX_EXPANDED_GRAPH_NODES} nodes. Reduce GraphCall nesting or repetition.`,
				{ details: { expanded_node_count: result.draft.nodes.length, max_nodes: MAX_EXPANDED_GRAPH_NODES } },
			),
		);
		return { ok: false, diagnostics };
	}

	return {
		ok: true,
		expanded: result.draft,
		subgraphCalls: result.subgraphCalls,
		diagnostics,
	};
}

async function expandLevel(input: {
	draft: DraftGraph;
	resolver: SubgraphResolutionCapability;
	ancestorGraphIds: readonly string[];
	ancestorPreviewIds: readonly string[];
	callPath: readonly string[];
	parentCallSiteId: string | undefined;
	inheritedPolicies: readonly RequestedAbilityPolicy[];
	depth: number;
	diagnostics: GraphDiagnostic[];
}): Promise<{ draft: DraftGraph; subgraphCalls: GraphSubgraphCallRecord[] } | undefined> {
	const { draft, resolver, diagnostics } = input;
	const variables: GraphVariableDecl[] = [...draft.contract.variables];
	const variableNames = new Set(variables.map((v) => v.name));
	const teammateRefs: GraphTeammateRef[] = [...draft.contract.teammate_refs];
	const teammateIds = new Set(teammateRefs.map((ref) => ref.teammateId));

	const outNodes: GraphNode[] = [];
	const outEdges: GraphEdge[] = [];
	const subgraphCalls: GraphSubgraphCallRecord[] = [];
	const usedNodeIds = new Set(draft.nodes.filter((n) => n.kind !== "GraphCall").map((n) => n.graph_node_id));

	// Map each GraphCall ID -> { enterId, exitId, originalId } for parent edge rewiring.
	const callReplacements = new Map<string, { enterId: string; exitId: string; callNode: GraphCallNode }>();

	for (const [nodeIndex, node] of draft.nodes.entries()) {
		if (node.kind !== "GraphCall") {
			outNodes.push(node);
			continue;
		}
		const callNode = node;
		const callPath = [...input.callPath, callNode.graph_node_id];
		const callSiteId = callPath.join("/");
		const nextDepth = input.depth + 1;

		if (nextDepth > MAX_GRAPH_CALL_DEPTH) {
			diagnostics.push(
				graphError(
					"GRAPH_SUBGRAPH_DEPTH_EXCEEDED",
					`$.nodes[${nodeIndex}]`,
					`GraphCall ${callNode.graph_node_id} exceeds maximum nesting depth ${MAX_GRAPH_CALL_DEPTH} (${callPath.join(" > ")}).`,
					{ ref: { graph_node_id: callNode.graph_node_id }, details: { depth: nextDepth, max_depth: MAX_GRAPH_CALL_DEPTH, call_path: callPath } },
				),
			);
			continue;
		}

		const previewId = callNode.config.graph_preview_id;
		const resolved = await resolver.resolveSubgraphPreview(previewId);
		if (!resolved.ok) {
			diagnostics.push(
				graphError(
					"GRAPH_SUBGRAPH_NOT_FOUND",
					`$.nodes[${nodeIndex}].config.graph_preview_id`,
					resolved.message ?? `GraphCall ${callNode.graph_node_id} references unknown subgraph preview ${previewId}.`,
					{ ref: { graph_node_id: callNode.graph_node_id }, details: { graph_preview_id: previewId } },
				),
			);
			continue;
		}
		const target = resolved.target;

		if (
			input.ancestorGraphIds.includes(target.graph_id) ||
			input.ancestorPreviewIds.includes(target.graph_preview_id)
		) {
			diagnostics.push(
				graphError(
					"GRAPH_SUBGRAPH_CYCLE",
					`$.nodes[${nodeIndex}].config.graph_preview_id`,
					`GraphCall ${callNode.graph_node_id} creates a recursive subgraph cycle involving Graph ${target.name} (${target.graph_id}) along ${callPath.join(" > ")}. Recursive subgraph calls are not allowed.`,
					{
						ref: { graph_node_id: callNode.graph_node_id },
						details: {
							target_graph_id: target.graph_id,
							target_preview_id: target.graph_preview_id,
							ancestor_graph_ids: input.ancestorGraphIds,
							call_path: callPath,
						},
					},
				),
			);
			continue;
		}

		// Target graph may itself contain already-expanded subgraph calls or (if raw draft) unexpanded ones.
		const targetStartNodes = target.graph.nodes.filter((item) => item.kind === "StartNode");
		const targetEndNodes = target.graph.nodes.filter((item) => item.kind === "EndNode");
		if (targetStartNodes.length !== 1 || targetEndNodes.length === 0) {
			diagnostics.push(
				graphError(
					"GRAPH_COMPILE_INVALID",
					`$.nodes[${nodeIndex}].config.graph_preview_id`,
					`Referenced subgraph ${target.name} (${target.graph_preview_id}) must have exactly one StartNode and at least one EndNode.`,
					{ ref: { graph_node_id: callNode.graph_node_id } },
				),
			);
			continue;
		}

		// Check if target already has nested subgraph_calls (or pre-expanded nodes) that would exceed depth or cycle!
		const targetMaxNestedDepth = maxNestedCallDepth(target.graph);
		if (nextDepth + targetMaxNestedDepth > MAX_GRAPH_CALL_DEPTH) {
			diagnostics.push(
				graphError(
					"GRAPH_SUBGRAPH_DEPTH_EXCEEDED",
					`$.nodes[${nodeIndex}]`,
					`GraphCall ${callNode.graph_node_id} referencing ${target.name} reaches total nesting depth ${nextDepth + targetMaxNestedDepth}, exceeding maximum ${MAX_GRAPH_CALL_DEPTH}.`,
					{ ref: { graph_node_id: callNode.graph_node_id }, details: { depth: nextDepth + targetMaxNestedDepth, max_depth: MAX_GRAPH_CALL_DEPTH } },
				),
			);
			continue;
		}
		const nestedCycle = target.graph.subgraph_calls?.find(
			(nested) =>
				input.ancestorGraphIds.includes(nested.target_graph_id) ||
				input.ancestorPreviewIds.includes(nested.target_preview_id),
		);
		if (nestedCycle) {
			diagnostics.push(
				graphError(
					"GRAPH_SUBGRAPH_CYCLE",
					`$.nodes[${nodeIndex}].config.graph_preview_id`,
					`GraphCall ${callNode.graph_node_id} creates an indirect subgraph cycle through ${target.name} -> ${nestedCycle.target_graph_name} (${nestedCycle.target_graph_id}).`,
					{ ref: { graph_node_id: callNode.graph_node_id }, details: { target_graph_id: nestedCycle.target_graph_id } },
				),
			);
			continue;
		}

		const enterId = allocateDeterministicNodeId(callSiteId, "enter", usedNodeIds);
		const exitId = allocateDeterministicNodeId(callSiteId, "exit", usedNodeIds);
		callReplacements.set(callNode.graph_node_id, { enterId, exitId, callNode });

		// Allocate isolated scoped storage variable names for ALL target variables
		// (both target's root variables and any already-scoped variables from nested subgraphs inside target).
		const childStorageMap = new Map<string, string>();
		const targetLocalVariableMap: Record<string, string> = {};
		const targetVariablesMeta: GraphNodeSubgraphTargetVariable[] = [];
		const targetRootVars = target.graph.contract.variables.filter(
			(v) => !v.name.startsWith(SCOPED_SUBGRAPH_VARIABLE_PREFIX),
		);
		// A visit of an outer call must not restart a descendant's run lifetime.
		const retainedStorage = new Set(
			target.graph.nodes.flatMap(({ subgraph_boundary: boundary }) =>
				boundary?.role === "enter" && boundary.variable_scope_mode === "run"
					? boundary.target_variables.map((variable) => variable.storage_name)
					: [],
			),
		);
		const nestedResetVariables: Array<{ storage_name: string; initial?: JsonValue }> = [];
		for (const variable of target.graph.contract.variables) {
			const storageName = allocateScopedVariableName(callSiteId, variable.name, variableNames);
			variableNames.add(storageName);
			childStorageMap.set(variable.name, storageName);
			variables.push({
				name: storageName,
				type: variable.type,
				...(variable.initial !== undefined ? { initial: variable.initial } : {}),
				...(variable.description !== undefined ? { description: variable.description } : {}),
			});
			if (variable.name.startsWith(SCOPED_SUBGRAPH_VARIABLE_PREFIX) && !retainedStorage.has(variable.name)) {
				nestedResetVariables.push({
					storage_name: storageName,
					...(variable.initial !== undefined ? { initial: variable.initial } : {}),
				});
			}
		}
		for (const variable of targetRootVars) {
			const storageName = childStorageMap.get(variable.name);
			if (!storageName) continue;
			targetLocalVariableMap[variable.name] = storageName;
			targetVariablesMeta.push({
				local_name: variable.name,
				storage_name: storageName,
				type: variable.type,
				...(variable.initial !== undefined ? { initial: variable.initial } : {}),
			});
		}

		// Merge target teammate_refs into parent contract.
		for (const ref of target.graph.contract.teammate_refs) {
			if (!teammateIds.has(ref.teammateId)) {
				teammateIds.add(ref.teammateId);
				teammateRefs.push({ teammateId: ref.teammateId });
			}
		}

		const nextInheritedPolicies: RequestedAbilityPolicy[] = [
			...input.inheritedPolicies,
			...(callNode.ability_request ? [callNode.ability_request] : []),
		];

		const variableScopeMode = callNode.config.variable_scope ?? "visit";
		const publishOutputs = callNode.config.publish_outputs ?? false;

		// Build SubgraphEnter boundary node.
		const enterBoundary: GraphNodeSubgraphBoundary = {
			role: "enter",
			call_site_id: callSiteId,
			call_path: callPath,
			...(input.parentCallSiteId ? { parent_call_site_id: input.parentCallSiteId } : {}),
			target_graph_id: target.graph_id,
			target_preview_id: target.graph_preview_id,
			target_snapshot_id: target.graph_snapshot_id,
			target_graph_name: target.name,
			variable_scope_mode: variableScopeMode,
			target_variables: targetVariablesMeta,
			...(nestedResetVariables.length > 0 ? { nested_reset_variables: nestedResetVariables } : {}),
			has_prepare: Boolean(callNode.config.prepare),
		};
		const enterNode: TypeScriptNode = {
			graph_node_id: enterId,
			kind: "TypeScriptNode",
			label: callNode.label ? `${callNode.label} (enter)` : `${target.name} (enter)`,
			...(callNode.loop_label ? { loop_label: callNode.loop_label } : {}),
			...(callNode.incoming_contract ? { incoming_contract: callNode.incoming_contract } : {}),
			...(callNode.input_guard ? { input_guard: callNode.input_guard } : {}),
			...(input.inheritedPolicies.length > 0 ? { inherited_ability_requests: [...input.inheritedPolicies] } : {}),
			subgraph_boundary: enterBoundary,
			config: {
				code: callNode.config.prepare ?? "return {};",
				...(callNode.config.reads_variables !== undefined
					? { reads_variables: [...callNode.config.reads_variables] }
					: {}),
				writes_variables: [],
			},
		};
		outNodes.push(enterNode);

		// Map and expand child's internal nodes (excluding StartNode & EndNode).
		const targetStartId = targetStartNodes[0]?.graph_node_id;
		if (!targetStartId) continue;
		const targetEndIds = new Set(targetEndNodes.map((n) => n.graph_node_id));
		// A decision may select several different ends. Mapping them directly to
		// one exit would produce duplicate edge IDs and discard branch conditions.
		const endsBySource = new Map<string, string[]>();
		for (const edge of target.graph.edges) {
			if (!targetEndIds.has(edge.to.graph_node_id)) continue;
			const ends = endsBySource.get(edge.from.graph_node_id) ?? [];
			ends.push(edge.to.graph_node_id);
			endsBySource.set(edge.from.graph_node_id, ends);
		}
		const relayEnds = new Set([...endsBySource.values()].filter((ends) => ends.length > 1).flat());
		const childNodeIdMap = new Map<string, string>();
		const memberNodeIds: string[] = [enterId];

		for (const childNode of target.graph.nodes) {
			const isRelay = relayEnds.has(childNode.graph_node_id);
			if (childNode.graph_node_id === targetStartId || (targetEndIds.has(childNode.graph_node_id) && !isRelay)) {
				continue;
			}
			const expandedId = allocateDeterministicNodeId(callSiteId, childNode.graph_node_id, usedNodeIds);
			childNodeIdMap.set(childNode.graph_node_id, expandedId);
			memberNodeIds.push(expandedId);

			// Remap child's variable_scope (or construct from target's root variables).
			const remappedVariableScope: Record<string, string> = {};
			if (childNode.variable_scope) {
				for (const [localName, oldStorage] of Object.entries(childNode.variable_scope)) {
					remappedVariableScope[localName] = childStorageMap.get(oldStorage) ?? oldStorage;
				}
			} else {
				for (const [localName, storageName] of Object.entries(targetLocalVariableMap)) {
					remappedVariableScope[localName] = storageName;
				}
			}

			// Preserve nested origin (prepending our callPath) or create fresh origin.
			const origin: GraphNodeSubgraphOrigin = childNode.subgraph_origin
				? {
						...childNode.subgraph_origin,
						call_site_id: `${callSiteId}/${childNode.subgraph_origin.call_site_id}`,
						call_path: [...callPath, ...childNode.subgraph_origin.call_path],
						parent_call_site_id: childNode.subgraph_origin.parent_call_site_id
							? `${callSiteId}/${childNode.subgraph_origin.parent_call_site_id}`
							: callSiteId,
					}
				: {
						call_site_id: callSiteId,
						call_path: callPath,
						...(input.parentCallSiteId ? { parent_call_site_id: input.parentCallSiteId } : {}),
						source_graph_id: target.graph_id,
						source_preview_id: target.graph_preview_id,
						source_snapshot_id: target.graph_snapshot_id,
						source_graph_name: target.name,
						source_node_id: childNode.graph_node_id,
						...(childNode.label ? { source_node_label: childNode.label } : {}),
					};

			// Remap nested subgraph_boundary if this child node was itself an enter/exit boundary!
			let remappedBoundary: GraphNodeSubgraphBoundary | undefined;
			if (childNode.subgraph_boundary) {
				const nestedCallSiteId = `${callSiteId}/${childNode.subgraph_boundary.call_site_id}`;
				const nestedParentCallSiteId = childNode.subgraph_boundary.parent_call_site_id
					? `${callSiteId}/${childNode.subgraph_boundary.parent_call_site_id}`
					: callSiteId;
				const nestedCallPath = [...callPath, ...childNode.subgraph_boundary.call_path];
				remappedBoundary =
					childNode.subgraph_boundary.role === "enter"
						? {
								...childNode.subgraph_boundary,
								call_site_id: nestedCallSiteId,
								call_path: nestedCallPath,
								parent_call_site_id: nestedParentCallSiteId,
								target_variables: childNode.subgraph_boundary.target_variables.map((tv) => ({
									...tv,
									storage_name: childStorageMap.get(tv.storage_name) ?? tv.storage_name,
								})),
								...(childNode.subgraph_boundary.nested_reset_variables?.length
									? {
											nested_reset_variables: childNode.subgraph_boundary.nested_reset_variables.filter((nv) => !retainedStorage.has(nv.storage_name)).map((nv) => ({
												...nv,
												storage_name: childStorageMap.get(nv.storage_name) ?? nv.storage_name,
											})),
										}
									: {}),
							}
						: {
								...childNode.subgraph_boundary,
								call_site_id: nestedCallSiteId,
								call_path: nestedCallPath,
								parent_call_site_id: nestedParentCallSiteId,
							};
			}

			const combinedInheritedPolicies = [
				...nextInheritedPolicies,
				...(childNode.inherited_ability_requests ?? []),
			];

			if (isRelay) {
				outNodes.push({
					kind: "TypeScriptNode",
					graph_node_id: expandedId,
					label: childNode.label ?? childNode.graph_node_id,
					subgraph_origin: { ...origin, end_relay: true },
					variable_scope: remappedVariableScope,
					config: { code: 'return ctx.handoffText ?? "";' },
				});
				outEdges.push({
					edge_id: edgeIdFor(expandedId, exitId),
					kind: "execution",
					from: { graph_node_id: expandedId },
					to: { graph_node_id: exitId },
					input_name: childNode.graph_node_id,
				});
				continue;
			}

			const cloned = {
				...childNode,
				graph_node_id: expandedId,
				subgraph_origin: origin,
				...(remappedBoundary ? { subgraph_boundary: remappedBoundary } : {}),
				variable_scope: remappedVariableScope,
				...(combinedInheritedPolicies.length > 0
					? { inherited_ability_requests: combinedInheritedPolicies }
					: {}),
				...(childNode.kind === "OutputNode" && !publishOutputs
					? { config: { ...childNode.config, subgraph_return: true } }
					: {}),
			} as GraphNode;
			outNodes.push(cloned);
		}

		// Build SubgraphExit boundary node.
		const exitBoundary: GraphNodeSubgraphBoundary = {
			role: "exit",
			call_site_id: callSiteId,
			call_path: callPath,
			...(input.parentCallSiteId ? { parent_call_site_id: input.parentCallSiteId } : {}),
			target_graph_id: target.graph_id,
			target_preview_id: target.graph_preview_id,
			target_snapshot_id: target.graph_snapshot_id,
			target_graph_name: target.name,
			has_receive: Boolean(callNode.config.receive),
		};
		const exitNode: TypeScriptNode = {
			graph_node_id: exitId,
			kind: "TypeScriptNode",
			label: callNode.label ? `${callNode.label} (exit)` : `${target.name} (exit)`,
			...(callNode.output_guard ? { output_guard: callNode.output_guard } : {}),
			...(input.inheritedPolicies.length > 0 ? { inherited_ability_requests: [...input.inheritedPolicies] } : {}),
			subgraph_boundary: exitBoundary,
			config: {
				code: callNode.config.receive ?? "return ctx.result;",
				...(callNode.config.reads_variables !== undefined
					? { reads_variables: [...callNode.config.reads_variables] }
					: {}),
				...(callNode.config.writes_variables !== undefined
					? { writes_variables: [...callNode.config.writes_variables] }
					: {}),
			},
		};
		memberNodeIds.push(exitId);
		outNodes.push(exitNode);

		// Rewire child's internal edges + StartNode -> SubgraphEnter + EndNode -> SubgraphExit.
		for (const childEdge of target.graph.edges) {
			const fromOriginal = childEdge.from.graph_node_id;
			const toOriginal = childEdge.to.graph_node_id;
			const fromId = fromOriginal === targetStartId ? enterId : childNodeIdMap.get(fromOriginal);
			const toId = childNodeIdMap.get(toOriginal) ?? (targetEndIds.has(toOriginal) ? exitId : undefined);
			if (!fromId || !toId) continue;
			// Preserve original source node ID as input_name on internal edges so child nodes
			// reading `ctx.inputs[sourceNodeId]` continue to work without rewriting user code!
			const preservedInputName =
				fromOriginal !== targetStartId
					? childEdge.input_name ?? fromOriginal
					: childEdge.input_name;
			outEdges.push({
				edge_id: edgeIdFor(fromId, toId),
				kind: "execution",
				from: { graph_node_id: fromId },
				to: { graph_node_id: toId },
				...(childEdge.label ? { label: childEdge.label } : {}),
				...(childEdge.condition ? { condition: childEdge.condition } : {}),
				...(preservedInputName ? { input_name: preservedInputName } : {}),
			});
		}

		// Record composition map entry for this call site (and remap any nested ones from target).
		subgraphCalls.push({
			call_site_id: callSiteId,
			call_path: callPath,
			...(input.parentCallSiteId ? { parent_call_site_id: input.parentCallSiteId } : {}),
			...(callNode.label ? { label: callNode.label } : {}),
			target_graph_id: target.graph_id,
			target_preview_id: target.graph_preview_id,
			target_snapshot_id: target.graph_snapshot_id,
			target_graph_name: target.name,
			target_graph_hash: target.graph_hash,
			enter_node_id: enterId,
			exit_node_id: exitId,
			member_node_ids: memberNodeIds,
			variable_scope_mode: variableScopeMode,
			publish_outputs: publishOutputs,
			variable_map: targetLocalVariableMap,
		});
		for (const nested of target.graph.subgraph_calls ?? []) {
			const remappedVarMap: Record<string, string> = {};
			for (const [k, v] of Object.entries(nested.variable_map)) {
				remappedVarMap[k] = childStorageMap.get(v) ?? v;
			}
			subgraphCalls.push({
				...nested,
				call_site_id: `${callSiteId}/${nested.call_site_id}`,
				call_path: [...callPath, ...nested.call_path],
				parent_call_site_id: nested.parent_call_site_id
					? `${callSiteId}/${nested.parent_call_site_id}`
					: callSiteId,
				enter_node_id: childNodeIdMap.get(nested.enter_node_id) ?? nested.enter_node_id,
				exit_node_id: childNodeIdMap.get(nested.exit_node_id) ?? nested.exit_node_id,
				member_node_ids: nested.member_node_ids.map((id) => childNodeIdMap.get(id) ?? id),
				variable_map: remappedVarMap,
			});
		}
	}

	// Rewire parent edges around GraphCall nodes.
	for (const edge of draft.edges) {
		const fromReplacement = callReplacements.get(edge.from.graph_node_id);
		const toReplacement = callReplacements.get(edge.to.graph_node_id);
		const fromId = fromReplacement ? fromReplacement.exitId : edge.from.graph_node_id;
		const toId = toReplacement ? toReplacement.enterId : edge.to.graph_node_id;
		// Preserve parent's original GraphCall ID as input_name on outgoing edges so
		// downstream nodes (and Parallel Join branches!) keep exact key compatibility.
		const inputName = fromReplacement
			? edge.input_name ?? fromReplacement.callNode.graph_node_id
			: edge.input_name;
		outEdges.push({
			edge_id: edgeIdFor(fromId, toId),
			kind: "execution",
			from: { graph_node_id: fromId },
			to: { graph_node_id: toId },
			...(edge.label ? { label: edge.label } : {}),
			...(edge.condition ? { condition: edge.condition } : {}),
			...(inputName ? { input_name: inputName } : {}),
		});
	}

	return {
		draft: {
			contract: {
				variables,
				teammate_refs: teammateRefs,
			},
			nodes: outNodes,
			edges: outEdges,
		},
		subgraphCalls,
	};
}

function maxNestedCallDepth(graph: GraphDefinition): number {
	let max = 0;
	for (const item of graph.subgraph_calls ?? []) {
		if (item.call_path.length > max) max = item.call_path.length;
	}
	for (const node of graph.nodes) {
		const len = node.subgraph_origin?.call_path.length ?? node.subgraph_boundary?.call_path.length ?? 0;
		if (len > max) max = len;
	}
	return max;
}

/**
 * Deterministic, bounded, collision-free node ID for expanded subgraph nodes.
 * Preserves stability across edits to the target subgraph whenever `sourceNodeId`
 * keeps its name, while staying strictly within `GraphLocalIdSchema` (<= 40 chars).
 */
export function allocateDeterministicNodeId(
	callSiteId: string,
	sourceNodeId: string,
	usedIds: Set<string>,
): string {
	const cleanCall = callSiteId.replace(/[^A-Za-z0-9_]/g, "_");
	const direct = `${cleanCall}__${sourceNodeId}`;
	if (direct.length <= 40 && isGraphLocalId(direct) && !usedIds.has(direct)) {
		usedIds.add(direct);
		return direct;
	}
	const hash = deterministicShortHash(`${callSiteId}\u0000${sourceNodeId}`);
	const prefixLen = Math.max(4, 40 - hash.length - 12);
	const cleanSource = sourceNodeId.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 10);
	const base = `sg_${cleanCall.slice(0, prefixLen)}_${cleanSource}_${hash}`.slice(0, 40);
	let candidate = base;
	let suffix = 2;
	while (!isGraphLocalId(candidate) || usedIds.has(candidate)) {
		const tail = `_${suffix}`;
		candidate = `${base.slice(0, 40 - tail.length)}${tail}`;
		suffix += 1;
	}
	usedIds.add(candidate);
	return candidate;
}

export function allocateScopedVariableName(
	callSiteId: string,
	localVarName: string,
	usedNames: ReadonlySet<string>,
): string {
	const cleanCall = callSiteId.replace(/[^A-Za-z0-9_]/g, "_");
	const direct = `${SCOPED_SUBGRAPH_VARIABLE_PREFIX}${cleanCall}__${localVarName}`;
	if (direct.length <= 120 && isGraphLocalId(direct) && !usedNames.has(direct)) {
		return direct;
	}
	const hash = deterministicShortHash(`${callSiteId}\u0000${localVarName}`);
	const base = `${SCOPED_SUBGRAPH_VARIABLE_PREFIX}${hash}__${localVarName}`.slice(0, 120);
	let candidate = base;
	let suffix = 2;
	while (!isGraphLocalId(candidate) || usedNames.has(candidate)) {
		const tail = `_${suffix}`;
		candidate = `${base.slice(0, 120 - tail.length)}${tail}`;
		suffix += 1;
	}
	return candidate;
}

function deterministicShortHash(text: string): string {
	let a = 2166136261;
	let b = 5381;
	for (let index = 0; index < text.length; index += 1) {
		a = Math.imul(a ^ text.charCodeAt(index), 16777619);
		b = Math.imul(b, 33) ^ text.charCodeAt(index);
	}
	return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}
