import type { ModelSelectionDTO } from "./modelSelectionContracts";
import type {
	TeammateDefaultAbilityRequest,
	TeammateDefinition,
	TeammateDefinitionDraft,
	TeammateUpdateInput,
} from "../../config";
import type { CommandResultDTO } from "../../core";
import type {
	CommandRouteResponse,
	ReadRouteResponse,
} from "../http/routeSharedContracts";

export type TeammateSummaryDTO = {
	model_selection?: ModelSelectionDTO;
	schema_version: 1;
	teammate_id: string;
	name: string;
	description: string;
	definition_hash: string;
	project_relative_path: string;
	model?: "inherit" | string;
	reasoning_effort?: TeammateDefinition["reasoningEffort"];
	max_turns?: number;
	tags?: string[];
	ui?: TeammateDefinition["ui"];
	default_ability_request?: TeammateDefaultAbilityRequest;
};

export type TeammateRuntimeActorDTO = {
	actor_id: string;
	actor_kind: "teammate";
	primary_conversation_id?: string;
	lifecycle: "active" | "closed" | "archived";
	active_turn_id?: string;
	active_node_run_id?: string;
	created_at: string;
	updated_at: string;
};

export type TeammateParticipationTurnDTO = {
	turn_id: string;
	conversation_id: string;
	status: string;
	node_run_id?: string;
	turn_ordinal: number;
	created_at: string;
	started_at?: string;
	terminal_at?: string;
};

export type TeammateParticipationDTO = {
	actor_count: number;
	conversation_count: number;
	open_conversation_count: number;
	turn_count: number;
	active_turn_count: number;
	last_turn?: TeammateParticipationTurnDTO;
};

export type TeammateDetailDTO = TeammateSummaryDTO & {
	prompt: string;
	runtime_actor?: TeammateRuntimeActorDTO;
	participation: TeammateParticipationDTO;
};

export type TeammateListDTO = {
	default_model_selection?: ModelSelectionDTO;
	status: "ok";
	session_id: string;
	teammates: TeammateSummaryDTO[];
};

export type TeammateReadDTO =
	| {
			status: "ok";
			session_id: string;
			teammate: TeammateDetailDTO;
	  }
	| {
			status: "not_found";
			session_id: string;
			teammate_id: string;
	  };

export type TeammateListRouteParams = {
	sessionId: string;
};

export type TeammateListRouteReadDTO =
	| TeammateListDTO
	| {
			status: "not_found";
			session_id: string;
	  };

export type TeammateListRouteResponse = ReadRouteResponse<
	TeammateListRouteReadDTO,
	200 | 404
>;

export type TeammateDetailRouteParams = {
	sessionId: string;
	teammateId: string;
};

export type TeammateDetailRouteReadDTO =
	| TeammateReadDTO
	| {
			status: "not_found";
			session_id: string;
			teammate_id: string;
	  };

export type TeammateDetailRouteResponse = ReadRouteResponse<
	TeammateDetailRouteReadDTO,
	200 | 404
>;

export type TeammateCreateRouteParams = {
	sessionId: string;
};

export type TeammateUpdateRouteParams = {
	sessionId: string;
	teammateId: string;
};

export type TeammateDeleteRouteParams = {
	sessionId: string;
	teammateId: string;
};

export type TeammateRefreshRouteParams = {
	sessionId: string;
};

export type TeammateMutationRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			teammate_id?: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
			teammate_id?: string;
	  };

export type TeammateMutationRouteResponse = CommandRouteResponse<
	TeammateMutationRouteReadDTO,
	200 | 400 | 404
>;

export type TeammateReadInput = {
	projectRoot?: string;
	teammateId: string;
};

export type TeammateListInput = {
	projectRoot?: string;
};

export type CreateTeammateCommandInput = {
	clientCommandId: string;
	requestedBy?: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
	projectRoot?: string;
	id?: string;
	name: string;
	description: string;
	prompt: string;
	model?: "inherit" | string;
	reasoningEffort?: TeammateDefinitionDraft["reasoningEffort"];
	maxTurns?: number;
	tags?: string[];
	ui?: TeammateDefinitionDraft["ui"];
	defaultAbilityRequest?: TeammateDefaultAbilityRequest;
};

export type UpdateTeammateCommandInput = {
	clientCommandId: string;
	requestedBy?: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
	projectRoot?: string;
	teammateId: string;
	patch: TeammateUpdateInput["patch"];
};

export type DeleteTeammateCommandInput = {
	clientCommandId: string;
	requestedBy?: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
	projectRoot?: string;
	teammateId: string;
};

export type RefreshTeammatesCommandInput = {
	clientCommandId: string;
	requestedBy?: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
	projectRoot?: string;
	mode: "read_only_diagnostics" | "mutating";
};
