import type {
	JsonValue,
	RuntimeRef,
} from "../core";
import type {
	EdgeCondition,
	GraphVariableType,
	GraphNodeKind,
} from "../graph";
import type { FlowRunNodeExecutionState } from "./executionState";
import type { GraphRegionDTO } from "./regions";

export type GraphCanvasView =
	| "draft_graph_preview"
	| "graph_version"
	| "flow_run";

export type GraphNodeShape =
	| "rounded"
	| "rectangle"
	| "diamond"
	| "input"
	| "output";

export type GraphCanvasElementPageKind =
	| "captain_agent"
	| "graph_version"
	| "flow_run"
	| "actor"
	| "teammate"
	| "conversation"
	| "conversation_turn"
	| "graph_preview"
	| "mcp_runtime_catalog"
	| "skill_catalog"
	| "skill_catalog_entry"
	| "skill_catalog_resource"
	| "operation_detail"
	| "generic";

export type GraphCanvasPageRefDTO = {
	element_id: string;
	page_kind: GraphCanvasElementPageKind;
	target_ref: RuntimeRef;
};

export type GraphOpenActionDTO =
	| { kind: "open_page"; page_ref: GraphCanvasPageRefDTO }
	| { kind: "focus_only" };

export type GraphNodeRuntimeOverlayDTO = {
	node_run_id?: string;
	status?: string;
	execution_state: FlowRunNodeExecutionState;
	current?: boolean;
	waiting_kind?: "input" | "interaction" | "agent";
	/**
	 * The node waits for the user: a questionnaire or other input request, or an AINode that ended its
	 * reply in plain text and waits in its room. The canvas and Progress show it with the yellow glow.
	 */
	needs_user_input?: true;
	/**
	 * The NodeRun has entered running at least once. With `status` it gives what people see
	 * (`displayRunStatus`): a started node passing through `ready` between two steps stays running.
	 */
	started?: true;
	active_operation_refs?: RuntimeRef[];
	latest_error_ref?: RuntimeRef;
};

/**
 * A parallel branch's execution edge into its join, once the branch delivered in the fork's latest round:
 * its result (`succeeded`) or the failure that ended it (`failed`). A branch that has not delivered has no entry.
 */
export type GraphJoinArrivalDTO = {
	edge_id: string;
	join_node_id: string;
	outcome: "succeeded" | "failed";
};


export type GraphVisualBadgeDTO = {
	kind:
		| "guard"
		| "model"
		| "tool"
		| "shell"
		| "mailbox"
		| "error"
		| "repair"
		| "pending_input"
		| "warning"
		| "output"
		| "teammate";
	status?: string;
	label?: string;
	target_ref?: RuntimeRef;
	priority?: number;
};

export type GraphNodeMarkerDTO = {
	kind: "current" | "selected_path" | "has_output" | "join";
	label?: string;
};

export type GraphNodeConfigPreviewDTO = {
	label: string;
	text: string;
	language?: "typescript" | "shell" | "json" | "text";
	truncated?: boolean;
};

export type GraphNodeGuardDTO = {
	port: "in" | "out";
	checker_kinds: string[];
	max_repair_attempts?: number;
	code_preview?: string;
	code_truncated?: boolean;
};

export type GraphVisualNodeSubgraphOriginDTO = {
	call_site_id: string;
	call_path: string[];
	source_graph_id: string;
	source_graph_name: string;
	source_preview_id: string;
	source_snapshot_id: string;
	source_node_id: string;
};

export type GraphVisualSubgraphVariableBindingDTO = {
	local_name: string;
	storage_name: string;
	type?: GraphVariableType;
};

export type GraphVisualNodeSubgraphBoundaryDTO = {
	role: "enter" | "exit";
	call_site_id: string;
	call_path: string[];
	target_graph_id: string;
	target_graph_name: string;
	target_preview_id: string;
	target_snapshot_id: string;
	target_variables?: GraphVisualSubgraphVariableBindingDTO[];
};

export type GraphVisualNodeSubgraphCallSummaryDTO = {
	call_site_id: string;
	call_path: string[];
	target_graph_id: string;
	target_graph_name: string;
	target_preview_id: string;
	target_snapshot_id: string;
	target_variables?: GraphVisualSubgraphVariableBindingDTO[];
	inner_node_count: number;
	inner_node_ids: string[];
	enter_node_id?: string;
	exit_node_id?: string;
	active_node_label?: string;
	blocked_reason?: string;
	needs_user_input?: boolean;
	visit_count?: number;
};

export type GraphVisualNodeDTO = {
	graph_node_id: string;
	node_kind: GraphNodeKind;
	label: string;
	purpose?: string;
	config_preview?: GraphNodeConfigPreviewDTO;
	guards?: GraphNodeGuardDTO[];
	shape: GraphNodeShape;
	target_ref: RuntimeRef;
	page_ref?: GraphCanvasPageRefDTO;
	scope_refs: RuntimeRef[];
	runtime?: GraphNodeRuntimeOverlayDTO;
	badges?: GraphVisualBadgeDTO[];
	markers?: GraphNodeMarkerDTO[];
	subgraph_origin?: GraphVisualNodeSubgraphOriginDTO;
	subgraph_boundary?: GraphVisualNodeSubgraphBoundaryDTO;
	subgraph_call_summary?: GraphVisualNodeSubgraphCallSummaryDTO;
};

export type GraphVisualEdgeDTO = {
	edge_id: string;
	from_node_id: string;
	to_node_id: string;
	kind: "execution";
	label?: string;
	condition?: EdgeCondition;

	input_name?: string;
	style_role: "execution";
	/** A loop's return edge (it goes back to the loop's entry); drawn as a blue dashed line. */
	back_edge?: true;
	scope_refs?: RuntimeRef[];
};

export type GraphLayoutNodeDTO = {
	graph_node_id: string;
	x: number;
	y: number;
	width: number;
	height: number;
};

export type GraphLayoutPoint = { x: number; y: number };

export type GraphLayoutEdgeDTO = {
	edge_id: string;
	bend_points?: GraphLayoutPoint[];
	/** Cubic bezier points (3n+1) from the source outline to the arrow's base, around other nodes. */
	spline?: GraphLayoutPoint[];
	/** Where the arrow ends on the target outline. */
	arrow_tip?: GraphLayoutPoint;
	label_point?: GraphLayoutPoint;
};

	/** A region's box (see GraphCanvasDTO.regions), with room for its title at the top left. */
export type GraphLayoutRegionDTO = {
	region_id: string;
	x: number;
	y: number;
	width: number;
	height: number;
};

export type GraphLayoutDTO = {
	engine: "deterministic_layered" | "graphviz_dot";
	direction: "right" | "down";
	graph_hash: string;
	cache_key: string;
	nodes: GraphLayoutNodeDTO[];
	edges?: GraphLayoutEdgeDTO[];
	regions?: GraphLayoutRegionDTO[];
};

export type GraphFocusIndexDTO = {
	node_ids_by_ref: Record<string, string[]>;
	edge_ids_by_ref: Record<string, string[]>;
	node_open_actions_by_id?: Record<string, GraphOpenActionDTO>;
};

export type GraphVariableVisualDTO = {
	name: string;
	type: GraphVariableType;
	has_initial: boolean;
	initial?: JsonValue;
	description?: string;
	reader_graph_node_ids: string[];
	writer_graph_node_ids: string[];
};

export type GraphCanvasDTO = {
	preview_ref?: RuntimeRef;
	preview_hash?: string;
	graph_version_id?: string;
	flow_run_id?: string;
	view: GraphCanvasView;
	nodes: GraphVisualNodeDTO[];
	edges: GraphVisualEdgeDTO[];
	variables: GraphVariableVisualDTO[];
	/** Loops and parallel sections, drawn as boxes behind their nodes. */
	regions?: GraphRegionDTO[];
	/** Parallel branches that reached their join in this Run's latest round; flow_run view only. */
	join_arrivals?: GraphJoinArrivalDTO[];
	layout: GraphLayoutDTO;
	focus_index?: GraphFocusIndexDTO;
};

export type GraphCanvasFocusState =
	| "normal"
	| "selected"
	| "related"
	| "dimmed";

export type GraphCanvasSelectionInput = {
	target_ref?: RuntimeRef;
	graph_node_id?: string;
	edge_id?: string;
	variable_name?: string;
	related_graph_node_ids?: string[];
};
