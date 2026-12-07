import type {
	AppCommandEnvelope,
	CommandResultDTO,
	ErrorSummary,
} from "../../core";
import type {
	DraftGraph,
	GraphExecutionProfile,
	GraphRevisionRequester,
	ResolvedAINodeContextOrigin,
} from "../../graph";
import type { GraphCanvasDTO } from "../../graphCanvas";
import type { GraphPreviewRequestedBy } from "../bootstrap/contextTypes";
import type {
	CommandRouteRequestedByDTO,
	CommandRouteResponse,
	PageActionDTO,
	ReadRouteResponse,
} from "../http/routeSharedContracts";

export type ConfirmGraphPreviewCommandInput = {
	clientCommandId: string;
	graphId: string;
	previewId: string;
	confirmed: true;
	previewHash: string;
	source: "webui_graph_preview_confirm" | "captain_control_command";
	requestedBy: GraphPreviewRequestedBy;
};

export type RestoreGraphPreviewCommandInput = {
	clientCommandId: string;
	graphId: string;
	basePreviewId: string;
	basePreviewHash: string;
	sourcePreviewId: string;
	sourcePreviewHash: string;
	requestedBy: GraphPreviewRequestedBy;
};

export type GraphPreviewDTO = {
	status: "ok" | "invalid";
	session_id: string;
	graph_id: string;
	graph_preview_id: string;
	preview_hash: string;
	revision_ordinal: number;
	graph_hash: string;
	name: string;
	execution_profile: GraphExecutionProfile;
	parent_preview_id?: string;
	parent_preview_hash?: string;
	restored_from_preview_id?: string;
	restored_from_preview_hash?: string;
	restored_from_revision_ordinal?: number;
	is_latest_revision: boolean;
	latest_preview_id: string;
	latest_preview_hash: string;
	ai_node_context_origins: Record<string, ResolvedAINodeContextOrigin>;
	provenance: Record<string, unknown>;
	requester: GraphRevisionRequester;
	draft_graph?: DraftGraph;
	/** Nodes one template entry of this revision's source writes (with other nodes); editing one alone expands them. */
	template_node_ids?: string[];
	graph?: GraphCanvasDTO;
	diagnostics: ErrorSummary[];
	validation_summary: {
		eligible_for_confirmation: boolean;
	};
	actions: PageActionDTO[];
	created_at: string;
	created_by_actor_id?: string;
	created_by_conversation_id?: string;
	created_by_turn_id?: string;
	created_by_model_call_id?: string;
	confirmed_graph_version_id?: string;
};

export type GraphPreviewReadDTO =
	| GraphPreviewDTO
	| {
			status: "not_found";
			session_id: string;
			graph_preview_id: string;
	  };

export type GraphPreviewReadRouteParams = {
	sessionId: string;
	graphPreviewId: string;
};

export type GraphPreviewReadRouteResponse = ReadRouteResponse<
	GraphPreviewReadDTO,
	200 | 404
>;

export type GraphPreviewRouteParams = {
	sessionId: string;
};

export type GraphPreviewRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
	  };

export type GraphPreviewRouteResponse = CommandRouteResponse<
	GraphPreviewRouteReadDTO,
	200 | 400 | 404
>;

export type GraphPreviewConfirmRoutePayload = {
	requested_by: CommandRouteRequestedByDTO;
	graph_id: string;
	preview_id: string;
	confirmed: true;
	preview_hash: string;
	source: "webui_graph_preview_confirm" | "captain_control_command";
};

export type GraphPreviewConfirmRouteBody =
	AppCommandEnvelope<GraphPreviewConfirmRoutePayload>;

export type GraphPreviewRestoreRoutePayload = {
	requested_by: CommandRouteRequestedByDTO;
	graph_id: string;
	base_preview_id: string;
	base_preview_hash: string;
	source_preview_id: string;
	source_preview_hash: string;
};

export type GraphPreviewRestoreRouteBody =
	AppCommandEnvelope<GraphPreviewRestoreRoutePayload>;
