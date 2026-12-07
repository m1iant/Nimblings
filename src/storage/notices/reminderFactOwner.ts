import { REMINDER_NOTICE_ID_SQL, captainScheduledReminderNoticeId } from "../../core";
import { readLastRealInputSync } from "../conversations/conversationInputBudget";
import { noticeHasCountingDeliverySql, noticeUnderDeliveryLimitSql, RUNTIME_NOTICE_DELIVERIES } from "./noticeDeliveryOwedSql";
import { KILL_IN_PROGRESS_SQL } from "../sessions/sessionStopDeferral";
import { noticeCarrierCountsSql } from "../sqlite/schema/schemaNoticeCarrier";
import type { SessionDbHandle, StorageTransaction } from "../types";
import { nowIso } from "../utils";
import { readReminderSetFlowRunBlockSync } from "./reminderFlowPolicy";

/**
 * Facts of the reminders Captain scheduled for itself with tool:captain.reminder_set. A reminder is
 * also a source of the shared Captain runtime notices (captainRuntimeNoticeFactOwner.ts), whose "it came due" fact is the
 * `fired` outcome written here: once committed, nothing looks at the clock again. Delivery goes through the notice owner,
 * never from here. This file imports no other owner, so the Stop path can call it.
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

/** Reminders without an outcome that one Captain conversation may hold at once. */
export const REMINDER_MAX_PENDING_COUNT = 3;
/** Reminders, not cancelled, accepted since the last real input to Captain (see conversation-input-budget.ts). */
export const REMINDER_MAX_CHAIN_COUNT = 24;

type ScheduleReminderInput = {
	/** The tool:captain.reminder_set ToolInvocation: it is the reminder's id. */
	reminder_id: string;
	conversation_id: string;
	turn_id: string;
	note: string;
	delay_seconds: number;
	now: string;
};

type PendingReminderSummary = { reminder_id: string; due_at: string; note: string };

type ScheduleReminderResult =
	| { kind: "scheduled"; reminder_id: string; notice_id: string; due_at: string; pending_count: number; chain_count: number }
	| { kind: "pending_limit"; pending: PendingReminderSummary[] }
	| { kind: "chain_limit"; chain_count: number }
	| { kind: "flow_reserved"; flow_run_id: string; flow_status: string };

/**
 * Accepts one reminder: checks the two limits and writes the reminder in one transaction, so two calls never read the same count.
 * The reminder is its own notice source: its notice id is derived from it (runtime-notice-sources.ts).
 */
export function scheduleReminderInTx(tx: StorageTransaction, input: ScheduleReminderInput): ScheduleReminderResult {
	const flowRun = readReminderSetFlowRunBlockSync(tx, input.conversation_id);
	if (flowRun) return { kind: "flow_reserved", ...flowRun };
	const pending = readPendingRemindersInTx(tx, input.conversation_id);
	if (pending.length >= REMINDER_MAX_PENDING_COUNT) return { kind: "pending_limit", pending };
	const chain = readReminderChainCountSync(tx, input.conversation_id);
	if (chain >= REMINDER_MAX_CHAIN_COUNT) return { kind: "chain_limit", chain_count: chain };
	const dueAt = new Date(Date.parse(input.now) + input.delay_seconds * 1000).toISOString();
	const noticeId = captainScheduledReminderNoticeId(input.reminder_id);
	tx.sqlite.prepare(`
		INSERT INTO reminders (reminder_id, conversation_id, created_turn_id, note, created_at, due_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`).run(input.reminder_id, input.conversation_id, input.turn_id, input.note, input.now, dueAt);
	return { kind: "scheduled", reminder_id: input.reminder_id, notice_id: noticeId, due_at: dueAt, pending_count: pending.length + 1, chain_count: chain + 1 };
}

type CancelReminderResult =
	| { kind: "cancelled"; reminder_id: string; due_at: string; note: string; pending_count: number }
	| { kind: "already_cancelled"; reminder_id: string }
	/** Its time came first (it has a `fired` outcome): nothing is written. */
	| { kind: "already_fired"; reminder_id: string }
	| { kind: "not_found" }
	/** The reminder belongs to another Conversation. */
	| { kind: "not_yours" };

/**
 * Cancels one pending reminder of the caller's own Conversation: writes its one `cancelled` outcome naming the Turn that
 * asked (the table's trigger requires a Turn of the reminder's own Conversation). `UPDATE ... WHERE outcome IS NULL` is the whole decision against
 * the timer and a Kill: one changed row wins, and the other finds an outcome and writes nothing. A cancelled reminder leaves the pending
 * count and the chain count, and is never delivered. Nothing else (another reminder, a command, a spawn) is touched.
 */
export function cancelReminderInTx(tx: StorageTransaction, input: { reminder_id: string; conversation_id: string; turn_id: string; at: string }): CancelReminderResult {
	const reminder = tx.sqlite.prepare("SELECT reminder_id, conversation_id, due_at, note FROM reminders WHERE reminder_id=?")
		.get(input.reminder_id) as { reminder_id: string; conversation_id: string; due_at: string; note: string } | null | undefined;
	if (!reminder) return { kind: "not_found" };
	if (reminder.conversation_id !== input.conversation_id) return { kind: "not_yours" };
	const won = tx.sqlite.prepare("UPDATE reminders SET outcome='cancelled', outcome_at=?, cancelled_by_turn_id=? WHERE reminder_id=? AND outcome IS NULL")
		.run(input.at, input.turn_id, input.reminder_id).changes === 1;
	if (!won) {
		const decided = tx.sqlite.prepare("SELECT outcome FROM reminders WHERE reminder_id=?").get(input.reminder_id) as { outcome: string };
		return decided.outcome === "cancelled" ? { kind: "already_cancelled", reminder_id: input.reminder_id } : { kind: "already_fired", reminder_id: input.reminder_id };
	}
	return { kind: "cancelled", reminder_id: input.reminder_id, due_at: reminder.due_at, note: reminder.note, pending_count: readPendingRemindersInTx(tx, input.conversation_id).length };
}

function readPendingRemindersInTx(source: Source, conversationId: string): PendingReminderSummary[] {
	return source.sqlite.prepare(`
		SELECT reminder.reminder_id, reminder.due_at, reminder.note FROM reminders reminder
		WHERE reminder.conversation_id=?
		  AND reminder.outcome IS NULL
		ORDER BY reminder.due_at, reminder.reminder_id
	`).all(conversationId) as PendingReminderSummary[];
}

/**
 * Reminders of this Captain conversation accepted since its last real user input and not cancelled: due, delivered or still waiting all
 * count. A reminder belongs to the segment of the Turn that scheduled it: that Turn is the last real input's own or a later one, by
 * the Turns' order in the conversation (`turn_ordinal`), the position the Teammate's notice-Turn budget uses too. Never the clock,
 * and never where an Item was written: a message queued while a Turn ran has an older Item than what that Turn goes on to write.
 * Computed from the database every time, so a restart does not reset it.
 */
export function readReminderChainCountSync(source: Source, conversationId: string): number {
	// The same segment rule as the Teammate's notice Turns (conversation-input-budget.ts): the newest real input Captain began on, never a
	// queued message, a Guide, a questionnaire answer or a notice.
	const since = readLastRealInputSync(source, conversationId)?.turn_ordinal ?? 0;
	const row = source.sqlite.prepare(`
		SELECT COUNT(*) AS n FROM reminders reminder
		JOIN turns scheduler ON scheduler.turn_id=reminder.created_turn_id
		WHERE reminder.conversation_id=? AND scheduler.turn_ordinal>=?
		  AND reminder.outcome IS NOT 'cancelled'
	`).get(conversationId, since) as { n: number };
	return row.n;
}

/**
 * Writes `fired` for every reminder whose time has come and that has no outcome yet, in one transaction. Safe to repeat:
 * a reminder with an outcome (fired or cancelled) is never written again. Returns the reminders it fired.
 */
export function recordDueRemindersFiredSync(db: SessionDbHandle, now: string = nowIso()): string[] {
	return db.transaction((tx) => {
		// While a Kill is under way nothing fires (the same condition keeps the timer unarmed, see readNextReminderDueAtSync): its cleanup removes the reminders and writes each outcome once (session-stop-fact-owner.ts).
		if (tx.sqlite.prepare(`SELECT 1 WHERE ${KILL_IN_PROGRESS_SQL}`).get()) return [];
		const due = tx.sqlite.prepare(`
			SELECT reminder.reminder_id FROM reminders reminder
			WHERE reminder.due_at<=?
			  AND reminder.outcome IS NULL
			ORDER BY reminder.due_at, reminder.reminder_id
		`).all(now) as Array<{ reminder_id: string }>;
		// One changed row means the timer won this reminder; a reminder decided meanwhile changes nothing and is not reported.
		return due.filter((row) => tx.sqlite.prepare("UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=? AND outcome IS NULL")
			.run(now, row.reminder_id).changes === 1).map((row) => row.reminder_id);
	});
}

/**
 * The earliest due time among reminders with no outcome that a timer may be armed for. While a Kill has no complete step it is
 * undefined: the Kill's cleanup decides those reminders, `recordDueRemindersFiredSync` fires nothing, and a timer armed for a past due
 * time would only repeat at 0 ms. A Kill that completed with failures has its complete step and no longer hides it.
 */
export function readNextReminderDueAtSync(source: Source): string | undefined {
	const row = source.sqlite.prepare(`
		SELECT MIN(reminder.due_at) AS due_at FROM reminders reminder
		WHERE reminder.outcome IS NULL
		  AND NOT (${KILL_IN_PROGRESS_SQL})
	`).get() as { due_at: string | null };
	return row.due_at ?? undefined;
}

type CaptainReminderForPage = {
	reminder_id: string;
	notice_id: string;
	note: string;
	created_at: string;
	due_at: string;
	delay_seconds: number;
	state: "pending" | "fired" | "delivered" | "cancelled";
	fired_at?: string;
	cancelled_at?: string;
	/** Who cancelled it, from the stored outcome: the Captain or Teammate Turn that asked, or a Kill. Absent when the outcome names neither. */
	cancelled_by?: { kind: "captain" } | { kind: "teammate"; teammate_id: string } | { kind: "kill" } | { kind: "user" };
	delivered_item_id?: string;
	delivered_at?: string;
	/** Sent three times and none of them reached the model: nothing more is sent. */
	delivery_exhausted?: true;
};

type ReminderPageRow = {
	reminder_id: string; note: string; created_at: string; due_at: string;
	outcome: "fired" | "cancelled" | null; recorded_at: string | null; cancelled_by_kind: string | null; cancelled_by_teammate_id: string | null; cancelled_by_stop_action_id: string | null; cancelled_by_command_id: string | null; delivery_id: number | null; delivered_item_id: string | null; delivered_at: string | null;
	delivery_exhausted: number;
};

function reminderPageSql(extraColumns = "", extraJoins = ""): string { return `
	SELECT ${extraColumns}reminder.reminder_id, reminder.note, reminder.created_at, reminder.due_at,
	       reminder.outcome AS outcome, reminder.outcome_at AS recorded_at, reminder.cancelled_by_command_id, reminder.cancelled_by_stop_action_id AS cancelled_by_stop_action_id,
	       canceller.actor_kind AS cancelled_by_kind, canceller.teammate_id AS cancelled_by_teammate_id,
	       delivery.delivery_id AS delivery_id, delivery.item_id AS delivered_item_id, delivery.created_at AS delivered_at,
	       (NOT ${noticeHasCountingDeliverySql(RUNTIME_NOTICE_DELIVERIES, REMINDER_NOTICE_ID_SQL("reminder.reminder_id"))}
	        AND NOT ${noticeUnderDeliveryLimitSql(RUNTIME_NOTICE_DELIVERIES, REMINDER_NOTICE_ID_SQL("reminder.reminder_id"))}) AS delivery_exhausted
	FROM reminders reminder
	LEFT JOIN turns canceller_turn ON canceller_turn.turn_id=reminder.cancelled_by_turn_id
	LEFT JOIN actors canceller ON canceller.actor_id=canceller_turn.actor_id
	LEFT JOIN captain_runtime_notice_deliveries delivery ON delivery.delivery_id=(
	  SELECT counted.delivery_id FROM captain_runtime_notice_deliveries counted
	  WHERE counted.notice_id=${REMINDER_NOTICE_ID_SQL("reminder.reminder_id")} AND ${noticeCarrierCountsSql("counted.item_id")}
	  ORDER BY counted.delivery_id DESC LIMIT 1)
	${extraJoins}
`; }
const REMINDER_PAGE_SQL = reminderPageSql();

function cancelledByOf(row: ReminderPageRow): { cancelled_by?: CaptainReminderForPage["cancelled_by"] } {
	if (row.cancelled_by_command_id) return { cancelled_by: { kind: "user" } };
	if (row.cancelled_by_stop_action_id) return { cancelled_by: { kind: "kill" } };
	if (row.cancelled_by_kind === "captain") return { cancelled_by: { kind: "captain" } };
	if (row.cancelled_by_kind === "teammate" && row.cancelled_by_teammate_id) return { cancelled_by: { kind: "teammate", teammate_id: row.cancelled_by_teammate_id } };
	return {};
}

function reminderForPage(row: ReminderPageRow): CaptainReminderForPage {
	return {
		reminder_id: row.reminder_id,
		notice_id: captainScheduledReminderNoticeId(row.reminder_id),
		note: row.note,
		created_at: row.created_at,
		due_at: row.due_at,
		delay_seconds: Math.round((Date.parse(row.due_at) - Date.parse(row.created_at)) / 1000),
		state: row.outcome === "cancelled" ? "cancelled" : row.delivery_id !== null ? "delivered" : row.outcome === "fired" ? "fired" : "pending",
		...(row.outcome === "fired" && row.recorded_at ? { fired_at: row.recorded_at } : {}),
		...(row.outcome === "cancelled" && row.recorded_at ? { cancelled_at: row.recorded_at } : {}),
		...(row.outcome === "cancelled" ? cancelledByOf(row) : {}),
		...(row.delivered_item_id ? { delivered_item_id: row.delivered_item_id, ...(row.delivered_at ? { delivered_at: row.delivered_at } : {}) } : {}),
		...(row.delivery_exhausted === 1 && row.outcome !== "cancelled" ? { delivery_exhausted: true as const } : {}),
	};
}

/** Every reminder of a Captain conversation with where it stands, for the page. */
export function readCaptainRemindersForPageSync(source: Source, conversationId: string): CaptainReminderForPage[] {
	return (source.sqlite.prepare(`${REMINDER_PAGE_SQL} WHERE reminder.conversation_id=? ORDER BY reminder.created_at, reminder.reminder_id`)
		.all(conversationId) as ReminderPageRow[]).map(reminderForPage);
}

/** All Session reminders, with machine ownership and the original setting call. */
export function readSessionRemindersForPageSync(source: Source) {
	const rows = source.sqlite.prepare(`${reminderPageSql("reminder.conversation_id, reminder.created_turn_id, actor.actor_kind, actor.teammate_id, tool.source_tool_call_item_id, ", `
		JOIN turns creator ON creator.turn_id=reminder.created_turn_id
		JOIN actors actor ON actor.actor_id=creator.actor_id
		JOIN tool_invocations tool ON tool.tool_invocation_id=reminder.reminder_id
	`)}
		ORDER BY reminder.created_at, reminder.reminder_id
	`).all() as Array<ReminderPageRow & { conversation_id: string; created_turn_id: string; actor_kind: "captain" | "teammate"; teammate_id: string | null; source_tool_call_item_id: string | null }>;
	return rows.map(row => ({
		...reminderForPage(row),
		owner: { kind: row.actor_kind, conversation_id: row.conversation_id, ...(row.teammate_id ? { teammate_id: row.teammate_id } : {}) },
		origin: { operation_id: row.reminder_id, turn_id: row.created_turn_id, conversation_id: row.conversation_id, ...(row.source_tool_call_item_id ? { item_id: row.source_tool_call_item_id } : {}) },
	}));
}

/** The reminder one reminder_set call made, if the call was accepted, for its row in the transcript. */
export function readCaptainReminderForToolSync(source: Source, reminderId: string): CaptainReminderForPage | undefined {
	const row = source.sqlite.prepare(`${REMINDER_PAGE_SQL} WHERE reminder.reminder_id=?`).get(reminderId) as ReminderPageRow | null | undefined;
	return row ? reminderForPage(row) : undefined;
}
