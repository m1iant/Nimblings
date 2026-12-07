import { cancelReminderInTx, scheduleReminderInTx, type SessionDbHandle } from "../../storage";
import type { CancelReminderOutcome, CancelReminderToolCapabilities, ScheduleReminderOutcome, ScheduleReminderToolCapabilities } from "../../tools";
import { shellCallerIsNamedAgent } from "../operations/shellNotifyCaller";

/**
 * tool:captain.reminder_set (the reminder) for Captain and for a named Teammate outside any graph: accepts the reminder in one transaction (the two limits, the
 * reminder row and its notice source) and then lets the host arm its timer. The tool file holds the input rules; the facts and
 * limits are the storage owner's (reminder-fact-owner.ts).
 */
export function createCaptainReminderCapabilities(deps: {
	db: () => SessionDbHandle;
	/** The host's clock (the shared runtime clock of the context); defaults to the wall clock. */
	now?: () => string;
	/** Called after a reminder was accepted, to arm the timer. */
	afterScheduled?: () => void;
}): ScheduleReminderToolCapabilities {
	return {
		callerIsNamedAgent: (context) => shellCallerIsNamedAgent(deps.db(), context),
		schedule(input, context): ScheduleReminderOutcome {
			const db = deps.db();
			const turnId = context.provenance.turn_id;
			const turn = turnId
				? db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(turnId) as { conversation_id: string } | undefined
				: undefined;
			if (!turnId || !turn) throw new Error("reminder_set needs the Turn that made the call.");
			const now = deps.now?.() ?? context.now?.() ?? new Date().toISOString();
			const accept = (tx: Parameters<Parameters<SessionDbHandle["transaction"]>[0]>[0]) => scheduleReminderInTx(tx, {
				reminder_id: context.tool_invocation_id,
				conversation_id: turn.conversation_id,
				turn_id: turnId,
				note: input.note,
				delay_seconds: input.delay_seconds,
				now,
			});
			const outcome = db.transactionImmediate ? db.transactionImmediate(accept) : db.transaction(accept);
			if (outcome.kind === "flow_reserved") return { status: "refused", code: "reminder_not_allowed_during_flow",
				message: "A reminder (captain.reminder_set) is not available while this Teammate is bound to a Flow that has not ended: a direct chat then works in the foreground only. Finish your current reply without setting a reminder. Captain can set a reminder, or you can set one after the Flow has ended." };
			if (outcome.kind === "pending_limit") return { status: "pending_limit", pending: outcome.pending };
			if (outcome.kind === "chain_limit") return { status: "chain_limit", chain_count: outcome.chain_count };
			deps.afterScheduled?.();
			return {
				status: "scheduled",
				reminder_id: outcome.reminder_id,
				notice_id: outcome.notice_id,
				due_at: outcome.due_at,
				delay_seconds: input.delay_seconds,
				note: input.note,
				pending_count: outcome.pending_count,
				chain_count: outcome.chain_count,
			};
		},
	};
}

/**
 * tool:captain.reminder_cancel: cancels one pending reminder of the caller's own conversation, in one transaction that
 * writes the `cancelled` outcome (the outcome's key decides it against the timer). The timer is re-armed afterwards for whatever is
 * next. Nothing but that one reminder changes.
 */
export function createReminderCancelCapabilities(deps: { db: () => SessionDbHandle; now?: () => string; afterCancelled?: () => void }): CancelReminderToolCapabilities {
	return {
		callerIsNamedAgent: (context) => shellCallerIsNamedAgent(deps.db(), context),
		cancel(input, context): CancelReminderOutcome {
			const db = deps.db();
			const turnId = context.provenance.turn_id;
			const turn = turnId ? db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(turnId) as { conversation_id: string } | undefined : undefined;
			if (!turnId || !turn) throw new Error("reminder_cancel needs the Turn that made the call.");
			const at = deps.now?.() ?? context.now?.() ?? new Date().toISOString();
			const run = (tx: Parameters<Parameters<SessionDbHandle["transaction"]>[0]>[0]) => cancelReminderInTx(tx, { reminder_id: input.reminder_id, conversation_id: turn.conversation_id, turn_id: turnId, at });
			const result = db.transactionImmediate ? db.transactionImmediate(run) : db.transaction(run);
			switch (result.kind) {
				case "cancelled":
					deps.afterCancelled?.();
					return { status: "cancelled", reminder_id: result.reminder_id, due_at: result.due_at, note: result.note, pending_count: result.pending_count };
				case "already_cancelled":
				case "already_fired":
					return { status: result.kind, reminder_id: result.reminder_id };
				case "not_yours":
					return { status: "refused", code: "reminder_not_yours", message: `Reminder ${input.reminder_id} belongs to another conversation: you can cancel only a reminder you set.` };
				default:
					return { status: "refused", code: "reminder_not_found", message: `No reminder ${input.reminder_id} in this Session. Pass the reminder_id captain.reminder_set returned.` };
			}
		},
	};
}
