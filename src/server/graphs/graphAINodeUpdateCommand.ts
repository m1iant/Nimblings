import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import {
	graphPreviewReadModelHint,
	graphPreviewRuntimeRef,
} from "../readModel/sharedReadHelpers";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { GraphHasActiveFlowRunError, GraphRevisionCompilationError } from "./graphRevisionService";
import {
	isStableId,
	parseCommandRouteEnvelope,
	parseCommandRouteRequestedBy,
} from "../http/routeBodyPrimitives";

const MAX_PROMPT_LENGTH = 64 * 1024;
const COMMAND_TYPE = "graph_preview.update_ai_node";

/**
 * A person changes one AINode of the latest Graph revision on the Graph page: its task (initial_prompt), its Teammate
 * (teammate_id; null unbinds it), or both. The change is saved as a new compiled revision; the Graph a Run already
 * uses does not change.
 */
export async function postGraphAINodeUpdateRoute(
	context: AppServerContext,
	params: { sessionId: string },
	body: unknown,
) {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404 as const,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	const envelope = parseCommandRouteEnvelope(body, "AINode update");
	if (envelope.status !== "ok")
		return invalid(context, envelope.code, envelope.message);
	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"AINode update",
	);
	if (requestedBy.status !== "ok")
		return invalid(context, requestedBy.code, requestedBy.message);
	const { graph_id: graphId, base_snapshot_id: baseSnapshotId, graph_node_id: graphNodeId, initial_prompt: initialPrompt, teammate_id: teammateId } =
		envelope.payload;
	if (
		!isStableId(graphId) ||
		!isStableId(baseSnapshotId) ||
		!isStableId(graphNodeId)
	) {
		return invalid(
			context,
			"invalid_graph_coordinate",
			"A Graph, base version, and AINode are required.",
		);
	}
	if (
		initialPrompt !== undefined &&
		(typeof initialPrompt !== "string" ||
			!initialPrompt.trim() ||
			initialPrompt.length > MAX_PROMPT_LENGTH)
	) {
		return invalid(
			context,
			"invalid_initial_prompt",
			"Enter an AINode task of 1 to 65,536 characters.",
		);
	}
	if (teammateId !== undefined && teammateId !== null && !isStableId(teammateId)) {
		return invalid(context, "invalid_teammate_id", "Choose a Teammate or no Teammate.");
	}
	if (initialPrompt === undefined && teammateId === undefined) {
		return invalid(context, "invalid_ai_node_update", "Change the task, the Teammate, or both.");
	}
	const service = context.graphRevisionService;
	if (!service)
		return {
			http_status: 200 as const,
			body: failed(
				context,
				envelope.clientCommandId,
				"graph_revision_service_missing",
				"Graph revision service is unavailable.",
			),
		};
	try {
		const updated = await service.updateAINodeWebCommand({
			client_command_id: envelope.clientCommandId,
			graph_id: graphId,
			base_snapshot_id: baseSnapshotId,
			graph_node_id: graphNodeId,
			edit: {
				...(initialPrompt !== undefined ? { initial_prompt: initialPrompt as string } : {}),
				...(teammateId !== undefined ? { teammate_id: teammateId as string | null } : {}),
			},
			requested_by: { actor_id: requestedBy.requestedBy.actorId },
		});
		const completed: CommandResultDTO = commandResultDTOSchema.parse({
			status: "completed",
			command_id: envelope.clientCommandId,
			command_type: COMMAND_TYPE,
			result_ref: graphPreviewRuntimeRef(
				context,
				updated.preview.graph_id,
				updated.preview.graph_preview_id,
			),
			read_model_hint: graphPreviewReadModelHint(
				context,
				updated.preview.graph_preview_id,
			),
		});
		return { http_status: 200 as const, body: completed };
	} catch (error) {
		if (error instanceof GraphRevisionCompilationError) {
			// The compiler's diagnostics as they are (a parallel Teammate conflict names its nodes in details.nodes), so
			// the page can list each problem with the nodes it is about.
			const diagnostics = JSON.parse(JSON.stringify(error.diagnostics)) as Record<string, unknown>[];
			return {
				http_status: 200 as const,
				body: failed(context, envelope.clientCommandId, "graph_ai_node_update_rejected",
					diagnostics.length === 1 ? `The Graph would not compile: ${String(diagnostics[0]!.message)}` : `The Graph would not compile (${diagnostics.length} problems).`,
					{ diagnostics }),
			};
		}
		if (error instanceof GraphHasActiveFlowRunError)
			return { http_status: 200 as const, body: failed(context, envelope.clientCommandId, error.code, error.message) };
		// A stale base or a missing node (AINodeEditRejected) and any other refusal of the save read as the reason.
		const message = error instanceof Error ? error.message : String(error);
		return { http_status: 200 as const, body: failed(context, envelope.clientCommandId, "graph_ai_node_update_rejected", message) };
	}
}

function invalid(context: AppServerContext, code: string, message: string) {
	return {
		http_status: 400 as const,
		body: {
			status: "invalid_request",
			session_id: context.sessionId,
			code,
			message,
		},
	};
}

function failed(
	context: AppServerContext,
	commandId: string,
	code: string,
	message: string,
	details?: Record<string, unknown>,
): CommandResultDTO {
	return commandResultDTOSchema.parse({
		status: "failed",
		command_id: commandId,
		command_type: COMMAND_TYPE,
		error: { code, message, ...(details ? { details } : {}) },
		read_model_hint: { kind: "session_page", session_id: context.sessionId },
	});
}
