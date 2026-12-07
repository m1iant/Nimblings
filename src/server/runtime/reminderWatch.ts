import { notifyAgentSpawnNoticeReady, readNextReminderDueAtSync, recordDueRemindersFiredSync } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { deliverTeammateRuntimeNoticesAndKick, deliverCaptainRuntimeNoticesAndKick } from "../captain/captainRuntimeNotices";
import { publishConversationTargetUpdated } from "../live/publish";

/**
 * The one timer of the scheduled reminders (reminders) of Captain and of named Teammates. It is armed for the earliest reminder that has no
 * outcome; when its time has come the reminder gets its `fired` outcome in one transaction (from then on nothing looks at the clock
 * again), and after that commit the shared notice signal runs: a Captain waiting on graph.run reads it again, a reminder whose
 * Turn has already ended is queued for Captain, and one whose Turn is still running is read before that Turn's next request.
 * Nothing here calls a model. The due time is in the database, so a restart arms the timer again from there (startup calls
 * checkCaptainReminders). `context.now` is the clock; tests move it and call checkCaptainReminders.
 */

type WatchState = { closed: boolean; timer?: ReturnType<typeof setTimeout> };
const states = new WeakMap<AppServerContext, WatchState>();

function state(context: AppServerContext): WatchState {
	let current = states.get(context);
	if (!current) { current = { closed: false }; states.set(context, current); }
	return current;
}

/** Fires every due reminder, signals Captain for them, and arms the timer for the next one. Safe to call at any time and repeatedly. */
export function checkCaptainReminders(context: AppServerContext): string[] {
	const watch = state(context);
	if (watch.closed) return [];
	let fired: string[] = [];
	try {
		// Nothing waiting (the usual case after every Captain Turn): look at no clock and write nothing.
		// This is also the Kill case: while a Kill has no complete step the read is empty, so a timer armed earlier is dropped here and not re-armed.
		// It is not disposeCaptainReminderWatch: the watcher stays usable and the cleanup's own check after the completion arms it again.
		if (readNextReminderDueAtSync(context.db) === undefined) {
			if (watch.timer) { clearTimeout(watch.timer); watch.timer = undefined; }
			return [];
		}
		fired = recordDueRemindersFiredSync(context.db, context.now?.());
	} catch (error) {
		// The Session closed under a pending timer: nothing left to watch.
		if (error instanceof Error && /database is closed/iu.test(error.message)) { disposeCaptainReminderWatch(context); return []; }
		console.error("[nimblings] Recording a due reminder failed:", error);
	}
	if (fired.length > 0) {
		// A held reminder opens no Turn, but its committed fired fact still changes
		// the shared Background rows and composer summary on the open page.
		const conversations = context.db.sqlite.prepare(`SELECT DISTINCT conversation_id FROM reminders WHERE reminder_id IN (${fired.map(() => "?").join(",")})`).all(...fired) as Array<{ conversation_id: string }>;
		for (const { conversation_id: conversationId } of conversations) publishConversationTargetUpdated(context, { conversationId: conversationId, serverMessageId: `reminder_fired_${fired[0]}_${conversationId}`, sentAt: context.now?.() });
		// After the commit: a Captain waiting on graph.run reads the fact again, and a Captain whose Turn ended is told by a notice Turn.
		notifyAgentSpawnNoticeReady(context.db);
		deliverCaptainRuntimeNoticesAndKick(context);
		// A reminder a named Teammate set goes to that Teammate's own conversation.
		deliverTeammateRuntimeNoticesAndKick(context);
	}
	arm(context, watch);
	return fired;
}

function arm(context: AppServerContext, watch: WatchState): void {
	if (watch.closed) return;
	if (watch.timer) { clearTimeout(watch.timer); watch.timer = undefined; }
	let dueAt: string | undefined;
	try { dueAt = readNextReminderDueAtSync(context.db); } catch { return; }
	if (!dueAt) return;
	const nowMs = Date.parse(context.now?.() ?? new Date().toISOString());
	// setTimeout cannot wait longer than a signed 32-bit number of milliseconds (a reminder is at most seven days away).
	const delay = Math.min(Math.max(Date.parse(dueAt) - nowMs, 0), 2 ** 31 - 1);
	watch.timer = setTimeout(() => {
		watch.timer = undefined;
		checkCaptainReminders(context);
	}, delay);
	(watch.timer as { unref?: () => void }).unref?.();
}

/** Whether the timer is armed now (the startup self-check reads it; nothing else needs it). */
export function isCaptainReminderTimerArmed(context: AppServerContext): boolean {
	const watch = states.get(context);
	return watch !== undefined && !watch.closed && watch.timer !== undefined;
}

/** Host disposal stops the timer; the next startup arms it again from the database. */
export function disposeCaptainReminderWatch(context: AppServerContext): void {
	const watch = state(context);
	watch.closed = true;
	if (watch.timer) clearTimeout(watch.timer);
	watch.timer = undefined;
}
