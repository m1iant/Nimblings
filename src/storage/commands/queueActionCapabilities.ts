import type { QueueManagementRequest } from "../../core";
import { readCommandQueueStateSync, readQueueScopeOwnerSync } from "./commandQueueState";
import { assertCommandAdmissionInTx, assertConversationInterruptAdmissionInTx, CommandAdmissionRejectedError } from "./commandStore";
import { assertQueueManagementAdmissionInTx } from "./queueManagementFactOwner";
import { assertQueueGuideAdmissionInTx, assertTurnSteerActionAdmissionInTx } from "../conversations/turnSteerFactOwner";
import { assertQueueRunNowAdmissionInTx } from "../conversations/turnInterruptFactOwner";
import type { SessionDbHandle, StorageReader } from "../types";
import { isConversationCommandOwnerSync } from "../conversations/conversationCommandAuthority";

export type QueueActionSelection = {
	conversation_id: string;
	expected_turn_id: string | null;
	expected_node_run_id: string | null;
	expected_snapshot_event_seq: number;
	target_command_id: string;
	expected_input_item_id: string;
	before_command_id: string;
	steer_command_id: string;
};
export type QueueAction = "send" | "guide" | "retarget_as_queue" | "hold" | "release" | "move" | "edit" | "clear" | "run_now" | "interrupt";
export type QueueActionDecision = { available: true } | { available: false; reason: string };
export type QueueActionCapabilities = { queue_scope: string; snapshot_event_seq: number; actions: Record<QueueAction, QueueActionDecision> };

/** Advisory snapshot only. The actual writer rechecks the same pure admission at its transaction boundary.
 * Payload validity/content publication and HTTP authority remain the owning input endpoint's responsibility.
 */
export function readQueueActionCapabilitiesSync(db: StorageReader, selection: QueueActionSelection,
	runtime: { modelBackedRuntime: boolean; runtimeAvailable: boolean }): QueueActionCapabilities {
	const scope = `conversation:${selection.conversation_id}`;
	const base = { client_command_id: "capability", conversation_id: selection.conversation_id };
	const queue = { client_command_id: base.client_command_id, queue_scope: scope, expected_snapshot_event_seq: selection.expected_snapshot_event_seq };
	const owner = readQueueScopeOwnerSync(db, scope);
	const decide = (read: () => unknown): QueueActionDecision => {
		try { read(); return { available: true }; }
		catch (error) { if (error instanceof CommandAdmissionRejectedError) return { available: false, reason: error.code }; throw error; }
	};
	const manage = (commandType: QueueManagementRequest["command_type"]) => decide(() => assertQueueManagementAdmissionInTx(db, {
		...queue, command_type: commandType,
		...(commandType === "queue.item.move" || commandType === "queue.item.edit" ? { target_command_id: selection.target_command_id } : {}),
		...(commandType === "queue.item.move" ? { before_command_id: selection.before_command_id } : {}),
		...(commandType === "queue.item.edit" ? { input_content: { parts: [{ type: "text", text: "Queue edit" }] } } : {}),
	} as QueueManagementRequest));
	return {
		queue_scope: scope, snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq,
		actions: {
			send: decide(() => assertCommandAdmissionInTx(db, { ...base, command_type: owner?.kind === "captain" ? "captain.send_message" : "ainode.send_message", input: { text: "Queue input" } })),
			guide: decide(() => {
				const admission = assertQueueGuideAdmissionInTx(db, { ...queue, target_command_id: selection.target_command_id,
					expected_input_item_id: selection.expected_input_item_id, expected_turn_id: selection.expected_turn_id! }, runtime);
				if (!owner?.actor_id || !isConversationCommandOwnerSync(db, selection.conversation_id, owner.actor_id))
					throw new CommandAdmissionRejectedError("steer_not_authorized", "Guide requires the exact Conversation owner.");
				return admission;
			}),
			retarget_as_queue: decide(() => assertTurnSteerActionAdmissionInTx(db, { ...base, command_type: "steer.retarget_as_queue", steer_command_id: selection.steer_command_id })),
			hold: manage("queue.hold"), release: manage("queue.release"), move: manage("queue.item.move"), edit: manage("queue.item.edit"), clear: manage("queue.clear"),
			run_now: decide(() => assertQueueRunNowAdmissionInTx(db, { ...queue, target_command_id: selection.target_command_id, expected_turn_id: selection.expected_turn_id,
				...(selection.expected_node_run_id !== null ? { expected_node_run_id: selection.expected_node_run_id } : {}) }, runtime)),
			interrupt: decide(() => { const request = { ...base, command_type: "conversation.interrupt" as const, expected_turn_id: selection.expected_turn_id ?? undefined };
				assertCommandAdmissionInTx(db, request); return assertConversationInterruptAdmissionInTx(db, request); }),
		},
	};
}
