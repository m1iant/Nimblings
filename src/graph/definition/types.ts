import type {
	InputGuardConfig,
	OutputGuardConfig,
	RequestedAbilityPolicy,
	JsonValue,
} from "../../core";
import type { GraphDiagnostic, GraphValidationSummary } from "./diagnostics";


export type GraphIdentity = {
	graph_id: string;
	session_id: string;
	latest_preview_id?: string;
};

export type GraphExecutionProfile = {
	rerun: "safe" | "conditional" | "not_recommended" | "unknown";
	recovery: "resume" | "restart" | "manual" | "unknown";
	reason: string;
};

/**
 * The complete immutable value persisted by a GraphSnapshot.
 *
 * Snapshot JSON deliberately owns the product-visible Graph metadata together
 * with the executable payload. There is no payload-only storage shape and no
 * persisted compiler, Teammate, prompt, tool, skill, or configuration hash.
 */
export type GraphSnapshotDocument = {
	name: string;
	execution_profile: GraphExecutionProfile;
	graph: GraphDefinition;
	/** Exact accepted source needed to resume authoring; not a second revision. */
	authoring?: GraphSnapshotAuthoring;
};

/** Exact catalog bytes used to expand a library template; saved with the immutable authoring source. */
export type GraphTemplateSnapshot = { id: string; version: string; sha256: string; source: string };

export type GraphSnapshotAuthoring = {
	draft_graph: DraftGraph;
	requester: GraphRevisionRequester;
	created_by_actor_id: string;
	created_by_model_call_id?: string;
	parent_snapshot_id?: string;
	restored_from_snapshot_id?: string;
	/** The Graph source text Captain wrote; draft_graph is what it compiled to. */
	source?: { format: string; text: string; templates?: Record<string, GraphTemplateSnapshot> };
};

export type ContextFilterPolicyRef = {
	policy_id: string;
	policy_version: number;
};

export type ResolvedAINodeContextOrigin =
	| {
			kind: "fresh";
			filter_policy: ContextFilterPolicyRef;
			selected_context_ref: string;
			selected_context_sha256: string;
	  }
	| {
			kind: "fork_captain";
			parent_conversation_id: string;
			through_turn_id: string;
			through_event_seq: number;
			filter_policy: ContextFilterPolicyRef;
			selected_context_ref: string;
			selected_context_sha256: string;
	  };

export type GraphNodeKind =
	| "StartNode"
	| "EndNode"
	| "InputNode"
	| "OutputNode"
	| "DecisionNode"
	| "AINode"
	| "TypeScriptNode"
	| "ShellNode"
	| "ToolNode"
	| "GraphCall";

export type GraphVariableType = "string" | "number" | "boolean" | "json";

export type GraphVariableDecl = {
	name: string;
	type: GraphVariableType;
	initial?: JsonValue;
	description?: string;
};

export type GraphTeammateRef = {
	teammateId: string;
};

export type GraphContract = {
	variables: GraphVariableDecl[];
	teammate_refs: GraphTeammateRef[];
};

export type GraphIncomingContract =
	| { kind: "plain_text"; required?: boolean; max_chars?: number }
	| { kind: "enum"; values: string[]; case_insensitive?: boolean }
	| { kind: "json"; schema?: JsonValue }
	| { kind: "regex"; pattern: string }
	| { kind: "none" };

export type EdgeEndpoint = {
	graph_node_id: string;
};

export type EdgeCondition =
	| { kind: "decision_case"; value: string }
	| { kind: "boolean"; expected: true }
	| { kind: "default" };

/** An execution handoff. Sending/receiving rules belong to the inferred node plan. */
export type GraphEdge = {
	edge_id: string;
	kind: "execution";
	from: EdgeEndpoint;
	to: EdgeEndpoint;
	label?: string;
	condition?: EdgeCondition;
	/** Name in the receiver's inputs; defaults to the source node ID. */
	input_name?: string;
};

export type EmptyNodeConfig = Record<string, never>;

export type StartNodeConfig = EmptyNodeConfig;
export type EndNodeConfig = EmptyNodeConfig;

export type InputNodeConfig = {
	prompt?: string;
	answer_label?: string;
};

export type OutputNodeConfig = {
	title?: string;
	format?: "plain_text" | "markdown" | "json";
	/** True when expanded from a subgraph with publish_outputs=false: forwards value to SubgraphExit without root publication. */
	subgraph_return?: boolean;
};

export type DecisionNodeConfig = {
	code: string;
};

export type AINodeConfig = {
	initial_prompt: string;
	context_mode: "fresh" | "fork_captain";
	data_schema?: JsonValue;
	/**
	 * Which Conversation a node without a Teammate runs in. "run" (also when
	 * absent): one for the node in the Run, kept by a continued Run. "visit":
	 * a new one for each NodeRun, without the earlier visits' history.
	 */
	conversation_scope?: AINodeConversationScope;
};

export type AINodeConversationScope = "run" | "visit";

export type TypeScriptNodeConfig = {
	code?: string;
	entrypoint?: string;
	reads_variables?: string[];
	writes_variables?: string[];
};

export type ShellNodeConfig = {
	/** May contain `{{var.name}}` / `{{var.name.key}}` placeholders for declared `reads_variables`. */
	command?: string;
	shell?: string;
	cwd?: string;
	timeout_ms?: number;
	reads_variables?: string[];
	/** "fail" (default): a non-zero exit fails the step. "result": the step succeeds and `data.exit_code` carries it. */
	nonzero_exit?: "fail" | "result";
};

export type ToolNodeConfig = {
	tool_name: string;
	input_template?: string;
	input?: JsonValue;
};

export type GraphCallVariableScope = "visit" | "run";

export type GraphCallNodeConfig = {
	graph_preview_id: string;
	reads_variables?: string[];
	writes_variables?: string[];
	prepare?: string;
	receive?: string;
	variable_scope?: GraphCallVariableScope;
	publish_outputs?: boolean;
};

export type GraphNodeSubgraphOrigin = {
	call_site_id: string;
	call_path: string[];
	parent_call_site_id?: string;
	source_graph_id: string;
	source_preview_id: string;
	source_snapshot_id: string;
	source_graph_name: string;
	source_node_id: string;
	source_node_label?: string;
	/** Compiled EndNode that forwards the selected branch to the shared exit. */
	end_relay?: true;
};

export type GraphNodeSubgraphTargetVariable = {
	local_name: string;
	storage_name: string;
	type: GraphVariableType;
	initial?: JsonValue;
};

export type GraphNodeSubgraphBoundary =
	| {
			role: "enter";
			call_site_id: string;
			call_path: string[];
			parent_call_site_id?: string;
			target_graph_id: string;
			target_preview_id: string;
			target_snapshot_id: string;
			target_graph_name: string;
			variable_scope_mode: GraphCallVariableScope;
			target_variables: GraphNodeSubgraphTargetVariable[];
			nested_reset_variables?: Array<{ storage_name: string; initial?: JsonValue }>;
			has_prepare: boolean;
	  }
	| {
			role: "exit";
			call_site_id: string;
			call_path: string[];
			parent_call_site_id?: string;
			target_graph_id: string;
			target_preview_id: string;
			target_snapshot_id: string;
			target_graph_name: string;
			has_receive: boolean;
	  };

export type GraphSubgraphCallRecord = {
	call_site_id: string;
	call_path: string[];
	parent_call_site_id?: string;
	label?: string;
	target_graph_id: string;
	target_preview_id: string;
	target_snapshot_id: string;
	target_graph_name: string;
	target_graph_hash: string;
	enter_node_id: string;
	exit_node_id: string;
	member_node_ids: string[];
	variable_scope_mode: GraphCallVariableScope;
	publish_outputs: boolean;
	variable_map: Record<string, string>;
};

export type GraphNodeBase<TKind extends GraphNodeKind, TConfig> = {
	graph_node_id: string;
	kind: TKind;
	label?: string;
	description?: string;
	/** On the first node of a loop: a short name of what the loop does, shown on the canvas. */
	loop_label?: string;
	incoming_contract?: GraphIncomingContract;
	input_guard?: InputGuardConfig;
	output_guard?: OutputGuardConfig;
	ability_request?: RequestedAbilityPolicy;
	/** Monotonic narrowing policies inherited from enclosing GraphCall nodes. */
	inherited_ability_requests?: RequestedAbilityPolicy[];
	/** Source provenance when this node was expanded from a GraphCall. */
	subgraph_origin?: GraphNodeSubgraphOrigin;
	/** Set on compiler-generated SubgraphEnter / SubgraphExit boundary nodes. */
	subgraph_boundary?: GraphNodeSubgraphBoundary;
	/** Local variable name -> root FlowRun storage variable name for expanded subgraph nodes. */
	variable_scope?: Record<string, string>;
	config: TConfig;
};

export type StartGraphNode = GraphNodeBase<"StartNode", StartNodeConfig>;
export type EndGraphNode = GraphNodeBase<"EndNode", EndNodeConfig>;
export type InputGraphNode = GraphNodeBase<"InputNode", InputNodeConfig>;
export type OutputGraphNode = GraphNodeBase<"OutputNode", OutputNodeConfig>;
export type DecisionGraphNode = GraphNodeBase<
	"DecisionNode",
	DecisionNodeConfig
>;
export type AINode = GraphNodeBase<"AINode", AINodeConfig> & {
	teammate_ref?: GraphTeammateRef;
};
export type TypeScriptNode = GraphNodeBase<
	"TypeScriptNode",
	TypeScriptNodeConfig
>;
export type ShellNode = GraphNodeBase<"ShellNode", ShellNodeConfig>;
export type ToolNode = GraphNodeBase<"ToolNode", ToolNodeConfig>;
export type GraphCallNode = GraphNodeBase<"GraphCall", GraphCallNodeConfig>;

export type GraphNode =
	| StartGraphNode
	| EndGraphNode
	| InputGraphNode
	| OutputGraphNode
	| DecisionGraphNode
	| AINode
	| TypeScriptNode
	| ShellNode
	| ToolNode
	| GraphCallNode;

export type DraftGraph = {
	contract: GraphContract;
	nodes: GraphNode[];
	edges: GraphEdge[];
};

export type AuthoredGraphRevision = {
	name: string;
	execution_profile: GraphExecutionProfile;
	draft_graph: DraftGraph;
};

export type GraphRevisionRequester =
	| {
			kind: "captain_tool";
			captain_conversation_id: string;
			captain_turn_id: string;
			tool_invocation_id: string;
	  }
	| {
			kind: "web_command";
			requester_actor_id: string;
			command_id: string;
	  };

export type ResolvedGraphRevision = {
	graph_id: string;
	graph_preview_id: string;
	revision_ordinal: number;
	revision_hash: string;
	name: string;
	execution_profile: GraphExecutionProfile;
	draft_graph: DraftGraph;
	ai_node_context_origins: Record<string, ResolvedAINodeContextOrigin>;
	provenance:
		| {
				kind: "create";
				initiated_by: Extract<GraphRevisionRequester, { kind: "captain_tool" }>;
		  }
		| {
				kind: "update";
				parent_preview_id: string;
				parent_preview_hash: string;
				initiated_by: GraphRevisionRequester;
		  }
		| {
				kind: "restore";
				parent_preview_id: string;
				parent_preview_hash: string;
				restored_from_preview_id: string;
				restored_from_preview_hash: string;
				initiated_by: GraphRevisionRequester;
		  };
};

export type GraphDefinition = {
	contract: GraphContract;
	nodes: GraphNode[];
	edges: GraphEdge[];
	subgraph_calls?: GraphSubgraphCallRecord[];
};
