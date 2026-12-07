import { z } from "zod";
import { commandResultDTOSchema } from "../../core";
import { parseTransportConversationInput } from "../../core";
import {
	parseTurnSteerActionRequest,
	parseTurnSteerRequest,
	parseQueueGuideRequest,
	type QueueGuideRequest,
	type TurnSteerActionRequest,
	type TurnSteerRequest,
} from "../../core";
import type { SubmitCommandResult } from "../../storage";
import {
	submitTurnSteerActionCommand,
	submitTurnSteerCommand,
	submitQueueGuideCommand,
} from "../../storage";
import { readTurnSteerSync } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	authorizedConversationCommandRequester,
	snapshotConversationCommandBody,
} from "./conversationCommandAuthority";
import { wakeSessionQueueRuntime } from "./queueRuntimeWake";
import { validQueueScope } from "./queuePages";
import { steerIdentity, steerRouteError } from "./steerPages";
import { reservedClientCommandIdRefusal } from "../http/routeBodyParsers";
import type {
	TurnSteerActionRouteParams,
	TurnSteerRouteParams,
	TurnSteerRouteResponse,
} from "./steerRouteContracts";

const requesterSchema = z
	.object({
		actor_id: steerIdentity,
		conversation_id: steerIdentity.optional(),
		turn_id: steerIdentity.optional(),
	})
	.strict();
const envelopeSchema = z
	.object({ client_command_id: steerIdentity, payload: z.record(z.string(), z.unknown()) })
	.strict();
const admissionSchema = z
	.object({
		expected_turn_id: steerIdentity,
		input_content: z.unknown().optional(),
		message_text: z.string().optional(),
		requested_by: requesterSchema,
	})
	.strict();
const actionSchema = z.object({ requested_by: requesterSchema }).strict();

export function postQueueGuideRoute(
	context: AppServerContext,
	params: { sessionId: string },
	body: unknown,
): TurnSteerRouteResponse {
	if (params.sessionId !== context.sessionId)
		return missingSession(params.sessionId);
	let request: QueueGuideRequest;
	let requester: z.infer<typeof requesterSchema>;
	try {
		const envelope = envelopeSchema.parse(
			snapshotConversationCommandBody(body),
		);
		requester = requesterSchema.parse(envelope.payload.requested_by);
		const { requested_by: ignoredRequestedBy, ...payload } = envelope.payload;
		if (["client_command_id", "now"].some((key) => Object.hasOwn(payload, key)))
			throw new Error();
		request = parseQueueGuideRequest({
			...payload,
			client_command_id: envelope.client_command_id,
		});
		if (!validQueueScope(request.queue_scope)) throw new Error();
		for (const value of [
			request.target_command_id,
			request.expected_input_item_id,
			request.expected_turn_id,
		])
			steerIdentity.parse(value);
	} catch {
		return {
			http_status: 400,
			body: steerRouteError(
				context.sessionId,
				"invalid_request",
				"queue_guide_request_invalid",
				"Guide requires one exact queued input, queue snapshot, active Turn and requester.",
			),
		};
	}
	const reservedQueueGuide = reservedIdResponse(context, request.client_command_id);
	if (reservedQueueGuide) return reservedQueueGuide;
	if (
		!authorizedConversationCommandRequester(
			context,
			requester,
			request.queue_scope,
		)
	)
		return failed(
			context,
			request.client_command_id,
			"turn.steer",
			"steer_not_authorized",
			"Guide requires the Session Captain owner or the exact owning AINode Conversation.",
		);
	const result = submitQueueGuideCommand(
		context.db,
		{ ...request, ...(context.now ? { now: context.now() } : {}) },
		{
			modelBackedRuntime:
				context.supportsTurnSteer?.({
					conversationId: request.queue_scope.slice("conversation:".length),
					turnId: request.expected_turn_id,
				}) === true,
		},
	);
	return commandResponse(
		context,
		result,
		request.client_command_id,
		"turn.steer",
	);
}

export function postTurnSteerRoute(
	context: AppServerContext,
	params: TurnSteerRouteParams,
	body: unknown,
): TurnSteerRouteResponse {
	if (params.sessionId !== context.sessionId)
		return missingSession(params.sessionId);
	let request: TurnSteerRequest;
	let requester: z.infer<typeof requesterSchema>;
	try {
		steerIdentity.parse(params.conversationId);
		const envelope = envelopeSchema.parse(
			snapshotConversationCommandBody(body),
		);
		const payload = admissionSchema.parse(envelope.payload);
		if (
			Object.hasOwn(payload, "input_content") ===
			Object.hasOwn(payload, "message_text")
		)
			throw new Error();
		requester = payload.requested_by;
		request = parseTurnSteerRequest({
			client_command_id: envelope.client_command_id,
			conversation_id: params.conversationId,
			expected_turn_id: payload.expected_turn_id,
			input_content: parseTransportConversationInput(
				payload.input_content ?? {
					parts: [{ type: "text", text: payload.message_text }],
				},
			),
		});
	} catch {
		return invalidRequest(context);
	}
	const reservedSteer = reservedIdResponse(context, request.client_command_id);
	if (reservedSteer) return reservedSteer;
	if (
		!authorizedConversationCommandRequester(
			context,
			requester,
			`conversation:${params.conversationId}`,
		)
	)
		return failed(
			context,
			request.client_command_id,
			"turn.steer",
			"steer_not_authorized",
			"Steer requires the Session Captain owner or the exact owning AINode Conversation.",
		);
	const result = submitTurnSteerCommand(
		context.db,
		{ ...request, ...(context.now ? { now: context.now() } : {}) },
		{
			modelBackedRuntime:
				context.supportsTurnSteer?.({
					conversationId: request.conversation_id,
					turnId: request.expected_turn_id,
				}) === true,
		},
	);
	return commandResponse(
		context,
		result,
		request.client_command_id,
		"turn.steer",
	);
}
export function postTurnSteerActionRoute(
	context: AppServerContext,
	params: TurnSteerActionRouteParams,
	body: unknown,
	input: { wake?: typeof wakeSessionQueueRuntime } = {},
): TurnSteerRouteResponse {
	if (params.sessionId !== context.sessionId)
		return missingSession(params.sessionId);
	let request: TurnSteerActionRequest;
	let requester: z.infer<typeof requesterSchema>;
	try {
		steerIdentity.parse(params.conversationId);
		steerIdentity.parse(params.commandId);
		if (params.action !== "cancel" && params.action !== "retarget")
			throw new Error();
		const envelope = envelopeSchema.parse(
			snapshotConversationCommandBody(body),
		);
		requester = actionSchema.parse(envelope.payload).requested_by;
		request = parseTurnSteerActionRequest({
			client_command_id: envelope.client_command_id,
			conversation_id: params.conversationId,
			steer_command_id: params.commandId,
			command_type:
				params.action === "cancel" ? "steer.cancel" : "steer.retarget_as_queue",
		});
	} catch {
		return invalidRequest(context);
	}
	if (request.command_type === "steer.retarget_as_queue") {
		const reservedRetarget = reservedIdResponse(context, request.client_command_id);
		if (reservedRetarget) return reservedRetarget;
	}
	if (
		!authorizedConversationCommandRequester(
			context,
			requester,
			`conversation:${params.conversationId}`,
		)
	)
		return failed(
			context,
			request.client_command_id,
			request.command_type,
			"steer_not_authorized",
			"Steer actions require the Session Captain owner or the exact owning AINode Conversation.",
		);
	const result = submitTurnSteerActionCommand(context.db, {
		...request,
		...(context.now ? { now: context.now() } : {}),
	});
	if (
		params.action === "retarget" &&
		(result.kind === "accepted" || result.kind === "idempotent") &&
		["queued", "applied"].includes(result.command.status)
	) {
		void Promise.resolve()
			.then(() =>
				(input.wake ?? wakeSessionQueueRuntime)(
					context,
					`conversation:${params.conversationId}`,
				),
			)
			.catch((error) =>
				console.error("[nimblings] Steer retarget dispatch failed:", error),
			);
	}
	return commandResponse(
		context,
		result,
		request.client_command_id,
		request.command_type,
	);
}
function commandResponse(
	context: AppServerContext,
	result: SubmitCommandResult,
	clientCommandId: string,
	commandType: string,
): TurnSteerRouteResponse {
	if (result.kind === "rejected")
		return failed(
			context,
			clientCommandId,
			commandType,
			result.code,
			result.message,
		);
	if (result.kind === "conflict")
		return response({
			status: "command_conflict",
			existing_command_id: result.existing_command_id,
			reason: "request_hash_mismatch",
		});
	const command = result.command;
	const ref = {
		kind: "command",
		session_id: context.sessionId,
		command_id: command.command_id,
	};
	const hint = { kind: "session_page", session_id: context.sessionId };
	if (command.command_type === "turn.steer") {
		const state = context.db.transaction((tx) =>
			readTurnSteerSync(tx, command.command_id),
		);
		if (!state)
			return failed(
				context,
				command.command_id,
				command.command_type,
				"steer_state_unavailable",
				"Steer state could not be read.",
			);
		if (state.status !== "pending" && state.status !== "applied")
			return failed(
				context,
				command.command_id,
				command.command_type,
				`steer_${state.status}`,
				state.status === "needs_retarget"
					? "Steer was not delivered to the target Turn. Cancel it or explicitly send it to the Queue."
					: state.status === "retargeted"
						? "Steer was moved to the Queue; read its replacement Command for delivery status."
						: "Steer was cancelled before delivery.",
			);
	}
	if (command.status === "queued")
		return response({
			status: "accepted",
			command_id: command.command_id,
			command_type: command.command_type,
			target_ref: ref,
			read_model_hint: hint,
		});
	if (command.status !== "applied")
		return failed(
			context,
			command.command_id,
			command.command_type,
			command.status === "cancelled"
				? "steer_cancelled"
				: "steer_command_failed",
			"The Command did not apply; read its lifecycle for details.",
		);
	return response({
		...(result.kind === "idempotent"
			? { status: "already_applied", current_ref: ref }
			: {
					status: "completed",
					command_id: command.command_id,
					command_type: command.command_type,
					result_ref: ref,
				}),
		read_model_hint: hint,
	});
}
function response(value: unknown): TurnSteerRouteResponse {
	return { http_status: 200, body: commandResultDTOSchema.parse(value) };
}
/** A client command id reserved for runtime notices is refused before anything is written. */
function reservedIdResponse(
	context: AppServerContext,
	clientCommandId: string,
): TurnSteerRouteResponse | undefined {
	const reserved = reservedClientCommandIdRefusal(clientCommandId);
	return reserved
		? { http_status: 400, body: steerRouteError(context.sessionId, "invalid_request", reserved.code, reserved.message) }
		: undefined;
}

function failed(
	context: AppServerContext,
	id: string,
	type: string,
	code: string,
	message: string,
): TurnSteerRouteResponse {
	return response({
		status: "failed",
		command_id: id,
		command_type: type,
		error: { code, message },
		read_model_hint: { kind: "session_page", session_id: context.sessionId },
	});
}
function missingSession(id: string): TurnSteerRouteResponse {
	return {
		http_status: 404,
		body: steerRouteError(
			id,
			"not_found",
			"session_not_found",
			"Session is not hosted by this context.",
		),
	};
}
function invalidRequest(context: AppServerContext): TurnSteerRouteResponse {
	return {
		http_status: 400,
		body: steerRouteError(
			context.sessionId,
			"invalid_request",
			"steer_request_invalid",
			"Steer requires an exact target Turn, requester and one ordered input content or message text payload.",
		),
	};
}
