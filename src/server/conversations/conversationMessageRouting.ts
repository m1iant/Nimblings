import { commandResultDTOSchema, type CommandResultDTO, type TransportConversationInput } from "../../core";
import {
	agentDirectMessageItemId,
	TEAMMATE_DIRECT_ITEM_PREFIX,
	readCommandByClientIdSync,
	readConversationRoomSync,
	submitTurnSteerCommand,
	type ConversationRoom,
	type SubmitCommandResult,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";

/**
 * Where a message to a Teammate (or an AINode's own agent) goes. It follows
 * the room the agent is in, never the page that sent it:
 * - working in a node: Guide, delivered at the Turn's next model request;
 * - waiting on a questionnaire: Send now, which cancels the questionnaire and
 *   continues the node with the message;
 * - a node waiting after a plain-text reply: the reply continues that node;
 * - no room: the page's own send path (direct chat, queued while busy).
 * Guide and Send now are submitted here; the caller sends the others through
 * its own route. When Guide or Send now is refused, the room is read again: a
 * changed room is followed, and a room that still refuses (a runtime without
 * same-Turn Guide, a paused Session) falls back to the page's own send path,
 * so the message is never lost. A retried request follows the route it took
 * the first time, not the room it would take now.
 */
export type RoutedConversationMessage =
	| { route: "guide" | "send_now" | "blocked"; result: SubmitCommandResult }
	| { route: "node_reply"; nodeRunId: string }
	| { route: "default" };

export function routeConversationMessage(
	context: AppServerContext,
	input: {
		conversationId: string;
		clientCommandId: string;
		inputContent: TransportConversationInput;
	},
): RoutedConversationMessage {
	const previous = previousRoute(context, input);
	if (previous) return previous;
	let refused: ConversationRoom | undefined;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const room = readConversationRoomSync(context.db, input.conversationId);
		if (room.kind === "interrupting") return { route: "blocked", result: { kind: "rejected", code: "interrupt_cleanup_pending", message: "The interrupted reply is still cleaning up. Your message has not been sent." } };
		if (room.kind === "waiting_reply")
			return { route: "node_reply", nodeRunId: room.node_run_id };
		if (room.kind === "none") return { route: "default" };
		if (refused?.kind === room.kind && refused.turn_id === room.turn_id) return { route: "default" };
		const now = context.now ? { now: context.now() } : {};
		const result =
			room.kind === "working"
				? submitTurnSteerCommand(
						context.db,
						{
							client_command_id: input.clientCommandId,
							conversation_id: input.conversationId,
							expected_turn_id: room.turn_id,
							input_content: input.inputContent,
							...now,
						},
						{
							modelBackedRuntime:
								context.supportsTurnSteer?.({
									conversationId: input.conversationId,
									turnId: room.turn_id,
								}) === true,
						},
					)
				: context.interruptExecutionService?.submit({
						client_command_id: input.clientCommandId,
						conversation_id: input.conversationId,
						expected_turn_id: room.turn_id,
						expected_node_run_id: room.node_run_id,
						input_content: input.inputContent,
						...now,
					});
		if (!result) return { route: "default" };
		const route = room.kind === "working" ? "guide" : "send_now";
		// The same request id already carries a different message: report it, never resend.
		if (result.kind === "accepted" || result.kind === "idempotent" || result.kind === "conflict")
			return { route, result };
		refused = room;
	}
	return { route: "default" };
}

/**
 * A request id that was already accepted keeps its first route and target, so a
 * retry is recognised (or reported as a conflict) by the path that accepted it.
 */
function previousRoute(
	context: AppServerContext,
	input: { conversationId: string; clientCommandId: string; inputContent: TransportConversationInput },
): RoutedConversationMessage | undefined {
	const command = readCommandByClientIdSync(context.db, input.clientCommandId);
	if (!command) {
		const item = context.db.sqlite.prepare("SELECT 1 FROM conversation_items WHERE item_id=?")
			.get(agentDirectMessageItemId(context.db, input.conversationId, input.clientCommandId));
		return item ? { route: "default" } : undefined;
	}
	const conflict = { kind: "conflict" as const, existing_command_id: command.command_id, existing_request_hash: command.request_hash };
	if (command.target_conversation_id !== input.conversationId) return { route: "guide", result: conflict };
	const now = context.now ? { now: context.now() } : {};
	if (command.command_type === "turn.steer" && command.target_turn_id)
		return {
			route: "guide",
			result: submitTurnSteerCommand(context.db, {
				client_command_id: input.clientCommandId,
				conversation_id: input.conversationId,
				expected_turn_id: command.target_turn_id,
				input_content: input.inputContent,
				...now,
			}),
		};
	if (command.command_type === "turn.interrupt_and_run" && command.target_turn_id) {
		const node = context.db.sqlite.prepare("SELECT node_run_id FROM turns WHERE turn_id=?")
			.get(command.target_turn_id) as { node_run_id: string | null } | null | undefined;
		const result = context.interruptExecutionService?.submit({
			client_command_id: input.clientCommandId,
			conversation_id: input.conversationId,
			expected_turn_id: command.target_turn_id,
			...(node?.node_run_id ? { expected_node_run_id: node.node_run_id } : {}),
			input_content: input.inputContent,
			...now,
		});
		return { route: "send_now", result: result ?? conflict };
	}
	// A Teammate chat message queued from its page: the page's own send path answers the retry, whatever room it is in now.
	if (command.command_type === "ainode.send_message" && command.input_item_id?.startsWith(TEAMMATE_DIRECT_ITEM_PREFIX))
		return { route: "default" };
	if (command.command_type === "ainode.send_message") {
		// Its request does not name a NodeRun: any node of this Conversation reaches it again.
		const node = context.db.sqlite.prepare(`
			SELECT node_run_id FROM turns WHERE conversation_id=? AND node_run_id IS NOT NULL
			ORDER BY turn_ordinal DESC LIMIT 1
		`).get(input.conversationId) as { node_run_id: string } | null | undefined;
		if (node) return { route: "node_reply", nodeRunId: node.node_run_id };
	}
	return { route: "guide", result: conflict };
}

/** The page-facing result of a Guide or Send now that routing submitted. */
export function routedCommandResultDTO(
	context: AppServerContext,
	routed: Extract<RoutedConversationMessage, { route: "guide" | "send_now" | "blocked" }>,
	clientCommandId: string,
): CommandResultDTO {
	const { result } = routed;
	const commandType = routed.route === "guide" ? "turn.steer" : routed.route === "send_now" ? "turn.interrupt_and_run" : "ainode.send_message";
	return commandResultDTOSchema.parse(
		result.kind === "conflict"
			? { status: "command_conflict", existing_command_id: result.existing_command_id, reason: "request_hash_mismatch" }
			: result.kind === "rejected"
				? { status: "failed", command_id: clientCommandId, command_type: commandType, error: { code: result.code, message: result.message } }
				: {
						status: "accepted",
						command_id: result.command.command_id,
						command_type: result.command.command_type,
						read_model_hint: { kind: "session_page", session_id: context.sessionId },
					},
	);
}
