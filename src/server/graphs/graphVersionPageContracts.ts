import type { GraphExecutionProfile, GraphDefinition } from "../../graph";
import type { GraphCanvasDTO } from "../../graphCanvas";
import type { PageActionDTO, ReadRouteResponse } from "../http/routeSharedContracts";

export type GraphVersionPageDTO = {
	status: "ok";
	session_id: string;
	/** Exactly the immutable GraphSnapshot id. */
	graph_version_id: string;
	graph_id: string;
	revision_ordinal: number;
	name: string;
	execution_profile: GraphExecutionProfile;
	created_at: string;
	graph_payload: GraphDefinition;
	/** Verified Captain rollout boundary used by this revision's fork_captain AINodes. */
	fork_captain_origin?: {
		captain_conversation_id: string;
		captain_turn_id: string;
		through_event_seq: number;
	};
	graph: GraphCanvasDTO;
	actions: PageActionDTO[];
};

export type GraphVersionPageRouteParams = {
	sessionId: string;
	graphVersionId: string;
};

export type GraphVersionPageRouteReadDTO =
	| GraphVersionPageDTO
	| {
			status: "not_found";
			session_id: string;
			graph_version_id: string;
	  };

export type GraphVersionPageRouteResponse = ReadRouteResponse<
	GraphVersionPageRouteReadDTO,
	200 | 404
>;
