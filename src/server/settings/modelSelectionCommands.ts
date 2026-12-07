import { randomUUID } from "node:crypto";
import { idSchema } from "../../core";
import { conversationModelSelectionPatchSchema, writeConversationModelOverride } from "../../config";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readConversationModelSelection } from "./modelSelection";
import type { ModelSelectionDTO } from "./modelSelectionContracts";
import { publishConversationTargetUpdated } from "../live/publish";
import { jsonResponse } from "../http/jsonResponse";
import type { ModelSelectionMutationFacade } from "../http/modelSelectionRoutes";
import type { AppHttpJsonResponse, RouteFacadeResponse } from "../http/types";

export async function getConversationModelSelectionRoute(context: AppServerContext, params: { sessionId: string; conversationId: string }): Promise<RouteFacadeResponse<unknown>> {
	if (params.sessionId !== context.sessionId || !idSchema.safeParse(params.conversationId).success)
		return { http_status: 404, body: { status: "not_found", session_id: params.sessionId } };
	const selection = await readConversationModelSelection(context, params.conversationId);
	return selection ? { http_status: 200, body: { status: "ok", model_selection: selection } }
		: { http_status: 404, body: { status: "not_found", code: "conversation_not_found" } };
}

export const patchConversationModelSelectionRoute: ModelSelectionMutationFacade = async (context, { sessionId, conversationId }, body) => {
	if (sessionId !== context.sessionId) return { http_status: 404, body: { status: "not_found" } };
	const selection = await readConversationModelSelection(context, conversationId);
	if (!selection) return { http_status: 404, body: { status: "not_found", code: "conversation_not_found" } };
	const response = saveConversationModelSelection({ dbPath: context.db.session.db_path, selection, body });
	if (response.statusCode === 200) publishConversationTargetUpdated(context, { conversationId, serverMessageId: `model_selection:${randomUUID()}` });
	return { http_status: response.statusCode, body: JSON.parse(response.body) };
};

/** Also used for a reserved draft Captain; persistence does not open/create its database. */
export function saveConversationModelSelection(input: { dbPath: string; selection: ModelSelectionDTO; body: unknown }): AppHttpJsonResponse {
	const parsed = conversationModelSelectionPatchSchema.safeParse(input.body);
	if (!parsed.success) return invalid("An expected revision, model ID or null, and supported reasoning effort or null are required.");
	const control = input.selection.control;
	if (!control?.editable) return jsonResponse(409, { status: "error", code: "model_selection_read_only", message: control?.unavailable_reason ?? input.selection.unavailable_reason ?? "This conversation is read-only." });
	if (input.selection.provider_id === "anthropic" && parsed.data.reasoning_effort !== null)
		return invalid("This provider does not support reasoning effort; use inheritance.");
	try {
		const result = writeConversationModelOverride(input.dbPath, control.conversation_id, parsed.data);
		const effortOverride = input.selection.provider_id === "anthropic" ? null : result.selection.reasoning_effort;
		const modelSelection: ModelSelectionDTO = {
			...input.selection,
			model_id: result.selection.model_id ?? control.inherited.model_id,
			reasoning_effort: effortOverride ?? control.inherited.reasoning_effort,
			effort_source: effortOverride === null ? control.inherited.effort_source : "conversation",
			control: { ...control, ...result.selection },
		};
		return result.status === "ok" ? jsonResponse(200, { status: "ok", model_selection: modelSelection })
			: jsonResponse(409, { status: "conflict", code: "model_selection_conflict", model_selection: modelSelection });
	} catch {
		return jsonResponse(500, { status: "error", code: "model_selection_save_failed", message: "Model selection could not be saved. Refresh its current value before retrying." });
	}
}
export function invalid(message: string): AppHttpJsonResponse { return jsonResponse(400, { status: "invalid_request", code: "model_selection_invalid", message }); }
