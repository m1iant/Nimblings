import type { RuntimeRef } from "../../core";
import type { TeammateReadDTO } from "../settings/teammateRouteContracts";
import type { ConversationPageDTO } from "../conversations/conversationContracts";
import type { ConversationRoomDTO } from "../flowRuns/flowRunPresentationContracts";
import type { ConversationTurnPageDTO } from "../conversations/conversationTurnContracts";
import type { CommandDetailDTO } from "../runtime/commandRouteContracts";
import type { ModelSelectionDTO } from "../settings/modelSelectionContracts";
import type {
	OutputNodeEmissionDTO,
} from "../flowRuns/flowRunPageContracts";
import type { McpRuntimeCatalogReadDTO } from "../runtime/mcpRuntime";
import type { MessageDetailDTO } from "../conversations/messageRouteContracts";
import type {
	FlowRunPageDTO,
} from "../flowRuns/flowRunPageContracts";
import type {
	GraphVersionPageDTO,
} from "../graphs/graphVersionPageContracts";
import type {
	OperationDetailDTO,
} from "../operations/operationRouteContracts";
import type {
	PageActionDTO,
	ReadRouteResponse,
} from "../http/routeSharedContracts";
import type {
	SkillCatalogEntryPageDTO,
	SkillCatalogPageDTO,
	SkillCatalogResourcePageDTO,
} from "../runtime/skillCatalogContracts";

export type ElementStatus = string;

export type ElementBadgeDTO = {
	label: string;
	tone?: "neutral" | "info" | "success" | "warning" | "danger";
};

export type ElementPageKind =
	| "captain_agent"
	| "graph"
	| "graph_version"
	| "flow_run"
	| "actor"
	| "teammate"
	| "conversation"
	| "conversation_turn"
	| "message"
	| "command"
	| "input_request"
	| "output_node_emission"
	| "graph_preview"
	| "mcp_runtime_catalog"
	| "skill_catalog"
	| "skill_catalog_entry"
	| "skill_catalog_resource"
	| "operation_detail"
	| "generic";

export type ElementPageRefDTO = {
	element_id: string;
	page_kind: ElementPageKind;
	target_ref: RuntimeRef;
};

export type ElementTreeNodeKind =
	| "captain_agent"
	| "graph"
	| "flow_run"
	| "graph_node"
	| "actor"
	| "teammate"
	| "nimbling"
	| "conversation"
	| "conversation_turn"
	| "message"
	| "command"
	| "input_request"
	| "output_node_emission"
	| "graph_preview"
	| "mcp_runtime_catalog"
	| "skill_catalog"
	| "skill_catalog_entry"
	| "skill_catalog_resource"
	| "operation"
	| "output"
	| "input"
	| "generic";

export type ElementTreeNodeDTO = {
	model_selection?: ModelSelectionDTO;
	element_id: string;
	parent_element_id?: string;
	kind: ElementTreeNodeKind;
	label: string;
	status?: ElementStatus;
	badge?: ElementBadgeDTO;
	target_ref: RuntimeRef;
	page_ref?: ElementPageRefDTO;
	children?: ElementTreeNodeDTO[];
	related_refs?: RuntimeRef[];
	/** A Teammate (or nimbling) inside a node's room: which node, and whether it works or waits for the user. */
	room?: ConversationRoomDTO;
};

export type ElementTreeDTO = {
	/** Navigation must keep busy conversations visible even between Turns. */
	active_conversation_ids?: string[];
	status: "ok";
	session_id: string;
	root_element_id: string;
	nodes: ElementTreeNodeDTO[];
	updated_at: string;
};

export type CaptainPageDTO = {
	model_selection?: ModelSelectionDTO;
	kind: "captain_agent";
	session_id: string;
	conversation_id?: string;
	summary: string;
};

export type ConversationReferencePageDTO = {
	kind: "conversation_reference";
	session_id: string;
	conversation_id: string;
	conversation_status: "open" | "closed";
};

export type TeammateElementPageDTO = Extract<
	TeammateReadDTO,
	{ status: "ok" }
>;

export type ActorElementSummaryDTO = {
	model_selection?: ModelSelectionDTO;
	actor_id: string;
	actor_kind: string;
	parent_actor_id?: string;
	primary_conversation_id?: string;
	teammate_id?: string;
	depth: number;
	child_count: number;
	lifecycle: string;
	active_turn_id?: string;
	active_node_run_id?: string;
	created_at: string;
	updated_at: string;
	archived_at?: string;
	profile: AgentProfileDTO;
};

export type AgentProfileDTO = {
	display_name?: string;
	name_unavailable_reason?: string;
	identity: "ordinary" | "teammate" | "nimbling" | (string & {});
	teammate_status: "current" | "missing" | "unavailable" | "not_applicable";
	instruction_summary?: string;
	instruction_unavailable_reason?: string;
	capability_summary: string[];
	capability_unavailable_reason?: string;
	provenance?: {
		parent_actor_id: string;
	};
};

export type ActorElementPageDTO = {
	kind: "actor";
	session_id: string;
	actor: ActorElementSummaryDTO;
	related_refs: RuntimeRef[];
};

export type ElementBreadcrumbDTO = {
	element_id: string;
	label: string;
	target_ref: RuntimeRef;
	page_ref?: ElementPageRefDTO;
};

export type ElementPageBodyDTO =
	| CaptainPageDTO
	| ActorElementPageDTO
	| TeammateElementPageDTO
	| ConversationPageDTO
	| ConversationReferencePageDTO
	| ConversationTurnPageDTO
	| MessageDetailDTO
	| CommandDetailDTO
	| OutputNodeEmissionDTO
	| GraphVersionPageDTO
	| FlowRunPageDTO
	| McpRuntimeCatalogReadDTO
	| SkillCatalogPageDTO
	| SkillCatalogEntryPageDTO
	| SkillCatalogResourcePageDTO
	| OperationDetailDTO;

export type ElementPageDTO = {
	status: "ok";
	session_id: string;
	element_id: string;
	page_kind: ElementPageKind;
	title: string;
	subtitle?: string;
	page_status?: ElementStatus;
	target_ref: RuntimeRef;
	breadcrumbs: ElementBreadcrumbDTO[];
	body: ElementPageBodyDTO;
	related_refs: RuntimeRef[];
	actions: PageActionDTO[];
	updated_at: string;
};

export type ElementTreeRouteParams = {
	sessionId: string;
	options?: Readonly<{ navigationOnly?: boolean }>;
};

export type ElementTreeRouteReadDTO =
	| ElementTreeDTO
	| {
			status: "not_found";
			session_id: string;
	  };

export type ElementTreeRouteResponse = ReadRouteResponse<
	ElementTreeRouteReadDTO,
	200 | 404
>;

export type ElementPageRouteParams = {
	sessionId: string;
	elementId: string;
};

export type ElementPageRouteReadDTO =
	| ElementPageDTO
	| {
			status: "not_found";
			session_id: string;
			element_id: string;
	  };

export type ElementPageRouteResponse = ReadRouteResponse<
	ElementPageRouteReadDTO,
	200 | 404
>;
