import { readNoticeReceiverFacts } from "../sessions/runtimeCallerFacts";
import { noticeReceiverKind } from "../sessions/runtimeAdmissionRules";
import { TEAMMATE_NOTICE_TURN_LIMIT, readTeammateNoticeTurnBudgetSync } from "../agents/teammateNoticeTurnBudget";
import { CommandAdmissionRejectedError, submitCommandOwned } from "../commands/commandStore";
import type { CommandRecord, SubmitCommandResult } from "../commands/commandTypes";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";

/**
 * The one way the runtime writes a notice as the next input of a conversation:
 * the result of a background Nimbling, the end of a background command, a reminder. The notice is an accepted queued input
 * of that conversation's own queue: Captain's notices are `captain.send_message`, a named Teammate's are `ainode.send_message`,
 * the queue the user's chat with the Teammate uses. So the notice starts when its conversation is idle, after the work
 * accepted before it, and waits under Pause and Queue Hold exactly like a user message.
 *
 * The caller's `afterAccepted` runs in the same transaction and must record the delivery that makes this input a notice
 * (its Item is then known as a notice from that persistent record, never from its text or id). A Teammate's notice is
 * refused once that Teammate has used its 24 notice Turns since the last real input: the result is `rejected` with code
 * `teammate_notice_turn_limit`, and nothing is written.
 */
export const TEAMMATE_NOTICE_TURN_LIMIT_CODE = "teammate_notice_turn_limit";

export type NoticeInputRequest = {
	conversation_id: string;
	client_command_id: string;
	text: string;
	now?: string;
	afterAccepted: (tx: StorageTransaction, command: CommandRecord) => void;
};

type OwnerKind = "captain" | "teammate";

function ownerKindOf(db: StorageReader, conversationId: string): OwnerKind {
	const kind = noticeReceiverKind(readNoticeReceiverFacts(db, conversationId));
	if (kind) return kind;
	throw new Error(`notice_input_unsupported_owner: conversation ${conversationId} is neither Captain's nor a named Teammate's open conversation.`);
}

export function submitNoticeInputOwned(db: SessionDbHandle, input: NoticeInputRequest): SubmitCommandResult {
	const owner = ownerKindOf(db, input.conversation_id);
	return submitCommandOwned(db, {
		client_command_id: input.client_command_id,
		command_type: owner === "captain" ? "captain.send_message" : "ainode.send_message",
		conversation_id: input.conversation_id,
		input: { text: input.text },
		...(input.now ? { now: input.now } : {}),
	}, {
		prepareRequest: (tx, request) => {
			// Decided in the transaction that would queue it, so two notices cannot both take the last place.
			if (owner === "teammate" && readTeammateNoticeTurnBudgetSync(tx, input.conversation_id).reached)
				throw new CommandAdmissionRejectedError(
					TEAMMATE_NOTICE_TURN_LIMIT_CODE,
					`This Teammate has used its ${TEAMMATE_NOTICE_TURN_LIMIT} notice Turns since the last message to it.`,
				);
			return request;
		},
		afterAccepted: input.afterAccepted,
	});
}
