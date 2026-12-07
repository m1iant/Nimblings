import type { JsonValue } from "../core";

export type IntrospectionIncludeContent = "none" | "preview" | "refs";

export type IntrospectionQueryFilter = {
	actor_id?: string;
	owner_actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_snapshot_id?: string;
	graph_node_id?: string;
	operation_id?: string;
	operation_kind?: string;
	operation_status?: string;
	outcome?: string;
	tool_id?: string;
	invocation_surface?: string;
	tool_invocation_id?: string;
	model_call_id?: string;
	provider_id?: string;
	model_id?: string;
	typescript_execution_id?: string;
	status?: string;
	source_kind?: string;
	parent_actor_id?: string;
	child_actor_id?: string;
	agent_spawn_id?: string;
	actor_kind?: string;
	lifecycle?: string;
	after_event_seq?: number;
	before_event_seq?: number;
};

export type IntrospectionListScanBoundary = {
	kind: "event_seq";
	direction: "ascending" | "descending";
	event_seq: number;
};

export type IntrospectionListPage = {
	items: readonly JsonValue[];
	inspected_count: number;
	search_exhausted: boolean;
	next_scan_boundary?: IntrospectionListScanBoundary;
};

export type IntrospectionListResult =
	| readonly JsonValue[]
	| IntrospectionListPage;

export type IntrospectionListRequest = {
	filter?: IntrospectionQueryFilter;
	limit: number;
	include_content: IntrospectionIncludeContent;
	include_debug_refs: boolean;
	scan_boundary?: IntrospectionListScanBoundary;
};

export type IntrospectionReadFacade = {
	listOperations?: (
		request: IntrospectionListRequest,
	) => Promise<IntrospectionListResult> | IntrospectionListResult;
	listTypeScriptExecutions?: (
		request: IntrospectionListRequest,
	) => Promise<IntrospectionListResult> | IntrospectionListResult;
	listToolInvocations?: (
		request: IntrospectionListRequest,
	) => Promise<IntrospectionListResult> | IntrospectionListResult;
	listModelCalls?: (
		request: IntrospectionListRequest,
	) => Promise<IntrospectionListResult> | IntrospectionListResult;
	listAgentSpawns?: (
		request: IntrospectionListRequest,
	) => Promise<readonly JsonValue[]> | readonly JsonValue[];
};
