import { parseTransportConversationInput, captainPendingTurnChoiceSchema, type CaptainPendingTurnChoice, type TransportConversationInput } from "../../../core";
import { type ConversationCommandContext, type PreparedConversationCommand, prepare, exactKeys, idSchema, sessionPath, enc } from "./conversationInputTransport";

export type OrderedSendInput = Readonly<{
	target:
		| { kind: "captain"; conversationId: string }
		| { kind: "ainode"; conversationId: string; nodeRunId: string }
		| { kind: "agent"; conversationId: string; guideDelegationTurnId?: string };
	inputContent: TransportConversationInput;
 captainPendingTurn?: CaptainPendingTurnChoice;
}>;

export function prepareOrderedSend(
	context: ConversationCommandContext,
	input: OrderedSendInput,
): PreparedConversationCommand {
	return prepare(context, input, "send", (ctx, value) => {
		exactKeys(value, ["target", "inputContent", "captainPendingTurn"]);
		const conversationId = idSchema.parse(value.target.conversationId);
		const inputContent = parseTransportConversationInput(value.inputContent);
		if (value.target.kind === "captain") {
			exactKeys(value.target, ["kind", "conversationId"]);
			if (ctx.requestedBy.conversation_id !== conversationId) throw new Error();
			return {
				path: `${sessionPath(ctx)}/captain-turns`,
				payload: { conversation_id: conversationId, input_content: inputContent, ...(value.captainPendingTurn ? { captain_pending_turn: captainPendingTurnChoiceSchema.parse(value.captainPendingTurn) } : {}) },
				conversationId,
			};
		}
		if (value.target.kind === "agent") {
			exactKeys(value.target, ["kind", "conversationId", "guideDelegationTurnId"]);
			const expectedTurnId = value.target.guideDelegationTurnId !== undefined
				? idSchema.parse(value.target.guideDelegationTurnId)
				: undefined;
			return {
				path: `${sessionPath(ctx)}/conversations/${enc(conversationId)}/agent-messages`,
				payload: {
					input_content: inputContent,
					command_result: true,
					...(expectedTurnId ? { guide_delegation: true, expected_turn_id: expectedTurnId } : {}),
				},
				conversationId,
			};
		}
		if (value.target.kind !== "ainode") throw new Error();
		exactKeys(value.target, ["kind", "conversationId", "nodeRunId"]);
		const node = idSchema.parse(value.target.nodeRunId);
		return {
			path: `${sessionPath(ctx)}/ai-nodes/${enc(node)}/messages`,
			payload: { input_content: inputContent },
			conversationId,
		};
	});
}
