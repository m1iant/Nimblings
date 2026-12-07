import type {
	SessionKillRetryRouteBody,
	SessionPageDTO,
	SessionStopPreviewDTO,
	SessionStopRouteBody,
} from "../../server";

type StopAction = NonNullable<SessionPageDTO["stop_actions"]>[number];

/** The words a Stop or Kill confirmation, a Kill's progress and the held-back notices use. All of it is read from AppServer DTOs. */

/** Shown on the Processes page, the Flow, the conversation and the left shell when a notice was delivered three times and never read. */
export const NOTICE_EXHAUSTED_TEXT = "This notice was delivered 3 times and never read";

/** The sentence with what it was about: "(the end of this command)", "(the Stop summary for this conversation)". */
export function exhaustedNoticeText(subject: string): string {
	return `${NOTICE_EXHAUSTED_TEXT} (${subject}), so nothing more will be sent.`;
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export type StopConfirmationView = {
	title: string;
	/** The one sentence that says what this button does and what it leaves alone. */
	summary: string;
	/** The numbers from the preview, one per line. */
	lines: string[];
	notes: string[];
	confirmLabel: string;
	/** Why Confirm cannot be pressed, when it cannot. */
	blocked?: string;
};

export function stopConfirmationView(preview: SessionStopPreviewDTO): StopConfirmationView {
	const kill = preview.kind === "kill";
	const lines: string[] = [];
	const { turns } = preview;
	const parts = [
		turns.captain ? `Captain ${turns.captain}` : "",
		turns.teammate ? `Teammate ${turns.teammate}` : "",
		turns.nimbling ? `Nimbling ${turns.nimbling}` : "",
		turns.node ? `Graph node ${turns.node}` : "",
		turns.other ? `Other ${turns.other}` : "",
	].filter(Boolean);
	lines.push(`Agent replies that will end: ${turns.total}${parts.length ? ` (${parts.join(", ")})` : ""}`);
	lines.push(`FlowRuns to cancel: ${preview.flow_run_ids.length}`);
	if (preview.recovery_flow_run_ids.length) lines.push(`Interrupted FlowRuns whose recovery is cancelled: ${preview.recovery_flow_run_ids.length}`);
	if (kill) {
		lines.push(`Background shells to kill: ${preview.background_shells}`);
		lines.push(`Reminders to remove: ${preview.reminders}`);
	} else {
		lines.push(`Background shells that keep running: ${preview.retained.background_shells}`);
		lines.push(`Reminders that keep running: ${preview.retained.reminders}`);
	}
	if (preview.held_queues.length) {
		const queued = preview.held_queues.reduce((sum, queue) => sum + queue.queued_count, 0);
		lines.push(`Queues that will wait for you: ${preview.held_queues.length} (${plural(queued, "queued input")})`);
	}
	if (preview.queued_notices) lines.push(`Queued notices the summary takes over: ${preview.queued_notices}`);
	const notes: string[] = [];
	if (preview.session_paused) notes.push("Session stays paused.");
	if (preview.numbers_may_differ) notes.push("These numbers may differ a little when you confirm; the result will say what was done.");
	return {
		title: kill ? "Kill everything?" : "Stop everything?",
		summary: kill
			? "Kill stops every agent's current reply and cancels the FlowRun, and also kills background shells and removes all reminders."
			: "Stop stops every agent's current reply and cancels the FlowRun; background shells and reminders keep running.",
		lines,
		notes,
		confirmLabel: kill ? "Kill" : "Stop",
		...(preview.kill_in_progress
				? { blocked: preview.kill_stalled
					? "An earlier Kill stopped before it finished and nothing is running it. Use Retry on its card in the left shell first."
					: "A Kill is still running. Wait for it to finish." }
				: {}),
	};
}

export type KillStepView = {
	key: string;
	label: string;
	result: string;
	tone: "done" | "failed" | "unknown";
	/** The step failed or was unknown and the user (or the host) has since confirmed the command ended: kept as history, no longer open. */
	confirmed: boolean;
};
export type KillFailureView = {
	ref: string;
	reason: string;
	unknown: boolean;
	stepKey: string;
	/** The host holds the command, or it failed under this host: Retry can ask it again. */
	retryable: boolean;
	/** The way out is Confirm it has ended on the Processes page. */
	confirmable: boolean;
};
export type KillProgressView = {
	stopActionId: string;
	/** The Kill's cleanup is working on it now. */
	inProgress: boolean;
	/** The record is unfinished and no cleanup runs it (its writes kept failing): Retry resumes it. */
	stalled: boolean;
	headline: string;
	steps: KillStepView[];
	failures: KillFailureView[];
	/** Commands still open by the server's current standing of each step's newest attempt: a Retry that worked or a confirmation closes one, the Kill's own phase does not change. */
	unresolved: number;
	/** At least one open command the host can be asked about again (an unknown one or one no host owns any more cannot be retried). */
	canRetry: boolean;
	/** Running, or finished with something unresolved: the left shell keeps showing it. */
	needsAttention: boolean;
};

const FAILED_RESULTS = new Set(["failed"]);
const UNKNOWN_RESULTS = new Set(["unknown_after_restart"]);
type StepDto = StopAction["steps"][number];

function stepLabel(key: string): string {
	if (key.startsWith("turn:")) return `Agent reply ${key.slice(5)}`;
	if (key.startsWith("process:")) return `Command ${key.slice(8)}`;
	if (key === "reminders") return "Reminders";
	if (key === "complete") return "Cleanup finished";
	return key;
}

function failureReason(step: StepDto): string {
	const detail = step.detail;
	const record = detail && typeof detail === "object" && !Array.isArray(detail) ? (detail as Record<string, unknown>) : {};
	// Only a command the cleanup never asked says so; one it did ask keeps what the stop really did, with a note that its record failed to write.
	if (record.code === "cleanup_write_failed" && record.not_attempted === true)
		return "The cleanup did not try to stop this command, because a write failed first. Use Retry to ask it to stop.";
	const writeNote = record.write_failed === true ? " The result of this attempt could not be written down, so check the command on the Processes page." : "";
	if (UNKNOWN_RESULTS.has(step.result))
		return "The host restarted, so it is not known whether this command still runs. Check on the Processes page, then use Confirm it has ended.";
	if (!step.retryable && step.confirm_ended_available)
		return "No host holds this command any more (it was left by an earlier run of the host), so it cannot be stopped again. Check on the Processes page, then use Confirm it has ended.";
	// The host stopped it (or no longer holds it), but the record of its end could not be written: nothing says it still runs, only that this needs checking.
	if (record.code === "end_confirmation_not_written")
		return "The host stopped this command, but the record that it ended could not be written down. Check on the Processes page, then use Retry or Confirm it has ended.";
	if (typeof record.message === "string" && record.message && record.code !== "cleanup_write_failed") return record.message + writeNote;
	if (record.code === "shell_process_kill_failed") return `The command did not stop after two signals; the host still holds it.${writeNote}`;
	if (record.code === "shell_process_controller_unavailable") return "This host has no process controller, so the command could not be asked to stop.";
	return `The command could not be stopped.${writeNote}`;
}

/** The Kill's progress as the page shows it, or undefined for a Stop. Open or closed comes from the server's standing of each step, not from the Kill's phase. */
export function killProgressView(action: StopAction): KillProgressView | undefined {
	if (action.kind !== "kill") return undefined;
	const steps: KillStepView[] = [];
	const failures: KillFailureView[] = [];
	for (const step of action.steps) {
		const failed = FAILED_RESULTS.has(step.result);
		const unknown = UNKNOWN_RESULTS.has(step.result);
		const open = (failed || unknown) && !step.resolved;
		if (step.step_key !== "complete")
			steps.push({ key: step.step_key, label: stepLabel(step.step_key), result: step.result, tone: open ? (failed ? "failed" : "unknown") : "done", confirmed: (failed || unknown) && step.resolved });
		if (open && step.step_key.startsWith("process:"))
			failures.push({ ref: step.step_key.slice(8), reason: failureReason(step), unknown, stepKey: step.step_key, retryable: step.retryable, confirmable: step.confirm_ended_available });
	}
	const recorded = action.phase === "recorded";
	const stalled = recorded && action.cleanup_state === "stalled";
	const inProgress = recorded && !stalled;
	const unresolved = failures.length;
	return {
		stopActionId: action.stop_action_id,
		inProgress,
		stalled,
		headline: stalled ? "Kill stopped before it finished: nothing is running its cleanup. Use Retry to resume it." : inProgress ? "Kill is running…" : unresolved ? `Kill finished, but ${unresolved === 1 ? "1 item is" : `${unresolved} items are`} still unresolved` : "Kill finished",
		steps,
		failures,
		unresolved,
		canRetry: stalled || (!inProgress && failures.some((failure) => failure.retryable)),
		needsAttention: recorded || unresolved > 0,
	};
}

export type ExhaustedSummaryView = { stopActionId: string; kind: "stop" | "kill"; conversationId: string; text: string };

const summaryLabel = (kind: "stop" | "kill") => (kind === "kill" ? "Kill" : "Stop");

/** What a Stop or Kill still asks of the person, from the page's attention list (every action). The server sends the list whenever there is something to attend to; a page without one has nothing. */
export function stopAttention(page: Pick<SessionPageDTO, "stop_attention" | "held_queues"> | undefined): {
	kills: KillProgressView[];
	heldQueueScopes: string[];
	exhausted: ExhaustedSummaryView[];
} {
	const attention = page?.stop_attention;
	const heldQueueScopes = page?.held_queues?.filter(fact => ["stop", "kill", "reopen"].includes(fact.hold.reason?.kind ?? "")).map(fact => fact.queue_scope) ?? attention?.held_queue_scopes ?? [];
	if (!attention) return { kills: [], heldQueueScopes, exhausted: [] };
	const kills = attention.kills.map(killProgressView).filter((view): view is KillProgressView => Boolean(view?.needsAttention));
	const exhausted = attention.exhausted_summaries.map((item) => ({
		stopActionId: item.stop_action_id,
		kind: item.kind,
		conversationId: item.conversation_id,
		text: exhaustedNoticeText(`the ${summaryLabel(item.kind)} summary for conversation ${item.conversation_id}`),
	}));
	return { kills, heldQueueScopes, exhausted };
}

/** The sentence for one conversation's own page when the summary meant for it was never read, or undefined. */
export function exhaustedSummaryFor(page: Pick<SessionPageDTO, "stop_attention" | "held_queues"> | undefined, conversationId: string): string | undefined {
	const found = stopAttention(page).exhausted.find((item) => item.conversationId === conversationId);
	return found ? exhaustedNoticeText(`the ${summaryLabel(found.kind)} summary for this conversation`) : undefined;
}

export function noticesAwaitingText(total: number): string {
	return `${plural(total, "result")} waiting`;
}

export type StopResultText = { tone: "ok" | "error"; text: string };

export function describeStopResult(body: SessionStopRouteBody): StopResultText {
	switch (body.status) {
		case "applied":
			if (body.kind === "stop") return { tone: "ok", text: "Stop applied." };
			return body.cleanup === "not_started"
				? { tone: "error", text: "Kill recorded, but this host did not start the cleanup." }
				: { tone: "ok", text: "Kill started. Cleanup is running." };
		case "already_applied":
			return { tone: "ok", text: `This ${body.kind === "kill" ? "Kill" : "Stop"} was already applied.` };
		case "nothing_to_stop":
			return { tone: "ok", text: "Nothing to stop." };
		case "nothing_to_kill":
			return { tone: "ok", text: "Nothing to kill." };
		case "session_kill_in_progress":
			return { tone: "error", text: "A Kill is still running. Wait for it to finish." };
		case "command_conflict":
			return { tone: "error", text: "That request id was already used for a different action." };
		case "failed":
		case "invalid_request":
			return { tone: "error", text: body.message };
		case "not_found":
			return { tone: "error", text: "This Session was not found." };
	}
}

export function describeKillRetryResult(body: SessionKillRetryRouteBody): StopResultText {
	switch (body.status) {
		case "retry_started": {
			const retried = body.retried > 0 ? `Retried ${plural(body.retried, "command")}; ` : "";
			switch (body.outcome) {
				case "completed":
					return { tone: "ok", text: body.retried > 0 ? `${retried}the Kill's cleanup is finished.` : "The Kill's cleanup is finished." };
				case "still_stalled":
					return { tone: "error", text: `${retried ? `${retried.slice(0, -2)}. ` : ""}The Kill's cleanup is still stuck: its progress could not be written. Retry again once the problem (a full disk, a locked file) is gone.` };
				case "still_failed":
					return { tone: "error", text: `${retried}${plural(body.unresolved, "item")} ${body.unresolved === 1 ? "is" : "are"} still unresolved.` };
				case "still_running":
					return { tone: "ok", text: "The Kill's cleanup is still running." };
				case "nothing_to_retry":
					return { tone: "ok", text: "Nothing to retry." };
			}
		}
		case "failed":
		case "invalid_request":
			return { tone: "error", text: body.message };
		case "not_found":
			return { tone: "error", text: "This Kill was not found." };
	}
}
