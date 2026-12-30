import {
	type RuntimeRef,
	uniqueRuntimeRefs,
} from "../core";
import {
	type EdgeCondition,
	type GraphEdge,
	graphFlowShape,
	isScopedSubgraphStorageVariable,
	type GraphDefinition,
} from "../graph";
import type {
	GraphJoinArrivalDTO,
	GraphLayoutDTO,
	GraphVariableVisualDTO,
	GraphVisualEdgeDTO,
	GraphCanvasDTO,
	GraphCanvasPageRefDTO,
	GraphCanvasView,
	GraphVisualNodeDTO,
} from "./canvasDto";
import {
	flowRunScopeRefs,
	buildFocusIndex,
	graphNodeTeammateRef,
	graphNodeTargetRef,
	graphScopeRef,
	inputRequestRef,
	nodeRunRef,
	nodeRunRuntimeScopeRefs,
	operationRef,
	outputEmissionRef,
} from "./canvasRefs";
import { layeredFallbackLayout } from "./layeredFallbackLayout";
import {
	nodeShape,
	nodeConfigPreview,
	nodeGuards,
	nodeLabel,
	nodePurpose,
} from "./nodeContent";
import {
	groupActiveOperationsByGraphNodeId,
	groupActiveOperationsByNodeRunId,
	groupOutputsByGraphNodeId,
	groupPendingInputsByGraphNodeId,
	nodeRunOverlay,
	nodeBadges,
	nodeMarkers,
} from "./nodeRunOverlay";
import { projectFlowRunNodeExecutionStates } from "./executionState";
import {
	getOrComputeGraphLayout,
	type GraphLayoutCache,
	type GraphLayoutEngine,
} from "./layoutEngine";
import { type GraphRegionDTO, graphRegions } from "./regions";

export type GraphCanvasNodeRunInput = {
	node_run_id: string;
	graph_node_id: string;
	status: string;
	attempt?: number;
	ready_event_seq?: number;
	selected_edge_id?: string;
	actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	has_error?: boolean;
	/** Name of the Teammate currently working in this node; becomes a `teammate` badge, which the canvas does not draw (the card shows the Teammate's icon). */
	occupant_name?: string;
	/** Waits for the user (see GraphNodeRuntimeOverlayDTO.needs_user_input); projected by the AppServer. */
	needs_user_input?: boolean;
	/** started_at is set (see GraphNodeRuntimeOverlayDTO.started). */
	started?: boolean;
};

export type GraphCanvasOperationInput = {
	operation_id: string;
	operation_kind: string;
	operation_status: string;
	node_run_id?: string;
	graph_node_id?: string;
};

export type GraphCanvasInputRequestInput = {
	input_request_id: string;
	graph_node_id: string;
	status: string;
};

export type GraphCanvasOutputEmissionInput = {
	output_emission_id: string;
	graph_node_id: string;
};

export type GraphCanvasRuntimeInput = {
	flow_run_id: string;
	flow_status?: string;
	node_runs?: readonly GraphCanvasNodeRunInput[];
	active_operations?: readonly GraphCanvasOperationInput[];
	input_requests?: readonly GraphCanvasInputRequestInput[];
	output_node_emissions?: readonly GraphCanvasOutputEmissionInput[];
	join_arrivals?: readonly GraphJoinArrivalDTO[];
};

export type GraphCanvasPageRefsInput = {
	graph_nodes?: Readonly<Record<string, GraphCanvasPageRefDTO | undefined>>;
};

export type BuildGraphCanvasDTOInput = {
	session_id: string;
	graph: GraphDefinition;
	graph_hash: string;
	view: GraphCanvasView;
	graph_version_id?: string;
	flow_run_id?: string;
	preview_ref?: RuntimeRef;
	preview_hash?: string;
	runtime?: GraphCanvasRuntimeInput;
	page_refs?: GraphCanvasPageRefsInput;
	direction?: "right" | "down";
	include_focus_index?: boolean;
};

export type BuildGraphCanvasDTOWithLayoutInput =
	BuildGraphCanvasDTOInput & {
		layout_engine: GraphLayoutEngine;
		layout_cache?: GraphLayoutCache;
	};

export type CanvasBuildContext = BuildGraphCanvasDTOInput & {
	graph_ref: RuntimeRef;
};

export function buildGraphCanvasDTO(
	input: BuildGraphCanvasDTOInput,
): GraphCanvasDTO {
	const content = buildCanvasContent(input);
	return assembleCanvas(content, fallbackLayoutFor(content));
}

/** Everything on the canvas except the layout; both build entry points share it. */
type CanvasContent = {
	input: BuildGraphCanvasDTOInput;
	context: CanvasBuildContext;
	direction: "right" | "down";
	nodes: GraphVisualNodeDTO[];
	edges: GraphVisualEdgeDTO[];
	backEdgeIds: ReadonlySet<string>;
	variables: GraphVariableVisualDTO[];
	regions: GraphRegionDTO[];
};

function buildCanvasContent(input: BuildGraphCanvasDTOInput): CanvasContent {
	const graphRef = graphScopeRef(input);
	const context: CanvasBuildContext = {
		...input,
		graph_ref: graphRef,
	};
	const direction = input.direction ?? "down";
	const runtime = input.runtime;
	// graphFlowShape serializes every node and edge to find its cache entry, so one call per build.
	const flowShape = graphFlowShape(input.graph);
	const executionProjection = runtime
		? projectFlowRunNodeExecutionStates({
				graph: input.graph,
				flow_status: runtime.flow_status ?? "running",
				node_runs: runtime.node_runs ?? [],
			})
		: undefined;
	const nodeRunsByGraphNodeId =
		executionProjection?.latest_node_run_by_graph_node_id ?? new Map();
	const activeOperationsByNodeRunId = groupActiveOperationsByNodeRunId(
		runtime?.active_operations ?? [],
	);
	const activeOperationsByGraphNodeId = groupActiveOperationsByGraphNodeId(
		runtime?.active_operations ?? [],
	);
	const pendingInputsByGraphNodeId = groupPendingInputsByGraphNodeId(
		runtime?.input_requests ?? [],
	);
	const outputsByGraphNodeId = groupOutputsByGraphNodeId(
		runtime?.output_node_emissions ?? [],
	);
	const incomingCounts = incomingCountsByGraphNodeId(
		input.graph,
		flowShape,
	);

	const nodes = input.graph.nodes.map((node) => {
		const configPreview = nodeConfigPreview(node);
		const nodeRun = nodeRunsByGraphNodeId.get(node.graph_node_id);
		const activeOperations = [
			...(nodeRun
				? (activeOperationsByNodeRunId.get(nodeRun.node_run_id) ?? [])
				: []),
			...(activeOperationsByGraphNodeId.get(node.graph_node_id) ?? []),
		];
		const pendingInputs =
			pendingInputsByGraphNodeId.get(node.graph_node_id) ?? [];
		const outputs = outputsByGraphNodeId.get(node.graph_node_id) ?? [];
		const targetRef = graphNodeTargetRef(context, node.graph_node_id);
		const pageRef = input.page_refs?.graph_nodes?.[node.graph_node_id];
		const runtimeOverlay = runtime
			? nodeRunOverlay(
					context,
					nodeRun,
					activeOperations,
					executionProjection?.by_graph_node_id.get(node.graph_node_id) ??
						"not_run",
				)
			: undefined;
		const teammateScopeRef = graphNodeTeammateRef(context, node);
		return {
			graph_node_id: node.graph_node_id,
			node_kind: node.kind,
			label: nodeLabel(node),
			purpose: nodePurpose(node, configPreview),
			config_preview: configPreview,
			guards: nodeGuards(node),
			shape: nodeShape(node.kind),
			target_ref: targetRef,
			page_ref: pageRef,
			scope_refs: uniqueRuntimeRefs([
				targetRef,
				...(pageRef ? [pageRef.target_ref] : []),
				...flowRunScopeRefs(context),
				...(teammateScopeRef ? [teammateScopeRef] : []),
				...(nodeRun ? [nodeRunRef(context, nodeRun.node_run_id)] : []),
				...(nodeRun ? nodeRunRuntimeScopeRefs(context, nodeRun) : []),
				...activeOperations.map((operation) =>
					operationRef(input.session_id, operation.operation_id),
				),
				...pendingInputs.map((request) =>
					inputRequestRef(input.session_id, request.input_request_id),
				),
				...outputs.map((output) =>
					outputEmissionRef(input.session_id, output.output_emission_id),
				),
			]),
			runtime: runtimeOverlay,
			badges: nodeBadges(
				context,
				nodeRun,
				activeOperations,
				pendingInputs,
				outputs,
			),
			markers: nodeMarkers(
				nodeRun,
				outputs,
				incomingCounts.get(node.graph_node_id) ?? 0,
			),
			...(node.subgraph_origin ? { subgraph_origin: node.subgraph_origin } : {}),
			...(node.subgraph_boundary
				? {
						subgraph_boundary: {
							role: node.subgraph_boundary.role,
							call_site_id: node.subgraph_boundary.call_site_id,
							call_path: [...node.subgraph_boundary.call_path],
							target_graph_id: node.subgraph_boundary.target_graph_id,
							target_graph_name: node.subgraph_boundary.target_graph_name,
							target_preview_id: node.subgraph_boundary.target_preview_id,
							target_snapshot_id: node.subgraph_boundary.target_snapshot_id,
							...(node.subgraph_boundary.role === "enter" && node.subgraph_boundary.target_variables !== undefined
								? {
										target_variables: node.subgraph_boundary.target_variables.map((binding) => ({
											local_name: binding.local_name,
											storage_name: binding.storage_name,
											type: binding.type,
										})),
									}
								: {}),
						},
					}
				: {}),
		};
	});

	const backEdgeIds = flowShape.loopBackEdgeIds;
	const edges = input.graph.edges.map((edge) => canvasEdge(context, edge, backEdgeIds.has(edge.edge_id)));
	const variables = canvasVariables(input.graph);
	const regions = graphRegions(input.graph);
	return { input, context, direction, nodes, edges, backEdgeIds, variables, regions };
}

function fallbackLayoutFor(content: CanvasContent): GraphLayoutDTO {
	return layeredFallbackLayout(content.context, content.nodes, content.edges, content.direction);
}

/** The canvas DTO with its fields in the order the wire has always had them. */
function assembleCanvas(content: CanvasContent, layout: GraphLayoutDTO): GraphCanvasDTO {
	const { input, nodes, edges, variables, regions } = content;
	const runtime = input.runtime;
	return {
		preview_ref: input.preview_ref,
		preview_hash: input.preview_hash,
		graph_version_id: input.graph_version_id,
		flow_run_id: input.flow_run_id ?? runtime?.flow_run_id,
		view: input.view,
		nodes,
		edges,
		variables,
		regions,
		...(runtime?.join_arrivals?.length ? { join_arrivals: [...runtime.join_arrivals] } : {}),
		layout,
		focus_index: input.include_focus_index
			? buildFocusIndex(nodes, edges)
			: undefined,
	};
}

export async function buildGraphCanvasDTOWithLayout(
	input: BuildGraphCanvasDTOWithLayoutInput,
): Promise<GraphCanvasDTO> {
	const content = buildCanvasContent(input);
	try {
		const layout = await getOrComputeGraphLayout({
			graph_hash: input.graph_hash,
			layout: {
				nodes: content.nodes,
				edges: content.edges,
				regions: content.regions,
				back_edge_ids: content.backEdgeIds,
			},
			engine: input.layout_engine,
			cache: input.layout_cache,
		});
		return assembleCanvas(content, layout);
	} catch (error) {
		// The Graph stays readable with the built-in layered layout when the engine fails.
		// The try also covers the cache's get and put: their errors fall back the same way.
		console.warn(`[nimblings] Graph layout by ${input.layout_engine.engine} failed; using the built-in layout: ${error instanceof Error ? error.message : String(error)}`);
		return assembleCanvas(content, fallbackLayoutFor(content));
	}
}

function incomingCountsByGraphNodeId(
	graph: GraphDefinition,
	shape: ReturnType<typeof graphFlowShape>,
): Map<string, number> {
	const counts = new Map<string, number>();
	for (const edge of graph.edges) {
		const graphNodeId = edge.to.graph_node_id;
		if (shape.joinKinds.get(graphNodeId) !== "and" || shape.loopBackEdgeIds.has(edge.edge_id)) continue;
		counts.set(graphNodeId, (counts.get(graphNodeId) ?? 0) + 1);
	}
	return counts;
}

function canvasVariables(
	graph: GraphDefinition,
): GraphVariableVisualDTO[] {
	return graph.contract.variables
		.filter((variable) => !isScopedSubgraphStorageVariable(variable.name))
		.map((variable) => {
		const readers: string[] = [];
		const writers: string[] = [];
		for (const node of graph.nodes) {
			if (node.kind !== "TypeScriptNode") continue;
			if (node.config.reads_variables?.includes(variable.name)) {
				readers.push(node.graph_node_id);
			}
			if (node.config.writes_variables?.includes(variable.name)) {
				writers.push(node.graph_node_id);
			}
		}
		return {
			name: variable.name,
			type: variable.type,
			has_initial: variable.initial !== undefined,
			initial: variable.initial,
			description: variable.description,
			reader_graph_node_ids: readers,
			writer_graph_node_ids: writers,
		};
	});
}

/** A Decision branch the author did not label still shows which case it is (a true branch pairs with else). */
export function conditionLabel(condition: EdgeCondition | undefined): string | undefined {
	if (condition?.kind === "decision_case") return condition.value;
	if (condition?.kind === "boolean") return "true";
	if (condition?.kind === "default") return "else";
	return undefined;
}

function canvasEdge(
	input: CanvasBuildContext,
	edge: GraphEdge,
	backEdge: boolean,
): GraphVisualEdgeDTO {
	return {
		edge_id: edge.edge_id,
		...(backEdge ? { back_edge: true as const } : {}),
		from_node_id: edge.from.graph_node_id,
		to_node_id: edge.to.graph_node_id,
		kind: edge.kind,
		label: edge.label ?? conditionLabel(edge.condition),
		condition: edge.condition,
		input_name: edge.input_name ?? edge.from.graph_node_id,
		style_role: "execution",
		scope_refs: flowRunScopeRefs(input),
	};
}
