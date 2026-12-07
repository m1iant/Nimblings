import {
	type AppCommandEnvelope,
	type CommandResultDTO,
	type JsonValue,
} from "../../core";
import type {
	CommandRouteRequestedByDTO,
	CommandRouteResponse,
} from "../http/routeSharedContracts";

type GraphVersionRunCommandBase = {
	graphVersionId: string;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
};

export type RunGraphVersionCommandInput = GraphVersionRunCommandBase & {
	graphId: string;
};

export type FlowRunRouteParams = {
	sessionId: string;
};

export type FlowRunRoutePayload = {
	conversation_id: string;
	graph_id: string;
	requested_by: CommandRouteRequestedByDTO;
};

export type FlowRunRouteBody = AppCommandEnvelope<FlowRunRoutePayload>;

export type FlowRunRouteReadDTO =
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

export type FlowRunRouteResponse = CommandRouteResponse<
	FlowRunRouteReadDTO,
	200 | 400 | 404
>;

export type GraphVersionRunRouteParams = {
	sessionId: string;
	graphVersionId: string;
};

export type GraphVersionRunRouteRequestedByDTO = CommandRouteRequestedByDTO;

export type GraphVersionRunRoutePayload = {
	graph_id: string;
	requested_by: GraphVersionRunRouteRequestedByDTO;
};

export type GraphVersionRunRouteBody =
	AppCommandEnvelope<GraphVersionRunRoutePayload>;

export type GraphVersionRunRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			graph_version_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
			graph_version_id: string;
	  };

export type GraphVersionRunRouteResponse = CommandRouteResponse<
	GraphVersionRunRouteReadDTO,
	200 | 400 | 404
>;

export type FlowRunControlRouteParams = {
	sessionId: string;
	flowRunId: string;
};

export type FlowRunControlRoutePayload = {
	requested_by: CommandRouteRequestedByDTO;
	/** Restart only: declared-variable overrides for the fresh Run. */
	initial_variables?: Record<string, JsonValue>;
};

export type FlowRunControlRouteBody =
	AppCommandEnvelope<FlowRunControlRoutePayload>;

export type FlowRunControlRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			flow_run_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
			flow_run_id: string;
	  };

export type FlowRunControlRouteResponse = CommandRouteResponse<
	FlowRunControlRouteReadDTO,
	200 | 400 | 404
>;

export type FlowRunControlCommandInput = {
	flowRunId: string;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
};

export type FlowRunRestartCommandInput = FlowRunControlCommandInput & {
	initialVariables?: Record<string, JsonValue>;
};

export type ConversationPauseRouteParams = {
	sessionId: string;
	conversationId: string;
};

export type ConversationPauseRoutePayload = {
	requested_by: CommandRouteRequestedByDTO;
	/** The Turn the user saw running; a different current Turn rejects the request. */
	expected_turn_id?: string;
};

export type ConversationPauseCommandInput = {
	conversationId: string;
	expectedTurnId?: string;
	clientCommandId: string;
	requestedBy: FlowRunControlCommandInput["requestedBy"];
};

export type ConversationPauseRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			conversation_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
			conversation_id: string;
	  };

export type RecoveryCommandInput = FlowRunControlCommandInput & {
	recoveryId: string;
};

export type InputAnswerCommandInput = {
	inputRequestId: string;
	answer: JsonValue;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
};

export type InputRequestAnswerRouteParams = {
	sessionId: string;
	inputRequestId: string;
};

export type InputRequestAnswerRoutePayload = {
	answer: JsonValue;
	requested_by: CommandRouteRequestedByDTO;
};

export type InputRequestAnswerRouteBody =
	AppCommandEnvelope<InputRequestAnswerRoutePayload>;

export type InputRequestAnswerRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			input_request_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
			input_request_id: string;
	  };

export type InputRequestAnswerRouteResponse = CommandRouteResponse<
	InputRequestAnswerRouteReadDTO,
	200 | 400 | 404
>;

export type RecoveryRouteParams = {
	sessionId: string;
};

export type RecoveryRoutePayload = {
	flow_run_id: string;
	recovery_id: string;
	requested_by: CommandRouteRequestedByDTO;
	/** Restart only: declared-variable overrides for the fresh Run. */
	initial_variables?: Record<string, JsonValue>;
};

export type RecoveryRouteBody = AppCommandEnvelope<RecoveryRoutePayload>;

export type RecoveryRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			flow_run_id?: string;
			recovery_id?: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
	  };

export type RecoveryRouteResponse = CommandRouteResponse<
	RecoveryRouteReadDTO,
	200 | 400 | 404
>;
