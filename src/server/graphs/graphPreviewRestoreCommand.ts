import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import {
	graphPreviewReadModelHint,
	graphPreviewRuntimeRef,
} from "../readModel/sharedReadHelpers";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { parseGraphPreviewRestoreRouteBody } from "../http/routeBodyParsers";
import type {
	GraphPreviewRouteParams,
	GraphPreviewRouteResponse,
	RestoreGraphPreviewCommandInput,
} from "./graphPreviewRouteContracts";

export async function restoreGraphPreviewCommand(
	context: AppServerContext,
	input: RestoreGraphPreviewCommandInput,
): Promise<CommandResultDTO> {
	const service = context.graphRevisionService;
	if (!service) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: `cmd_graph_preview_restore_unavailable_${input.clientCommandId}`,
			command_type: "graph_preview.restore",
			error: {
				code: "graph_revision_service_missing",
				message: "Graph revision service is not configured for this AppServer.",
			},
			read_model_hint: { kind: "session_page", session_id: context.sessionId },
		});
	}
	const restored = await service.restoreWebCommand({
		client_command_id: input.clientCommandId,
		graph_id: input.graphId,
		base_preview_id: input.basePreviewId,
		base_preview_hash: input.basePreviewHash,
		source_preview_id: input.sourcePreviewId,
		source_preview_hash: input.sourcePreviewHash,
		requested_by: {
			actor_id: input.requestedBy.actorId,
			conversation_id: input.requestedBy.conversationId,
			turn_id: input.requestedBy.turnId,
		},
	});
	switch (restored.status) {
		case "failed":
			return commandResultDTOSchema.parse({
				status: "failed",
				command_id: restored.commandId,
				command_type: "graph_preview.restore",
				error: { code: restored.code, message: restored.message },
				read_model_hint: {
					kind: "session_page",
					session_id: context.sessionId,
				},
			});
		case "completed":
			return commandResultDTOSchema.parse({
				status: "completed",
				command_id: restored.commandId,
				command_type: "graph_preview.restore",
				result_ref: graphPreviewRuntimeRef(
					context,
					restored.preview.graph_id,
					restored.preview.graph_preview_id,
				),
				read_model_hint: graphPreviewReadModelHint(
					context,
					restored.preview.graph_preview_id,
				),
			});
	}
}

export async function postGraphPreviewRestoreRoute(
	context: AppServerContext,
	params: GraphPreviewRouteParams,
	body: unknown,
): Promise<GraphPreviewRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	const parsed = parseGraphPreviewRestoreRouteBody(context, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}
	return {
		http_status: 200,
		body: await restoreGraphPreviewCommand(context, parsed),
	};
}
