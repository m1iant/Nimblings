import { driveTurn } from "../captain/turnDriver";
import { ConversationInputError, parseTransportConversationInput, conversationInputText, type TransportConversationInput, type CommandResultDTO, commandResultDTOSchema } from "../../core";
import {
	readCommandByClientIdSync,
	readConversationSync,
	readConversationTurnSync,
	readExactRetryChildTurnIdSync,
	submitCommand,
	AgentDirectMessageError,
	submitAgentDirectMessage,
	submitTeammateDirectMessage,
	cancelReminderAsUser,
	readSessionRemindersForPageSync,
	abandonInterruptedTurn,
	createSidebarNimbling,
	ensureTeammateConversation,
} from "../../storage";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { publishConversationTargetUpdated } from "../live";
import { routeConversationMessage, routedCommandResultDTO } from "../conversations/conversationMessageRouting";
import { reservedClientCommandIdRefusal } from "./routeBodyParsers";
import { isSessionRuntimeClosingYield, reconcileTerminalScratchScopes } from "../../execution";
import { jsonResponse, parseJsonCommandBody } from "./jsonResponse";
import { bareNotFoundResponse } from "./errorResponses";
import { APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { type MutationHandlers } from "./mutationHandlers";
import { isStableId, parseCommandRouteEnvelope, parseCommandRouteRequestedBy } from "./routeBodyPrimitives";
import { readTeammateNames } from "../settings/teammateNames";


export const agentMessageMutationHandlers = {
	agent_message: async (context, params, request) => {

		if (params.sessionId !== context.sessionId) return bareNotFoundResponse();
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		const message = body.body.payload.message;
		let inputContent: TransportConversationInput | undefined;
        try {
            if (body.body.payload.input_content !== undefined) {
                if (message !== undefined) throw new ConversationInputError("invalid_message", "Supply message or input_content, not both.");
                inputContent = parseTransportConversationInput(body.body.payload.input_content);
            } else if (typeof message !== "string") throw new ConversationInputError("invalid_message", "A text message or input_content is required.");
        } catch (error) {
            if (error instanceof ConversationInputError) return jsonResponse(400, {status:"invalid_request",code:error.code,message:error.message});
            throw error;
        }
        const text = inputContent ? conversationInputText(inputContent.parts) : message as string;
		if (!context.agentRuntime) return jsonResponse(409, { status: "unavailable", code: "agent_runtime_unavailable", message: "Agent messaging is unavailable in this session." });
		const conversationId = params.conversationId;
		const clientCommandId = body.body.client_command_id;
		const reserved = reservedClientCommandIdRefusal(clientCommandId);
		if (reserved) return jsonResponse(400, { status: "invalid_request", ...reserved });
		const hasReport = Boolean(inputContent?.parts.some((part) => part.type === "restart_report"));
		const guideDelegation = body.body.payload.guide_delegation === true;
		const rawExpectedTurnId = body.body.payload.expected_turn_id;
		let expectedDelegationTurnId: string | undefined;
		if (guideDelegation) {
			if (hasReport) {
				return jsonResponse(400, {
					status: "invalid_request",
					code: "report_cannot_guide_delegation",
					message: "A restart report cannot guide a delegated turn.",
				});
			}
			if (typeof rawExpectedTurnId !== "string" || !isStableId(rawExpectedTurnId)) {
				return jsonResponse(400, {
					status: "invalid_request",
					code: "expected_turn_id_required",
					message: "guide_delegation requires a valid expected_turn_id.",
				});
			}
			expectedDelegationTurnId = rawExpectedTurnId;
		}
		const wantsCommandResult = body.body.payload.command_result === true;
		const routeInputContent = inputContent ?? (text.trim() ? { parts: [{ type: "text" as const, text }] } : undefined);
		// The message follows the room the agent is in, as it does from the AINode page.
		if (!hasReport && routeInputContent) {
			const routed = routeConversationMessage(context, {
				conversationId, clientCommandId, inputContent: routeInputContent, expectedDelegationTurnId,
			});
			if (routed.route === "guide" || routed.route === "send_now" || routed.route === "blocked") {
				if (wantsCommandResult) {
					const status = routed.result.kind === "accepted" || routed.result.kind === "idempotent" ? 200 : 409;
					return jsonResponse(status, routedCommandResultDTO(context, routed, clientCommandId));
				}
				const result = routed.result;
				if (result.kind === "accepted" || result.kind === "idempotent")
					return jsonResponse(200, { status: routed.route === "guide" ? "guided" : "sent_now", command_id: result.command.command_id });
				return jsonResponse(409, result.kind === "conflict"
					? { status: "rejected", code: "idempotency_conflict", message: "This request ID already has a different message." }
					: { status: "rejected", code: result.code, message: result.message });
			}
			if (routed.route === "node_reply") {
				if (!context.aiNodeInteractionService) return jsonResponse(409, { status: "unavailable", code: "agent_runtime_unavailable", message: "Agent messaging is unavailable in this session." });
				const result = await context.aiNodeInteractionService.submitMessage({
					sessionId: context.sessionId, commandId: clientCommandId, clientCommandId,
					nodeRunId: routed.nodeRunId, messageText: text, ...(inputContent ? { inputContent } : {}), requestedBy: { actorId: "actor_captain" },
				});
				if (wantsCommandResult) {
					return jsonResponse(result.status === "failed" || result.status === "command_conflict" ? 409 : 200, result);
				}
				if (result.status === "failed")
					return jsonResponse(409, { status: "rejected", code: result.error.code, message: result.error.message });
				if (result.status === "command_conflict")
					return jsonResponse(409, { status: "rejected", code: "idempotency_conflict", message: "This request ID already has a different message." });
				return jsonResponse(200, { status: "node_reply", ...("command_id" in result ? { command_id: result.command_id } : {}) });
			}
		}
		try {
			// A named Teammate's chat is a queued command of its Conversation (so pause, Hold, Kill and the queue page apply); the others keep chat Items.
			const teammate = context.db.sqlite.prepare(`SELECT 1 FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE conversation.conversation_id=? AND actor.actor_kind='teammate'`).get(conversationId);
			const submit = teammate ? submitTeammateDirectMessage : submitAgentDirectMessage;
			const result = submit({ db: context.db, conversationId, clientCommandId, text, ...(inputContent ? {inputContent} : {}),
				reportTeammateNames: inputContent?.parts.some(part => part.type === "restart_report") ? await readTeammateNames(context) : undefined,
				at: context.now?.() });
			if (!result.alreadyAccepted) {
				void context.agentRuntime.drainReadyTurns().catch((error) => {
					if (!isSessionRuntimeClosingYield(error)) console.error("[nimblings] Direct Agent turn failed:", error);
				});
			}
			if (wantsCommandResult) {
				return jsonResponse(200, commandResultDTOSchema.parse({
					status: "accepted",
					command_id: result.commandId ?? clientCommandId,
					command_type: "ainode.send_message",
					read_model_hint: { kind: "session_page", session_id: context.sessionId },
				}));
			}
			return jsonResponse(200, { status: result.alreadyAccepted ? "already_accepted" : result.queued ? "queued" : "accepted", turn_id: result.turnId, item_id: result.itemId });
		} catch (error) {
			if (error instanceof AgentDirectMessageError) {
				const httpStatus = error.code === "not_agent_conversation" || error.code === "agent_origin_missing" ? 404 : error.code === "agent_busy" || error.code === "agent_closed" || error.code === "agent_task_finished" || error.code === "idempotency_conflict" || error.code === "input_delivery_cancelled" || error.code === "nimbling_attachments_unsupported" ? 409 : 400;
				if (wantsCommandResult) {
					if (error.code === "idempotency_conflict") {
						const existing = readCommandByClientIdSync(context.db, clientCommandId);
						return jsonResponse(409, commandResultDTOSchema.parse({
							status: "command_conflict",
							existing_command_id: existing?.command_id ?? clientCommandId,
							reason: "request_hash_mismatch",
						}));
					}
					return jsonResponse(httpStatus, commandResultDTOSchema.parse({
						status: "failed",
						command_id: clientCommandId,
						command_type: "ainode.send_message",
						error: { code: error.code, message: error.message },
					}));
				}
				return jsonResponse(httpStatus, { status: "rejected", code: error.code, message: error.message });
			}
			throw error;
		}

	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG>, "agent_message">;


export const agentTurnResumeMutationHandlers = {
	agent_turn_resume: async (context, params, request) => {

		if (params.sessionId !== context.sessionId) return bareNotFoundResponse();
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		const label = "Agent Turn resume";
		const invalid = (code: string, message: string) => jsonResponse(400, { status: "invalid_request", code, message });
		const envelope = parseCommandRouteEnvelope(body.body, label);
		if (envelope.status === "invalid_request") return invalid(envelope.code, envelope.message);
		const turnId = params.turnId as string;
		if (!isStableId(turnId)) return invalid("invalid_turn_id", `${label} requires a stable Turn id.`);
		const conversationId = envelope.payload.conversation_id;
		if (!isStableId(conversationId)) return invalid("invalid_conversation_id", `${label} requires payload.conversation_id.`);
		const requestedBy = parseCommandRouteRequestedBy(envelope.payload.requested_by, label);
		if (requestedBy.status === "invalid_request") return invalid(requestedBy.code, requestedBy.message);
		const result = await executeAgentTurnResume(context, {
			conversationId, turnId, clientCommandId: envelope.clientCommandId, requestedBy: requestedBy.requestedBy,
		});
		return jsonResponse(200, result);

	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG>, "agent_turn_resume">;


export const reminderCancelMutationHandlers = {
	reminder_cancel: async (context, params, request) => {

		if (params.sessionId !== context.sessionId) return bareNotFoundResponse();
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		const invalid = (code: string, message: string) => jsonResponse(400, { status: "invalid_request", code, message });
		const envelope = parseCommandRouteEnvelope(body.body, "Cancel alarm");
		if (envelope.status === "invalid_request") return invalid(envelope.code, envelope.message);
		const reminderId = params.reminderId, conversationId = envelope.payload.expected_conversation_id;
		if (!isStableId(reminderId) || !isStableId(conversationId)) return invalid("invalid_reminder_target", "Cancel requires the exact alarm and its Conversation.");
		if (Object.keys(envelope.payload).some(key => key !== "expected_conversation_id")) return invalid("invalid_reminder_payload", "Cancel accepts only the alarm's expected Conversation.");
		const decision = cancelReminderAsUser(context.db, {
			client_command_id: envelope.clientCommandId, reminder_id: reminderId,
			expected_conversation_id: conversationId, ...(context.now ? { now: context.now() } : {})
		});
		const target = { kind: "conversation" as const, session_id: context.sessionId, conversation_id: conversationId };
		const hint = { kind: "session_page" as const, session_id: context.sessionId };
		const failed = (code: string, message: string) => jsonResponse(200, commandResultDTOSchema.parse({ status: "failed", command_id: envelope.clientCommandId, command_type: "reminder.cancel", error: { code, message } }));
		if (decision.kind === "conflict") return jsonResponse(200, commandResultDTOSchema.parse({ status: "command_conflict", existing_command_id: decision.command_id!, reason: "request_hash_mismatch" }));
		if (decision.kind === "idempotent") return jsonResponse(200, commandResultDTOSchema.parse({ status: "already_applied", current_ref: target, read_model_hint: hint }));
		if (decision.kind === "already_fired") return failed(decision.kind, "Already fired before Cancel.");
		if (decision.kind === "already_cancelled") {
			const by = readSessionRemindersForPageSync(context.db).find(row => row.reminder_id === reminderId)?.cancelled_by;
			const name = by?.kind === "teammate" ? (await readTeammateNames(context)).get(by.teammate_id) ?? "Teammate" : by?.kind === "captain" ? "Captain" : by?.kind === "kill" ? "Kill" : by?.kind === "user" ? "you" : undefined;
			return failed(decision.kind, name ? `Already cancelled by ${name}.` : "This alarm was already cancelled.");
		}
		if (decision.kind === "not_found") return failed(decision.kind, "This alarm is no longer available.");
		if (decision.kind === "not_yours") return failed(decision.kind, "This alarm belongs to another Conversation.");
		publishConversationTargetUpdated(context, { conversationId, serverMessageId: `server_push_reminder_cancel_${decision.command_id}` });
		return jsonResponse(200, commandResultDTOSchema.parse({ status: "completed", command_id: decision.command_id!, command_type: "reminder.cancel", result_ref: target, read_model_hint: hint }));

	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG>, "reminder_cancel">;


export const conversationAbandonMutationHandlers = {
	conversation_turn_abandon: (context, params, request) => {

		if (params.sessionId !== context.sessionId) return bareNotFoundResponse();
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		const invalid = (code: string, message: string) => jsonResponse(400, { status: "invalid_request", code, message });
		const envelope = parseCommandRouteEnvelope(body.body, "Abandon");
		if (envelope.status === "invalid_request") return invalid(envelope.code, envelope.message);
		const conversationId = params.conversationId, turnId = params.turnId;
		if (!isStableId(conversationId) || !isStableId(turnId)) return invalid("invalid_recovery_target", "Abandon requires stable Conversation and Turn ids.");
		const seq = envelope.payload.expected_retryable_event_seq;
		if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) return invalid("invalid_retryable_event_seq", "Abandon requires a positive expected_retryable_event_seq.");
		const requester = parseCommandRouteRequestedBy(envelope.payload.requested_by, "Abandon");
		if (requester.status === "invalid_request") return invalid(requester.code, requester.message);
		const decision = context.db.transaction(tx => {
			const conversation = readConversationSync(tx, conversationId), turn = readConversationTurnSync(tx, turnId);
			const owner = conversation?.owner, by = requester.requestedBy;
			if (!turn || turn.conversation_id !== conversationId || owner?.kind !== "actor" || turn.actor_id !== owner.actor_id || by.actorId !== owner.actor_id
				|| (by.conversationId !== undefined && by.conversationId !== conversationId) || (by.turnId !== undefined && by.turnId !== turnId)
				|| (envelope.payload.conversation_id !== undefined && envelope.payload.conversation_id !== conversationId)) return undefined;
			// The public writer owns controllable-turn eligibility, exact boundary validation and idempotency.
			return abandonInterruptedTurn(context.db, { client_command_id: envelope.clientCommandId, conversation_id: conversationId, turn_id: turnId, expected_retryable_event_seq: seq });
		});
		const target = { kind: "conversation" as const, session_id: context.sessionId, conversation_id: conversationId };
		const hint = { kind: "conversation_page" as const, session_id: context.sessionId, conversation_id: conversationId };
		const failed = (code: string, message: string) => jsonResponse(200, commandResultDTOSchema.parse({ status: "failed", command_id: envelope.clientCommandId, command_type: "turn.abandon_interrupted", error: { code, message } }));
		if (!decision) return failed("turn_recovery_not_authorized", "The requester does not own this Conversation and Turn.");
		if (decision.kind === "conflict") return jsonResponse(200, commandResultDTOSchema.parse({ status: "command_conflict", existing_command_id: decision.existing_command_id, reason: "request_hash_mismatch" }));
		if (decision.kind === "rejected") return failed(decision.code, decision.message);
		if (decision.kind === "idempotent") return jsonResponse(200, commandResultDTOSchema.parse({ status: "already_applied", current_ref: target, read_model_hint: hint }));
		publishConversationTargetUpdated(context, { conversationId, serverMessageId: `server_push_abandon_${decision.command.command_id}` });
		reconcileTerminalScratchScopes(context.db, context.scratchManager);
		return jsonResponse(200, commandResultDTOSchema.parse({ status: "completed", command_id: decision.command.command_id, command_type: "turn.abandon_interrupted", result_ref: target, read_model_hint: hint }));

	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG>, "conversation_turn_abandon">;


export const nimblingMutationHandlers = {
	nimbling_create: (context, params, request) => {

		if (params.sessionId !== context.sessionId) return bareNotFoundResponse();
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		if (!context.agentRuntime) {
			return jsonResponse(409, { status: "unavailable", code: "agent_runtime_unavailable", message: "Nimblings are unavailable in this session." });
		}
		try {
			const created = createSidebarNimbling(context.db, { created_at: context.now?.() });
			return jsonResponse(200, {
				status: "created",
				actor_id: created.actor_id,
				conversation_id: created.conversation_id,
				name: created.name,
			});
		} catch (error) {
			return jsonResponse(409, {
				status: "rejected",
				code: "nimbling_create_failed",
				message: error instanceof Error ? error.message : "The nimbling could not be created.",
			});
		}

	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG>, "nimbling_create">;


export const teammateConversationMutationHandlers = {
	teammate_conversation: async (context, params, request) => {

		if (params.sessionId !== context.sessionId) return bareNotFoundResponse();
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		const teammateId = decodeURIComponent(params.teammateId ?? "");
		const definition = context.teammateRegistry
			? await context.teammateRegistry.get(context.db.session.project_root, teammateId)
			: undefined;
		if (!definition) {
			return jsonResponse(404, { status: "not_found", code: "teammate_not_found", message: `Teammate ${teammateId} is not defined in this project.` });
		}
		const owner = ensureTeammateConversation(context.db, {
			teammate_id: teammateId,
			name: definition.name,
			created_at: context.now?.(),
		});
		return jsonResponse(200, {
			status: owner.created ? "created" : "existing",
			actor_id: owner.actor_id,
			conversation_id: owner.conversation_id,
		});

	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG>, "teammate_conversation">;


/**
 * Resume a named Agent's direct chat reply cut off by a restart. The public writer determines
 * retry eligibility, including excluding original delegation tasks. Captain has its own route.
 */
export async function executeAgentTurnResume(
	context: AppServerContext,
	input: {
		conversationId: string;
		turnId: string;
		clientCommandId: string;
		requestedBy: { actorId: string; conversationId?: string; turnId?: string };
	},
): Promise<CommandResultDTO> {
	const failed = (code: string, message: string, commandId = input.clientCommandId): CommandResultDTO => commandResultDTOSchema.parse({
		status: "failed", command_id: commandId, command_type: "agent_turn.resume", error: { code, message },
	});
	const authorized = context.db.transaction(tx => {
		const owner = readConversationSync(tx, input.conversationId)?.owner;
		const turn = readConversationTurnSync(tx, input.turnId);
		return owner?.kind === "actor" && owner.actor_kind !== "captain" && turn?.actor_id === owner.actor_id
			&& turn.conversation_id === input.conversationId && owner.actor_id === input.requestedBy.actorId
			&& (input.requestedBy.conversationId === undefined || input.requestedBy.conversationId === input.conversationId)
			&& (input.requestedBy.turnId === undefined || input.requestedBy.turnId === input.turnId);
	});
	if (!authorized) {
		return failed("agent_turn_not_authorized", "Agent Turn resume requester does not own the target Agent Conversation and Turn.");
	}
	const runtime = context.agentRuntime;
	if (!runtime) return failed("agent_runtime_unavailable", "Agent Turn resume is unavailable in this session.");
	const targetRef = { kind: "conversation" as const, session_id: context.sessionId, conversation_id: input.conversationId };
	const hint = { kind: "conversation_page" as const, session_id: context.sessionId, conversation_id: input.conversationId };
	const decision = submitCommand(context.db, {
		client_command_id: input.clientCommandId,
		command_type: "turn.retry_interrupted",
		conversation_id: input.conversationId,
		turn_id: input.turnId,
		now: context.now?.(),
	});
	if (decision.kind === "conflict") {
		return commandResultDTOSchema.parse({ status: "command_conflict", existing_command_id: decision.existing_command_id, reason: "request_hash_mismatch" });
	}
	if (decision.kind === "rejected") return failed(decision.code, decision.message);
	const retryTurnId = readExactRetryChildTurnIdSync(context.db, decision.command.command_id, input.turnId);
	if (!retryTurnId) return failed("retry_child_missing", "Agent Turn resume did not create its exact retry Turn.", decision.command.command_id);
	driveTurn(context, { kind: "agent-resume", status: decision.kind === "idempotent" ? "already_applied" : "completed", runtime });
	// The same request again is answered from the stored command; it never starts the retry Turn a second time.
	if (decision.kind === "idempotent") {
		return commandResultDTOSchema.parse({ status: "already_applied", current_ref: targetRef, read_model_hint: hint });
	}
	publishConversationTargetUpdated(context, { conversationId: input.conversationId, serverMessageId: `server_push_agent_resume_${decision.command.command_id}` });
	return commandResultDTOSchema.parse({
		status: "completed", command_id: decision.command.command_id, command_type: "agent_turn.resume", result_ref: targetRef, read_model_hint: hint,
	});
}
