import { idSchema } from "../../core";
import { conversationModelSelectionPatchSchema, type ConversationModelSelectionPatch } from "../../config";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { invalid, patchConversationModelSelectionRoute } from "../settings/modelSelectionCommands";
import { jsonResponse, jsonResponseFromRoute } from "./jsonResponse";
import { type RouteFacadeResponse } from "./types";
import { type MutationHandlers } from "./mutationHandlers";
import { APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";

export type ModelSelectionMutationFacade = (context: AppServerContext, params: { sessionId: string; conversationId: string }, body: ConversationModelSelectionPatch) => RouteFacadeResponse<unknown> | Promise<RouteFacadeResponse<unknown>>;



export const modelSelectionMutationHandlers = {
	conversation_model_selection: async (context, params, request) => {
		if (request.query.size) return invalid("Model selection does not accept query fields.");
		const { sessionId, conversationId } = params;
		if (sessionId !== context.sessionId || !idSchema.safeParse(conversationId).success) return jsonResponse(404, { status: "not_found", session_id: sessionId });
		let body: unknown;
		try { body = JSON.parse(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body ?? undefined)); }
		catch { return jsonResponse(400, { status: "invalid_request", code: "malformed_json", message: "Request body must be valid JSON." }); }
		const patch = conversationModelSelectionPatchSchema.safeParse(body);
		if (!patch.success) return invalid("An expected revision, model ID or null, and supported reasoning effort or null are required.");
		return jsonResponseFromRoute(await (request.facades?.modelSelection ?? patchConversationModelSelectionRoute)(context, { sessionId, conversationId }, patch.data));
	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG>, "conversation_model_selection">;
