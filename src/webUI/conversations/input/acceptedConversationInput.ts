import type { ConversationItemDTO } from "../../../server";
import type { CommandResultDTO } from "../../../core";
import type { PendingSend } from "./pendingSendController";
import type { PendingSendReceipt } from "./pendingSendReceiptClient";

/** Display ownership only: accepted inputs never enter the delivery pump again. */
export type AcceptedConversationInput = {
	job: PendingSend;
	commandId?: string;
	itemId?: string;
	commandStatus?: "queued" | "applied" | "failed" | "cancelled";
};

export function acceptedConversationInput(
	job: PendingSend,
	result: CommandResultDTO | PendingSendReceipt,
): AcceptedConversationInput | undefined {
	if (job.cancelRequested || !["accepted", "completed", "already_applied"].includes(result.status)) return;
	if ("commandStatus" in result && result.commandStatus === "cancelled") return;
	if ("commandType" in result && result.commandType === "input.answer") return;
	// A Run now acknowledgement belongs to its control command, not to this input.
	if (
		"command_type" in result &&
		!["captain.send_message", "ainode.send_message", "captain_turn.submit"].includes(result.command_type) &&
		!(
			!job.runNowRequested &&
			job.target.kind !== "captain" &&
			(result.command_type === "turn.steer" || result.command_type === "turn.interrupt_and_run")
		)
	)
		return;
	const ref = "target_ref" in result ? result.target_ref
		: "result_ref" in result ? result.result_ref
			: "current_ref" in result ? result.current_ref : undefined;
	if (ref?.kind === "input_request") return;
	return {
		job,
		...("commandStatus" in result ? { commandStatus: result.commandStatus } : result.status === "completed" ? { commandStatus: "applied" as const } : {}),
		commandId: "commandId" in result ? result.commandId
			: "command_id" in result ? result.command_id
				: ref?.kind === "command" ? ref.command_id : undefined,
		itemId: ref?.kind === "message" ? ref.message_id : undefined,
	};
}

export function acceptedInputMatches(
	input: AcceptedConversationInput,
	identity: { clientCommandId?: string; commandId?: string; itemId?: string },
): boolean {
	return identity.clientCommandId === input.job.id ||
		(input.commandId !== undefined && identity.commandId === input.commandId) ||
		(input.itemId !== undefined && identity.itemId === input.itemId);
}

export function acceptedInputMatchesItem(input: AcceptedConversationInput, item: ConversationItemDTO): boolean {
	return item.conversation_id === input.job.target.conversationId && acceptedInputMatches(input, {
		clientCommandId: item.accepted_client_command_id,
		commandId: item.accepted_command_id,
		itemId: item.item_id,
	});
}
