import { authorizedConversationCommandRequester, snapshotConversationCommandBody } from "./conversationCommandAuthority";
import { z } from "zod";
import { commandResultDTOSchema } from "../../core";
import {
	parseQueueManagementRequest,
	type QueueManagementRequest,
} from "../../core";
import { submitQueueManagementCommand } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	queueRouteError,
	validQueueIdentity,
	validQueueScope,
} from "./queuePages";
import {
	QUEUE_ACTION_COMMAND_TYPES,
	type QueueManagementRouteParams,
	type QueueManagementRouteResponse,
} from "./queueRouteContracts";
import { wakeSessionQueueRuntime } from "./queueRuntimeWake";
import { publishQueueTargetUpdated } from "../live/publish";

const identity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/);
const requesterSchema = z
	.object({
		actor_id: identity,
		conversation_id: identity.optional(),
		turn_id: identity.optional(),
	})
	.strict();
const envelopeSchema = z
	.object({ client_command_id: identity, payload: z.record(z.string(), z.unknown()) })
	.strict();

export async function postQueueManagementRoute(
	context: AppServerContext,
	params: QueueManagementRouteParams,
	body: unknown,
	input: { wake?: typeof wakeSessionQueueRuntime } = {},
): Promise<QueueManagementRouteResponse> {
	if (params.sessionId !== context.sessionId)
		return {
			http_status: 404,
			body: queueRouteError(
				params.sessionId,
				"not_found",
				"session_not_found",
				"Session is not hosted by this context.",
			),
		};
	let request: QueueManagementRequest;
	let requester: z.infer<typeof requesterSchema>;
	try {
		if (!Object.hasOwn(QUEUE_ACTION_COMMAND_TYPES, params.action))
			throw new Error();
		const envelope = envelopeSchema.parse(snapshotConversationCommandBody(body));
		requester = requesterSchema.parse(envelope.payload.requested_by);
		const { requested_by: ignoredRequestedBy, ...payload } = envelope.payload;
		if (
			["command_type", "client_command_id", "now"].some((key) =>
				Object.hasOwn(payload, key),
			)
		)
			throw new Error();
		request = parseQueueManagementRequest({
			...payload,
			command_type: QUEUE_ACTION_COMMAND_TYPES[params.action],
			client_command_id: envelope.client_command_id,
		});
		if (!validQueueScope(request.queue_scope)) throw new Error();
		for (const key of [
			"target_command_id",
			"before_command_id",
			"after_command_id",
		] as const) {
			if (
				key in request &&
				!validQueueIdentity(request[key as keyof typeof request])
			)
				throw new Error();
		}
		if (request.command_type === "queue.item.edit")
			for (const part of request.input_content.parts) {
				if (
					(part.type === "retained_image" || part.type === "retained_file") &&
					(!validQueueIdentity(part.source_item_id) ||
						!validQueueIdentity(part.artifact_id))
				)
					throw new Error();
			}
	} catch {
		return {
			http_status: 400,
			body: queueRouteError(
				context.sessionId,
				"invalid_request",
				"queue_request_invalid",
				"Queue management requires an exact action payload, requester, target and snapshot.",
			),
		};
	}
	const response = (result: unknown): QueueManagementRouteResponse => ({
		http_status: 200,
		body: commandResultDTOSchema.parse(result),
	});
	const failed = (code: string, message: string) =>
		response({
			status: "failed",
			command_id: request.client_command_id,
			command_type: request.command_type,
			error: { code, message },
			read_model_hint: { kind: "session_page", session_id: context.sessionId },
		});
	if (!authorizedConversationCommandRequester(context, requester, request.queue_scope))
		return failed(
			"queue_management_not_authorized",
			"Queue management requires the Session Captain owner or the exact owning AINode Conversation.",
		);
	const result = submitQueueManagementCommand(context.db, {
		...request,
		...(context.now ? { now: context.now() } : {}),
	});
	if (result.kind === "rejected") return failed(result.code, result.message);
	if (result.kind === "conflict")
		return response({
			status: "command_conflict",
			existing_command_id: result.existing_command_id,
			reason: "request_hash_mismatch",
		});
	if (result.command.status !== "applied")
		return failed(
			"queue_management_not_applied",
			"The management Command has no completed effect.",
		);
	if (result.kind === "accepted") publishQueueTargetUpdated(context, {
		queueScope: request.queue_scope,
		serverMessageId: `server_push_queue_${result.command.command_id}`,
	});
	// Also wake on an idempotent retry: the earlier caller may have left after commit.
	// Existing runtime dispatchers retain ownership and recheck the authoritative Hold.
	void Promise.resolve()
		.then(() =>
			(input.wake ?? wakeSessionQueueRuntime)(context, request.queue_scope),
		)
		.catch((error) => {
			console.error("[nimblings] Queue management dispatch failed:", error);
		});
	const commandRef = {
		kind: "command" as const,
		session_id: context.sessionId,
		command_id: result.command.command_id,
	};
	return response({
		...(result.kind === "idempotent"
			? { status: "already_applied", current_ref: commandRef }
			: {
					status: "completed",
					command_id: result.command.command_id,
					command_type: result.command.command_type,
					result_ref: commandRef,
				}),
		read_model_hint: { kind: "session_page", session_id: context.sessionId },
	});
}
