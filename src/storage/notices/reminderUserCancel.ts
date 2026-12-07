import { insertEventInTx } from "../eventInsert";
import type { SessionDbHandle } from "../types";
import { newStorageId, nowIso, sha256Hex, stableJson } from "../utils";

export type UserReminderCancelInput = {
	client_command_id: string;
	reminder_id: string;
	expected_conversation_id: string;
	now?: string;
};
export type UserReminderCancelResult = {
	kind: "cancelled" | "idempotent" | "conflict" | "already_fired" | "already_cancelled" | "not_found" | "not_yours";
	command_id?: string;
};

/** User cancellation is a real Command, never an invented model Turn or Kill.
 * The private queued phase permits the two deferred FKs to be filled atomically;
 * neither this row nor its outcome is visible until the final applied effect commits.
 */
export function cancelReminderAsUser(db: SessionDbHandle, input: UserReminderCancelInput): UserReminderCancelResult {
	if (!db.transactionImmediate) throw new Error("Reminder cancellation requires BEGIN IMMEDIATE");
	return db.transactionImmediate(tx => {
		const hash = sha256Hex(new TextEncoder().encode(stableJson({ command_type: "reminder.cancel", reminder_id: input.reminder_id, conversation_id: input.expected_conversation_id })));
		const existing = tx.sqlite.prepare("SELECT command_id,command_type,request_hash FROM commands WHERE client_command_id=?").get(input.client_command_id) as
			{ command_id: string; command_type: string; request_hash: string } | undefined;
		if (existing) return { kind: existing.command_type === "reminder.cancel" && existing.request_hash === hash ? "idempotent" : "conflict", command_id: existing.command_id };
		const reminder = tx.sqlite.prepare("SELECT conversation_id,outcome FROM reminders WHERE reminder_id=?").get(input.reminder_id) as
			{ conversation_id: string; outcome: string | null } | undefined;
		if (!reminder) return { kind: "not_found" };
		if (reminder.conversation_id !== input.expected_conversation_id) return { kind: "not_yours" };
		if (reminder.outcome) return { kind: reminder.outcome === "fired" ? "already_fired" : "already_cancelled" };
		const id = newStorageId("command"), at = input.now ?? nowIso(), scope = `reminder:${input.reminder_id}`;
		const sequence = (tx.sqlite.prepare("SELECT COALESCE(MAX(queue_seq),0)+1 n FROM commands WHERE queue_scope=?").get(scope) as {n:number}).n;
		tx.sqlite.prepare(`INSERT INTO commands(command_id,client_command_id,request_hash,command_type,queue_scope,queue_seq,
		 target_conversation_id,target_reminder_id,status,created_at,updated_at) VALUES(?,?,?,'reminder.cancel',?,?,?,?,'queued',?,?)`)
			.run(id,input.client_command_id,hash,scope,sequence,reminder.conversation_id,input.reminder_id,at,at);
		const changed = tx.sqlite.prepare("UPDATE reminders SET outcome='cancelled',outcome_at=?,cancelled_by_command_id=? WHERE reminder_id=? AND outcome IS NULL")
			.run(at,id,input.reminder_id).changes;
		if (changed !== 1) throw new Error("Reminder cancellation lost the write lock");
		tx.sqlite.prepare("UPDATE commands SET status='applied',updated_at=?,terminal_at=? WHERE command_id=?").run(at,at,id);
		insertEventInTx(tx, {event_type:"command.applied",subject_kind:"command",subject_id:id,occurred_at:at,payload:{command_type:"reminder.cancel"}});
		return {kind:"cancelled",command_id:id};
	});
}
