import type { AppServerRequest } from "./runtime";

export type ActionRequester = Readonly<{
	actor_id: string;
	conversation_id?: string;
	turn_id?: string;
}>;

/**
 * Gate rule: compare against the owner resolved for this exact command, including
 * which conversation/Turn fields the page supplies. Never ignore requested_by or
 * accept extra/missing identity fields. The expected owner must not come from
 * the intercepted request itself. Builders preserve this resolved value verbatim.
 * Teammate's plain composer has no requester on the wire: its encoded Session
 * and conversation route identify the resolved owner, and its whole body still
 * must match (adding requested_by is not an exemption).
 */
export function actionRequesterMatches(actual: unknown, resolvedOwner: ActionRequester): boolean {
	if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
	const keys = Object.keys(resolvedOwner) as (keyof ActionRequester)[];
	return Object.keys(actual).length === keys.length && keys.every(key =>
		Object.hasOwn(actual, key) && (actual as Record<string, unknown>)[key] === resolvedOwner[key]);
}

type CommandState = Readonly<{
	session_id: string;
	client_command_id: string;
	requested_by: ActionRequester;
}>;

/** Only resolved values enter these builders; no lookup, identity creation or dispatch. */
export function buildCaptainPromptRequest(state: CommandState & {
	conversation_id: string; text: string;
}): AppServerRequest {
	return { method: "POST", path: `${sessionPath(state)}/captain-turns`, body: {
		client_command_id: state.client_command_id,
		payload: { input_content: { parts: [{ type: "text", text: state.text }] }, conversation_id: state.conversation_id, requested_by: state.requested_by },
	} };
}

/** Unified Teammate composer sends structured input_content + command_result + requested_by. */
export function buildTeammateQueueRequest(state: CommandState & {
	conversation_id: string; text: unknown;
}): AppServerRequest {
	return { method: "POST", path: `${sessionPath(state)}/conversations/${encodeURIComponent(state.conversation_id)}/agent-messages`, body: {
		client_command_id: state.client_command_id,
		payload: {
			input_content: { parts: [{ type: "text", text: state.text }] },
			command_result: true,
			requested_by: state.requested_by,
		},
	} };
}

export function buildInterruptRequest(state: CommandState & {
	conversation_id: string; turn_id: string;
}): AppServerRequest {
	return { method: "POST", path: `${sessionPath(state)}/conversations/${encodeURIComponent(state.conversation_id)}/pause`, body: {
		client_command_id: state.client_command_id,
		payload: { expected_turn_id: state.turn_id, requested_by: state.requested_by },
	} };
}

export function buildFlowRunRequest(state: CommandState & {
	graph_id: string; graph_version_id: string;
}): AppServerRequest {
	return { method: "POST", path: `${sessionPath(state)}/graph-versions/${encodeURIComponent(state.graph_version_id)}/runs`, body: {
		client_command_id: state.client_command_id, payload: { graph_id: state.graph_id, requested_by: state.requested_by },
	} };
}

export function buildFlowControlRequest(state: CommandState & {
	flow_run_id: string; control: "pause" | "resume";
}): AppServerRequest {
	return { method: "POST", path: `${sessionPath(state)}/flow-runs/${encodeURIComponent(state.flow_run_id)}/${state.control}`, body: {
		client_command_id: state.client_command_id, payload: { requested_by: state.requested_by },
	} };
}

export function buildProcessStopRequest(state: CommandState & {
	tool_invocation_id: string;
}): AppServerRequest {
	return { method: "POST", path: `${sessionPath(state)}/operations/${encodeURIComponent(state.tool_invocation_id)}/shell-process/stop`, body: {
		client_command_id: state.client_command_id, payload: { requested_by: state.requested_by },
	} };
}

export function buildContinueFromRequest(state: CommandState & {
	conversation_id: string; graph_id: string; flow_run_id: string; node_run_id: string;
}): AppServerRequest {
	return { method: "POST", path: `${sessionPath(state)}/graph/runs`,
		presentation_ref: { flow_run_id: state.flow_run_id, node_run_id: state.node_run_id }, body: {
			client_command_id: state.client_command_id,
			payload: { graph_id: state.graph_id, conversation_id: state.conversation_id,
				requested_by: state.requested_by, continue_from_node_run_id: state.node_run_id },
		} };
}

function sessionPath(state: CommandState): string {
	return `/sessions/${encodeURIComponent(state.session_id)}`;
}
