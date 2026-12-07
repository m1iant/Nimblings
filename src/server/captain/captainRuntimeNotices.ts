import { deliverNoticesAndKick } from "../runtime/noticeDelivery";
import { deliverTeammateAgentSpawnNotices, deliverCaptainSpawnNotices, deliverTeammateRuntimeNotices, deliverCaptainRuntimeNotices, isSessionRuntimeClosingYield } from "../../execution";
import type { AppServerContext } from "../bootstrap/contextTypes";

/**
 * The end of a background Shell command Captain started, whose Captain Turn has already ended, reaches Captain as a
 * queued notice Turn. The ordinary Captain FIFO owns it: it starts when Captain is idle, waits behind earlier Turns and obeys
 * Pause and Queue Hold. Every scan batches all currently due commands, reminders and background Agent results for one
 * conversation; each source records its own delivery against that input. This runs
 * whenever such a command ends, after every Captain Turn and at startup.
 */
export function deliverCaptainRuntimeNoticesAndKick(context: AppServerContext): void {
	deliverNoticesAndKick(context, {
		deliver: deliverCaptainRuntimeNotices,
		deliveryFailure: "[nimblings] Runtime notice for Captain failed:",
		wake: (conversations) => kickCaptainNoticeQueue(context, conversations, "[nimblings] Captain queue did not start the runtime notice:"),
	});
}

/**
 * The same for a named Teammate outside any graph node that started a background Shell command: when its
 * Turn has ended, the end becomes a queued notice input in the Teammate's own conversation queue (the one user chat uses),
 * which the Agent runtime starts when the Teammate is idle, after the work accepted before it, and which waits under Pause
 * and Queue Hold. A Teammate that has used its 24 notice Turns gets none until a real input starts a new count. Runs
 * wherever the Captain scan runs, whenever a command with a notice source ends, and whenever a Teammate Turn ends.
 */
export function deliverTeammateRuntimeNoticesAndKick(context: AppServerContext): void {
	deliverNoticesAndKick(context, {
		deliver: deliverTeammateRuntimeNotices,
		deliveryFailure: "[nimblings] Runtime notice for a Teammate failed:",
		wake: (conversations) => kickTeammateNoticeQueue(context, conversations, "[nimblings] Teammate queue did not start the runtime notice:"),
	});
}

/**
 * A background spawn's result whose Captain Turn has already ended reaches Captain as a queued notice Turn. The
 * ordinary Captain FIFO owns it: it starts when Captain is idle, waits behind earlier Turns and obeys Pause and
 * Queue Hold. This entrypoint uses the same mixed-source scan as command and reminder delivery, so this runs
 * whenever a background child ends, after every Captain Turn and at startup.
 */
export function deliverCaptainSpawnNoticesAndKick(context: AppServerContext): void {
	deliverNoticesAndKick(context, {
		deliver: deliverCaptainSpawnNotices,
		deliveryFailure: "[nimblings] Agent spawn notice for Captain failed:",
		wake: (conversations) => kickCaptainNoticeQueue(context, conversations, "[nimblings] Captain queue did not start the Agent spawn notice:"),
	});
}

/**
 * The same for a named Teammate that started a background Nimbling: when its Turn has ended, the result becomes a queued
 * notice input in the Teammate's own conversation queue (the one user chat uses), which the Agent runtime starts when
 * the Teammate is idle, after the work accepted before it, and which waits under Pause and Queue Hold. A Teammate that
 * has used its 24 notice Turns gets none until a real input starts a new count. Runs wherever the Captain scan runs and
 * whenever a Teammate Turn ends.
 */
export function deliverTeammateAgentSpawnNoticesAndKick(context: AppServerContext): void {
	deliverNoticesAndKick(context, {
		deliver: deliverTeammateAgentSpawnNotices,
		deliveryFailure: "[nimblings] Agent spawn notice for a Teammate failed:",
		wake: (conversations) => kickTeammateNoticeQueue(context, conversations, "[nimblings] Teammate queue did not start the Agent spawn notice:"),
	});
}

/** Captain's and every Teammate's due Agent spawn notices. */
export function deliverAgentSpawnNoticesAndKick(context: AppServerContext): void {
	deliverCaptainSpawnNoticesAndKick(context);
	deliverTeammateAgentSpawnNoticesAndKick(context);
}

export function kickCaptainNoticeQueue(context: AppServerContext, conversations: Iterable<string>, failureMessage: string): void {
	for (const conversationId of conversations) {
		// Never awaited: this may run inside a Captain Turn, and the queue drains one Turn at a time.
		void Promise.resolve(context.captainInteractionService?.kickCaptainQueue?.(conversationId)).catch((error: unknown) => {
			// Session close: the notice fact is stored and stays queued, only the new model Turn is not started. Expected, not a failure.
			if (isSessionRuntimeClosingYield(error)) return;
			console.error(failureMessage, error);
		});
	}
}

function kickTeammateNoticeQueue(context: AppServerContext, conversations: readonly string[], failureMessage: string): void {
	if (conversations.length === 0) return;
	// Never awaited: this may run inside a Turn's own end, and the runtime drains one Turn of a Teammate at a time.
	void Promise.resolve(context.agentRuntime?.drainReadyTurns()).catch((error: unknown) => {
		if (isSessionRuntimeClosingYield(error)) return;
		console.error(failureMessage, error);
	});
}
