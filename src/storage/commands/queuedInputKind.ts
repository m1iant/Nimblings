import type { CommandRecord } from "./commandTypes";
import type { StorageTransaction, StorageReader } from "../types";
import { isGraphAINodeActorConversationInTx } from "../flowRuns/aiNodeActorOwner";

/** A retarget keeps its own Command identity while using the actual input owner. */
export function queuedInputCommandType(
	tx: StorageReader,
	command: Pick<
		CommandRecord,
		"command_type" | "target_conversation_id"
	>,
): "captain.send_message" | "ainode.send_message" {
	if (
		command.command_type === "captain.send_message" ||
		command.command_type === "ainode.send_message"
	)
		return command.command_type;
	if (command.command_type !== "steer.retarget_as_queue")
		throw new Error("Command is not a queued input.");
	const row = tx.sqlite
		.prepare(
			"SELECT a.actor_kind,c.owner_discriminator FROM conversations c LEFT JOIN actors a ON a.actor_id=c.owner_actor_id WHERE c.conversation_id=?",
		)
		.get(command.target_conversation_id) as
		| { actor_kind: string | null; owner_discriminator: string | null }
		| undefined;
	if (row?.actor_kind === "captain") return "captain.send_message";
	if (
		row?.actor_kind === "teammate" || row?.actor_kind === "nimbling" ||
		row?.owner_discriminator === "actor_default_ai_node" ||
		isGraphAINodeActorConversationInTx(tx, command.target_conversation_id ?? "")
	)
		return "ainode.send_message";
	throw new Error("Retarget input owner is missing.");
}
