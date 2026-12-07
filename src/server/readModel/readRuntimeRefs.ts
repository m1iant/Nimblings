/**
 * Runtime refs and read-model hints the read pages put in `target_ref`,
 * `related_refs` and `read_model_hints`. Key order is part of the response.
 */

export function sessionRuntimeRef(sessionId: string) {
	return {
		kind: "session" as const,
		session_id: sessionId,
	};
}

export function conversationRuntimeRef(sessionId: string, conversationId: string) {
	return {
		kind: "conversation" as const,
		session_id: sessionId,
		conversation_id: conversationId,
	};
}

export function conversationTurnRuntimeRef(
	sessionId: string,
	conversationId: string,
	turnId: string,
) {
	return {
		kind: "conversation_turn" as const,
		session_id: sessionId,
		conversation_id: conversationId,
		turn_id: turnId,
	};
}

export function graphVersionRuntimeRef(sessionId: string, graphVersionId: string) {
	return {
		kind: "graph_version" as const,
		session_id: sessionId,
		graph_version_id: graphVersionId,
	};
}

export function flowRunRuntimeRef(sessionId: string, flowRunId: string) {
	return {
		kind: "flow_run" as const,
		session_id: sessionId,
		flow_run_id: flowRunId,
	};
}

export function nodeRunRuntimeRef(
	sessionId: string,
	flowRunId: string,
	nodeRunId: string,
) {
	return {
		kind: "node_run" as const,
		session_id: sessionId,
		flow_run_id: flowRunId,
		node_run_id: nodeRunId,
	};
}

export function inputRequestRuntimeRef(sessionId: string, inputRequestId: string) {
	return {
		kind: "input_request" as const,
		session_id: sessionId,
		input_request_id: inputRequestId,
	};
}

export function outputNodeEmissionRuntimeRef(
	sessionId: string,
	outputEmissionId: string,
) {
	return {
		kind: "output_node_emission" as const,
		session_id: sessionId,
		output_emission_id: outputEmissionId,
	};
}

export function conversationPageHint(sessionId: string, conversationId: string) {
	return {
		kind: "conversation_page" as const,
		session_id: sessionId,
		conversation_id: conversationId,
	};
}

export function conversationTurnHint(
	sessionId: string,
	conversationId: string,
	turnId: string,
) {
	return {
		kind: "conversation_turn" as const,
		session_id: sessionId,
		conversation_id: conversationId,
		turn_id: turnId,
	};
}
