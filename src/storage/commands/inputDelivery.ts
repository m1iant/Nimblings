import { cancelQueuedCommandInTx, readCommandByClientIdSync } from "./commandStore";
import type { CommandRecord } from "./commandTypes";
import { notifyCommandProgress } from "./commandProgressSignal";
import { parseEventDraft } from "../eventWriter";
import { readInputDeliveryFenceSync } from "./inputDeliveryFence";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";

export type InputDeliveryState =
	| { status: "found"; command: CommandRecord }
	| { status: "not_found"; snapshot_event_seq: number }
	| { status: "cancelled"; snapshot_event_seq: number; command_id?: string }
	| { status: "conflict" }
	| { status: "conversation_not_found" };

function snapshot(tx: StorageReader): number {
	return (tx.sqlite.prepare("SELECT COALESCE(MAX(event_seq),0) AS seq FROM events").get() as {seq:number}).seq;
}

/** A missing receipt is a snapshot, never proof that an in-flight POST cannot arrive. */
export function readInputDeliverySync(tx: StorageReader, conversationId: string, clientCommandId: string): InputDeliveryState {
	if (!tx.sqlite.prepare("SELECT conversation_id FROM conversations WHERE conversation_id=?").get(conversationId))
		return {status:"conversation_not_found"};
	const command = readCommandByClientIdSync(tx, clientCommandId);
	if (command) {
		// A message sent while Captain's own questionnaire waited became its answer; it was delivered to this conversation.
		if (command.command_type === "input.answer" && command.target_input_request_id &&
			inputRequestConversation(tx, command.target_input_request_id) === conversationId)
			return {status:"found", command};
		if (command.target_conversation_id !== conversationId ||
			(command.command_type !== "captain.send_message" &&
				command.command_type !== "ainode.send_message" &&
				command.command_type !== "turn.steer" &&
				command.command_type !== "turn.interrupt_and_run"))
			return {status:"conflict"};
		return {status:"found", command};
	}
	const fence = readInputDeliveryFenceSync(tx, clientCommandId);
	if (fence && fence.conversation_id !== conversationId) return {status:"conflict"};
	return {status:fence ? "cancelled" : "not_found", snapshot_event_seq:snapshot(tx)};
}

/** The conversation whose Turn asked this question through a model tool call. */
function inputRequestConversation(tx: StorageReader, inputRequestId: string): string | undefined {
	return (tx.sqlite.prepare(`
		SELECT turn_row.conversation_id FROM tool_invocations tool
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		WHERE tool.tool_invocation_id=?
	`).get(inputRequestId) as { conversation_id: string } | null | undefined)?.conversation_id;
}

/** Serializes with admission. Never cancels an already applied Turn or rewrites its input. */
export function cancelInputDelivery(db: SessionDbHandle, conversationId: string, clientCommandId: string): InputDeliveryState {
	if (!db.transactionImmediate) throw new Error("Input delivery cancellation requires BEGIN IMMEDIATE.");
	const result = db.transactionImmediate((tx): InputDeliveryState => {
		const state = readInputDeliverySync(tx, conversationId, clientCommandId);
		if (state.status === "found") {
			const command = state.command;
			if (command.status === "queued" && command.command_type !== "turn.interrupt_and_run") cancelQueuedCommandInTx(tx, command.command_id);
			else if (command.status !== "cancelled") return state;
			return {status:"cancelled", command_id:command.command_id, snapshot_event_seq:snapshot(tx)};
		}
		if (state.status !== "not_found") return state;
		const event = parseEventDraft({event_type:"conversation.input_delivery_cancelled", subject_kind:"conversation", subject_id:conversationId, payload:{client_command_id:clientCommandId}});
		const row = tx.sqlite.prepare("INSERT INTO events(event_type, occurred_at, subject_kind, subject_id, payload_json) VALUES(?,?,?,?,?)")
			.run(event.event_type, event.occurred_at, event.subject_kind, event.subject_id, stableJson(event.payload));
		return {status:"cancelled", snapshot_event_seq:Number(row.lastInsertRowid)};
	});
	if (result.status === "cancelled") notifyCommandProgress(db);
	return result;
}
