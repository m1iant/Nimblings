import type { AppServerRequest } from "./runtime";
import type { ActionRequester } from "./batch1ActionRequest";

type CommandState = Readonly<{ session_id: string; client_command_id: string; requested_by: ActionRequester }>;

/** Resolved identities and values only. No reads, dispatch, clock or identity generation. */
export function buildTeammateOpenRequest(state: Pick<CommandState, "session_id" | "client_command_id"> & { teammate_id: string }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/teammates/${encodeURIComponent(state.teammate_id)}/conversation`, {});
}

export function buildFirstTeammateMessageRequest(state: CommandState & { conversation_id: string; text: string }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/conversations/${encodeURIComponent(state.conversation_id)}/agent-messages`, { message: state.text.trim() });
}

export function buildInputAnswerRequest(state: CommandState & { input_request_id: string; answer: unknown }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/input-requests/${encodeURIComponent(state.input_request_id)}/answer`, { answer: state.answer, requested_by: state.requested_by });
}

export function buildAINodeQueueRequest(state: CommandState & { node_run_id: string; text: string }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/ai-nodes/${encodeURIComponent(state.node_run_id)}/messages`, { input_content: { parts: [{ type: "text", text: state.text }] }, requested_by: state.requested_by });
}

export function buildPreviewConfirmRequest(state: CommandState & { graph_id: string; preview_id: string; preview_hash: string }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/graph-previews/confirm`, {
		graph_id: state.graph_id, preview_id: state.preview_id, confirmed: true,
		preview_hash: state.preview_hash, source: "webui_graph_preview_confirm", requested_by: state.requested_by,
	});
}

export function buildPairedRunRequest(state: CommandState & { graph_id: string; graph_version_id: string }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/graph-versions/${encodeURIComponent(state.graph_version_id)}/runs`, { graph_id: state.graph_id, requested_by: state.requested_by });
}

export function buildHandBackRequest(state: CommandState & { report_ids: readonly number[]; excluded_items: readonly unknown[]; note?: string }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/reopen-reports/hand-back`, {
		report_ids: state.report_ids, ...(state.excluded_items.length ? { excluded_items: state.excluded_items } : {}), requested_by: state.requested_by, ...(state.note ? { note: state.note } : {}),
	});
}

export function buildFlowCancelRequest(state: CommandState & { flow_run_id: string }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/flow-runs/${encodeURIComponent(state.flow_run_id)}/cancel`, { requested_by: state.requested_by });
}

export function buildRestartRequest(state: CommandState & { flow_run_id: string }): AppServerRequest {
	return post(state, `/sessions/${encodeURIComponent(state.session_id)}/flow-runs/${encodeURIComponent(state.flow_run_id)}/restart`, { requested_by: state.requested_by });
}

function post(state: Pick<CommandState, "client_command_id">, path: string, payload: Record<string, unknown>): AppServerRequest {
	return { method: "POST", path, body: { client_command_id: state.client_command_id, payload } };
}
