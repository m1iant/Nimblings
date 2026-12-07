import { z } from "zod";
import { commandResultDTOSchema } from "../../core";
import { parseTransportConversationInput } from "../../core";
import {
	parseQueueRunNowRequest,
	parseTurnInterruptRequest,
	type QueueRunNowRequest,
	type TurnInterruptRequest,
} from "../../core";
import type { SubmitCommandResult } from "../../storage";
import { readCommandByIdSync } from "../../storage";
import {
	submitQueueRunNowCommand,
	submitTurnInterruptCommand,
} from "../../storage";
import { readTurnInterruptSummarySync } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	authorizedConversationCommandRequester,
	snapshotConversationCommandBody,
} from "./conversationCommandAuthority";
import { interruptRouteError } from "./interruptPages";
import { reservedClientCommandIdRefusal } from "../http/routeBodyParsers";
import type {
	QueueRunNowRouteParams,
	InterruptCleanupRetryRouteParams,
	TurnInterruptRouteParams,
	TurnInterruptRouteResponse,
} from "./interruptRouteContracts";

const identity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/);
const requesterSchema = z
	.object({
		actor_id: identity,
		conversation_id: identity.optional(),
		turn_id: identity.optional(),
	})
	.strict();
const envelopeSchema = z
	.object({
		client_command_id: identity,
		payload: z.record(z.string(), z.unknown()),
	})
	.strict();
const interruptPayloadSchema = z
	.object({
		expected_turn_id: identity,
		expected_node_run_id: identity.optional(),
		input_content: z.unknown().optional(),
		message_text: z.string().optional(),
		requested_by: requesterSchema,
	})
	.strict();
const selectedSchema = z
	.object({
		queue_scope: z.string(),
		target_command_id: identity,
		expected_snapshot_event_seq: z
			.number()
			.int()
			.nonnegative()
			.max(Number.MAX_SAFE_INTEGER),
		expected_turn_id: identity.nullable(),
		expected_node_run_id: identity.optional(),
		requested_by: requesterSchema,
	})
	.strict();

export function postTurnInterruptRoute(
	context: AppServerContext,
	params: TurnInterruptRouteParams,
	body: unknown,
): TurnInterruptRouteResponse {
	if (params.sessionId !== context.sessionId)
		return missingSession(params.sessionId);
	let request: TurnInterruptRequest;
	let requester: z.infer<typeof requesterSchema>;
	try {
		identity.parse(params.conversationId);
		const envelope = envelopeSchema.parse(
			snapshotConversationCommandBody(body),
		);
		const payload = interruptPayloadSchema.parse(envelope.payload);
		if (
			Object.hasOwn(payload, "input_content") ===
			Object.hasOwn(payload, "message_text")
		)
			throw new Error();
		requester = payload.requested_by;
		request = parseTurnInterruptRequest({
			client_command_id: envelope.client_command_id,
			conversation_id: params.conversationId,
			expected_turn_id: payload.expected_turn_id,
			...(payload.expected_node_run_id
				? { expected_node_run_id: payload.expected_node_run_id }
				: {}),
			input_content: parseTransportConversationInput(
				payload.input_content ?? {
					parts: [{ type: "text", text: payload.message_text }],
				},
			),
		});
	} catch {
		return invalidRequest(context);
	}
	const reserved = reservedClientCommandIdRefusal(request.client_command_id);
	if (reserved)
		return {
			http_status: 400,
			body: interruptRouteError(context.sessionId, "invalid_request", reserved.code, reserved.message),
		};
	return submitAuthorized(context, request, requester);
}

export function postQueueRunNowRoute(
	context: AppServerContext,
	params: QueueRunNowRouteParams,
	body: unknown,
): TurnInterruptRouteResponse {
	if (params.sessionId !== context.sessionId)
		return missingSession(params.sessionId);
	let request: QueueRunNowRequest;
	let requester: z.infer<typeof requesterSchema>;
	try {
		const envelope = envelopeSchema.parse(
			snapshotConversationCommandBody(body),
		);
		const { requested_by: requestedBy, ...payload } = selectedSchema.parse(envelope.payload);
		requester = requestedBy;
		request = parseQueueRunNowRequest({
			client_command_id: envelope.client_command_id,
			...payload,
		});
	} catch {
		return invalidRequest(context);
	}
	return submitAuthorized(context, request, requester);
}

/** Resume only captured cleanup for an already-admitted Command; no input credentials are needed. */
export async function postInterruptCleanupRetryRoute(
	context: AppServerContext,
	params: InterruptCleanupRetryRouteParams,
	body: unknown,
): Promise<TurnInterruptRouteResponse> {
	if (params.sessionId !== context.sessionId)
		return missingSession(params.sessionId);
	let requester: z.infer<typeof requesterSchema>;
	try {
		identity.parse(params.commandId);
		requester = z
			.object({ requested_by: requesterSchema })
			.strict()
			.parse(snapshotConversationCommandBody(body)).requested_by;
	} catch {
		return {
			http_status: 400,
			body: interruptRouteError(
				context.sessionId,
				"invalid_request",
				"cleanup_retry_request_invalid",
				"Provide only the requester for this exact admitted Command.",
			),
		};
	}
	const command = readCommandByIdSync(context.db, params.commandId);
	const summary = readTurnInterruptSummarySync(context.db, params.commandId);
	if (
		!command ||
		!summary ||
		!["turn.interrupt_and_run", "queue.item.run_now"].includes(
			command.command_type,
		)
	)
		return {
			http_status: 404,
			body: interruptRouteError(
				context.sessionId,
				"not_found",
				"cleanup_retry_unavailable",
				"This Command has no admitted interruption to clean up.",
			),
		};
	if (
		!authorizedConversationCommandRequester(
			context,
			requester,
			`conversation:${summary.conversation_id}`,
		)
	)
		return failed(
			context,
			command.command_id,
			command.command_type,
			"interrupt_not_authorized",
			"Cleanup requires the Session Captain owner or the exact owning Conversation.",
		);
	if (["prepared", "not_required"].includes(summary.cleanup.status))
		return commandResponse(
			context,
			{ kind: "idempotent", command },
			command.client_command_id,
			command.command_type,
		);
	const service = context.interruptExecutionService;
	if (!service)
		return failed(
			context,
			command.command_id,
			command.command_type,
			"cleanup_runtime_unavailable",
			"The local interruption runtime is unavailable. Retry this exact Command when it is available.",
			true,
		);
	service.retryCleanup(command.command_id);
	const settled = await waitForExactCleanupAttempt(service, command.command_id);
	if (settled !== true)
		return response({
			status: "accepted",
			command_id: command.command_id,
			command_type: command.command_type,
			target_ref: commandRef(context, command.command_id),
			read_model_hint: { kind: "session_page", session_id: context.sessionId },
		});
	return commandResponse(
		context,
		{ kind: "idempotent", command },
		command.client_command_id,
		command.command_type,
	);
}

async function waitForExactCleanupAttempt(
	service: NonNullable<AppServerContext["interruptExecutionService"]>,
	commandId: string,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.resolve()
				.then(() => service.waitForCleanup?.(commandId, 1500))
				.then(
					(value) => value === true,
					() => false,
				),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), 1500);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function submitAuthorized(
	context: AppServerContext,
	request: TurnInterruptRequest | QueueRunNowRequest,
	requester: z.infer<typeof requesterSchema>,
): TurnInterruptRouteResponse {
	const selected = "queue_scope" in request;
	const commandType = selected
		? "queue.item.run_now"
		: "turn.interrupt_and_run";
	const scope = selected
		? request.queue_scope
		: `conversation:${request.conversation_id}`;
	if (!authorizedConversationCommandRequester(context, requester, scope))
		return failed(
			context,
			request.client_command_id,
			commandType,
			"interrupt_not_authorized",
			"Execution requires the Session Captain owner or the exact owning AINode Conversation.",
		);
	const timed = { ...request, ...(context.now ? { now: context.now() } : {}) };
	// The coordinator owns committed cleanup and dispatch, including exact retries.
	// Missing runtime still resolves an existing identity before rejecting fresh work.
	const result = context.interruptExecutionService
		? context.interruptExecutionService.submit(timed)
		: "queue_scope" in timed
			? submitQueueRunNowCommand(context.db, timed, { runtimeAvailable: false })
			: submitTurnInterruptCommand(context.db, timed, {
					runtimeAvailable: false,
				});
	return commandResponse(
		context,
		result,
		request.client_command_id,
		commandType,
	);
}

function commandResponse(
	context: AppServerContext,
	result: SubmitCommandResult,
	clientCommandId: string,
	commandType: string,
): TurnInterruptRouteResponse {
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
			existing_result_ref: commandRef(context, result.existing_command_id),
		});
	const command = result.command;
	const summary = context.db.transaction((tx) =>
		readTurnInterruptSummarySync(tx, command.command_id),
	);
	if (!summary)
		return {
			http_status: 500,
			body: interruptRouteError(
				context.sessionId,
				"stored_fact_error",
				"interrupt_state_unavailable",
				"The execution transition could not be read. Retry with the same client command ID.",
			),
		};
	if (summary.cleanup.status === "retry_required")
		return failed(
			context,
			command.command_id,
			command.command_type,
			"cleanup_retry_required",
			"The transition was committed, but cleanup needs retry. Retry this same command before replacement can execute.",
			true,
		);
	const ref = commandRef(context, command.command_id);
	const hint = { kind: "session_page", session_id: context.sessionId };
	if (summary.cleanup.status === "pending")
		return response({
			status: "accepted",
			command_id: command.command_id,
			command_type: command.command_type,
			target_ref: ref,
			read_model_hint: hint,
		});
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
function commandRef(context: AppServerContext, commandId: string) {
	return {
		kind: "command" as const,
		session_id: context.sessionId,
		command_id: commandId,
	};
}
function response(value: unknown): TurnInterruptRouteResponse {
	return { http_status: 200, body: commandResultDTOSchema.parse(value) };
}
function failed(
	context: AppServerContext,
	id: string,
	type: string,
	code: string,
	message: string,
	committed = false,
): TurnInterruptRouteResponse {
	return response({
		status: "failed",
		command_id: id,
		command_type: type,
		error: {
			code,
			message,
			...(committed
				? { details: { command_ref: commandRef(context, id) } }
				: {}),
		},
		read_model_hint: { kind: "session_page", session_id: context.sessionId },
	});
}
function missingSession(id: string): TurnInterruptRouteResponse {
	return {
		http_status: 404,
		body: interruptRouteError(
			id,
			"not_found",
			"session_not_found",
			"Session is not hosted by this context.",
		),
	};
}
function invalidRequest(context: AppServerContext): TurnInterruptRouteResponse {
	return {
		http_status: 400,
		body: interruptRouteError(
			context.sessionId,
			"invalid_request",
			"interrupt_request_invalid",
			"Provide an exact execution target and requester. Interrupt accepts one input; Run now accepts only a selected queued command and snapshot.",
		),
	};
}
