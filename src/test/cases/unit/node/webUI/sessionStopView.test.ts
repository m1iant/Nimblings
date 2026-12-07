import { describe, expect, it } from "vitest";

import {
	describeKillRetryResult,
	describeStopResult,
	exhaustedNoticeText,
	exhaustedSummaryFor,
	killProgressView,
	noticesAwaitingText,
	stopAttention,
	stopConfirmationView,
} from "../../../../../webUI/sessions/sessionStopView";
import { heldQueue, killAction, sessionPage, killPreview, step, stopAction, stopPreview } from "../../../../support/fixtures/webUI/sessionStopFixtures";

// The words and numbers of the Stop/Kill confirmation, the Kill progress and the
// held-back notices, all read from the AppServer DTOs.

describe("Stop confirmation content comes from the preview and says what is left running", () => {
	it("a Stop: its sentence, the numbers, what keeps running, the queues that wait and the summary", () => {
		const view = stopConfirmationView(stopPreview());
		expect(view.confirmLabel).toBe("Stop");
		expect(view.summary).toContain("stops every agent's current reply and cancels the FlowRun; background shells and reminders keep running");
		expect(view.lines).toContain("Agent replies that will end: 4 (Captain 1, Teammate 2, Nimbling 1)");
		expect(view.lines).toContain("FlowRuns to cancel: 1");
		expect(view.lines).toContain("Background shells that keep running: 2");
		expect(view.lines).toContain("Reminders that keep running: 1");
		expect(view.lines).toContain("Queues that will wait for you: 1 (2 queued inputs)");
		expect(view.lines).toContain("Queued notices the summary takes over: 1");
		expect(view.lines.join("\n")).not.toMatch(/to kill|to remove/);
		expect(view.notes).not.toContain("Session stays paused.");
		expect(view.blocked).toBeUndefined();
	});

	it("a Kill: its sentence and the shells and reminders it kills and removes", () => {
		const view = stopConfirmationView(killPreview());
		expect(view.confirmLabel).toBe("Kill");
		expect(view.summary).toContain("also kills background shells and removes all reminders");
		expect(view.lines).toContain("Background shells to kill: 3");
		expect(view.lines).toContain("Reminders to remove: 2");
		expect(view.lines.join("\n")).not.toContain("keep running");
	});

	it("says the Session stays paused when it is paused, and only then", () => {
		expect(stopConfirmationView(stopPreview({ session_paused: true })).notes).toContain("Session stays paused.");
		expect(stopConfirmationView(killPreview({ session_paused: true })).notes).toContain("Session stays paused.");
		expect(stopConfirmationView(killPreview({ session_paused: false })).notes).not.toContain("Session stays paused.");
	});

	it("blocks the confirm button while a Kill is still running, naming it", () => {
		const view = stopConfirmationView(stopPreview({ kill_in_progress: { stop_action_id: "kill_1", client_command_id: "c", requested_at: "2030-01-01T00:00:00.000Z" } }));
		expect(view.blocked).toBe("A Kill is still running. Wait for it to finish.");
	});

	it("writes singular and plural forms, leaves out zero parts, and warns that the numbers can differ", () => {
		const view = stopConfirmationView(stopPreview({
			turns: { captain: 0, teammate: 0, nimbling: 0, node: 1, other: 0, total: 1 }, held_queues: [{ queue_scope: "conversation:a", queued_count: 1 }],
			queued_notices: 0, recovery_flow_run_ids: ["flow_old"],
		}));
		expect(view.lines).toContain("Agent replies that will end: 1 (Graph node 1)");
		expect(view.lines).toContain("Queues that will wait for you: 1 (1 queued input)");
		expect(view.lines).toContain("Interrupted FlowRuns whose recovery is cancelled: 1");
		expect(view.lines.join("\n")).not.toContain("summary takes over");
		expect(view.notes.join(" ")).toContain("numbers may differ");
	});

	it("leaves out the queue line when no queue would be held", () => {
		expect(stopConfirmationView(stopPreview({ held_queues: [] })).lines.join("\n")).not.toContain("Queues that will wait");
	});
});

describe("Kill progress reads the newest attempt of every step", () => {
	it("a Kill under way lists what is done so far and offers no Retry", () => {
		const view = killProgressView(killAction({ steps: [step("turn:t1", "done"), step("process:p1", "done")] }));
		expect(view).toBeDefined();
		expect(view?.inProgress).toBe(true);
		expect(view?.headline).toBe("Kill is running…");
		expect(view?.steps.map((item) => [item.key, item.tone])).toEqual([["turn:t1", "done"], ["process:p1", "done"]]);
		expect(view?.failures).toEqual([]);
		expect(view?.canRetry).toBe(false);
		expect(view?.unresolved).toBe(0);
	});

	it("a failed command shows its ref and reason and can be retried; an unknown one points to Confirm it has ended", () => {
		const view = killProgressView(killAction({
			phase: "completed_with_failures",
			steps: [
				step("turn:t1", "done"),
				step("process:p2", "failed", { code: "shell_process_kill_failed", last_attempt: "kill_failed" }),
				step("process:p3", "unknown_after_restart", { reason: "host_restarted" }),
				step("reminders", "done", { cancelled: 1, already_decided: 0 }),
				step("complete", "completed_with_failures"),
			],
		}));
		expect(view?.inProgress).toBe(false);
		expect(view?.headline).toBe("Kill finished, but 2 items are still unresolved");
		expect(view?.unresolved).toBe(2);
		expect(view?.canRetry).toBe(true);
		expect(view?.failures).toHaveLength(2);
		expect(view?.failures[0]).toMatchObject({ ref: "p2", unknown: false });
		expect(view?.failures[0]?.reason).toContain("did not stop");
		expect(view?.failures[1]).toMatchObject({ ref: "p3", unknown: true });
		expect(view?.failures[1]?.reason).toContain("Confirm it has ended");
		expect(view?.failures[1]?.reason).toContain("Processes");
	});

	it("shows a controller's own message as the reason", () => {
		const view = killProgressView(killAction({
			phase: "completed_with_failures",
			steps: [step("process:p9", "failed", { code: "shell_process_controller_unavailable", message: "This host has no process controller." }), step("complete", "completed_with_failures")],
		}));
		expect(view?.failures[0]?.reason).toBe("This host has no process controller.");
	});

	it("counts what is unresolved from the newest attempts: a retry that worked lowers it though the phase stays completed_with_failures", () => {
		const view = killProgressView(killAction({
			phase: "completed_with_failures",
			steps: [step("process:p2", "done", { status: "terminal" }, 2), step("process:p3", "failed", { code: "shell_process_kill_failed" }, 3), step("complete", "completed_with_failures")],
		}));
		expect(view?.unresolved).toBe(1);
		expect(view?.headline).toBe("Kill finished, but 1 item is still unresolved");
		expect(view?.failures.map((item) => item.ref)).toEqual(["p3"]);
		const allFixed = killProgressView(killAction({ phase: "completed_with_failures", steps: [step("process:p2", "done", null, 2), step("complete", "completed_with_failures")] }));
		expect(allFixed?.unresolved).toBe(0);
		expect(allFixed?.headline).toBe("Kill finished");
		expect(allFixed?.canRetry).toBe(false);
	});

	it("only unknown commands: nothing to retry, only the confirm hint", () => {
		const view = killProgressView(killAction({ phase: "completed_with_failures", steps: [step("process:p3", "unknown_after_restart", { reason: "host_restarted" }), step("complete", "completed_with_failures")] }));
		expect(view?.canRetry).toBe(false);
		expect(view?.unresolved).toBe(1);
	});

	it("is only for a Kill, and a finished clean Kill needs no card", () => {
		expect(killProgressView(stopAction())).toBeUndefined();
		const clean = killProgressView(killAction({ phase: "completed", steps: [step("process:p1", "done"), step("complete", "completed")] }));
		expect(clean?.headline).toBe("Kill finished");
		expect(clean?.needsAttention).toBe(false);
		expect(killProgressView(killAction())?.needsAttention).toBe(true);
	});
});

describe("held queues and held-back notices", () => {
	it("writes the compact waiting-result count", () => {
		expect(noticesAwaitingText(3)).toBe("3 results waiting");
		expect(noticesAwaitingText(1)).toBe("1 result waiting");
	});
});

describe("answers to the Stop, Kill and Retry commands", () => {
	it("says what each answer means", () => {
		const action = stopAction();
		expect(describeStopResult({ status: "applied", kind: "stop", action })).toMatchObject({ tone: "ok", text: "Stop applied." });
		expect(describeStopResult({ status: "applied", kind: "kill", action, cleanup: "started" })).toMatchObject({ tone: "ok", text: "Kill started. Cleanup is running." });
		expect(describeStopResult({ status: "applied", kind: "kill", action, cleanup: "not_started" })).toMatchObject({ tone: "error" });
		expect(describeStopResult({ status: "already_applied", kind: "stop", action }).text).toContain("already applied");
		expect(describeStopResult({ status: "nothing_to_stop", code: "nothing_to_stop", message: "m" }).text).toBe("Nothing to stop.");
		expect(describeStopResult({ status: "nothing_to_kill", code: "nothing_to_kill", message: "m" }).text).toBe("Nothing to kill.");
		expect(describeStopResult({ status: "session_kill_in_progress", code: "session_kill_in_progress", stop_action_id: "k", message: "m" }).text).toContain("Kill is still running");
		expect(describeStopResult({ status: "command_conflict", reason: "request_hash_mismatch", existing_stop_action_id: "k" }).tone).toBe("error");
		expect(describeStopResult({ status: "failed", code: "session_stop_not_authorized", message: "Not allowed." })).toMatchObject({ tone: "error", text: "Not allowed." });
	});

	it("says what a Retry did, from where the Kill stands afterwards (RV4)", () => {
		const body = (overrides: Partial<Extract<Parameters<typeof describeKillRetryResult>[0], { status: "retry_started" }>>) =>
			({ status: "retry_started", stop_action_id: "k", retried: 0, steps_attempted: [], phase: "completed", unresolved: 0, outcome: "completed", ...overrides }) as Parameters<typeof describeKillRetryResult>[0];
		expect(describeKillRetryResult(body({ retried: 2, steps_attempted: ["process:a", "process:b", "complete"] }))).toMatchObject({ tone: "ok", text: "Retried 2 commands; the Kill's cleanup is finished." });
		expect(describeKillRetryResult(body({ retried: 1, steps_attempted: ["process:a"] })).text).toBe("Retried 1 command; the Kill's cleanup is finished.");
		// Only the reminders and the completion were left: it did that work, so it does not claim there was nothing to do.
		expect(describeKillRetryResult(body({ steps_attempted: ["reminders", "complete"] }))).toMatchObject({ tone: "ok", text: "The Kill's cleanup is finished." });
		expect(describeKillRetryResult(body({ outcome: "nothing_to_retry", phase: "completed_with_failures" }))).toMatchObject({ tone: "ok", text: "Nothing to retry." });
		// Not green when the Kill is still stuck or a command is still unresolved.
		const stalled = describeKillRetryResult(body({ outcome: "still_stalled", phase: "recorded" }));
		expect(stalled.tone).toBe("error");
		expect(stalled.text).toContain("still stuck");
		expect(stalled.text).not.toContain("Nothing to retry");
		const failed = describeKillRetryResult(body({ outcome: "still_failed", phase: "completed_with_failures", retried: 1, unresolved: 2, steps_attempted: ["process:a"] }));
		expect(failed.tone).toBe("error");
		expect(failed.text).toContain("Retried 1 command");
		expect(failed.text).toContain("2 items are still unresolved");
		expect(describeKillRetryResult(body({ outcome: "still_failed", phase: "completed_with_failures", unresolved: 1 })).text).toContain("1 item is still unresolved");
		expect(describeKillRetryResult(body({ outcome: "still_running", phase: "recorded" }))).toMatchObject({ tone: "ok", text: "The Kill's cleanup is still running." });
		expect(describeKillRetryResult({ status: "failed", code: "session_kill_cleanup_running", message: "Cleanup is still running." })).toMatchObject({ tone: "error", text: "Cleanup is still running." });
	});
});

describe("Kill card follows the server's current standing of each step (RV2-C)", () => {
	const finished = (...steps: ReturnType<typeof step>[]) => killProgressView(killAction({ phase: "completed_with_failures", steps: [...steps, step("complete", "completed_with_failures")] }));

	it("a command the user confirmed ended closes the card, and the step stays in the list as history", () => {
		const view = finished(step("process:p3", "unknown_after_restart", { reason: "host_restarted" }, 1, { resolved: true, confirm_ended_available: false }));
		expect(view?.unresolved).toBe(0);
		expect(view?.headline).toBe("Kill finished");
		expect(view?.needsAttention).toBe(false);
		expect(view?.canRetry).toBe(false);
		expect(view?.failures).toEqual([]);
		expect(view?.steps).toEqual([{ key: "process:p3", label: "Command p3", result: "unknown_after_restart", tone: "done", confirmed: true }]);
	});

	it("an old failure that no host owns any more gets no Retry and points to Confirm it has ended on the Processes page", () => {
		const view = finished(step("process:p1", "failed", { code: "shell_process_kill_failed" }, 1, { retryable: false, confirm_ended_available: true }));
		expect(view?.canRetry).toBe(false);
		expect(view?.unresolved).toBe(1);
		expect(view?.failures[0]).toMatchObject({ ref: "p1", retryable: false, confirmable: true, unknown: false });
		expect(view?.failures[0]?.reason).toContain("Processes");
		expect(view?.failures[0]?.reason).toContain("Confirm it has ended");
		expect(view?.failures[0]?.reason).not.toContain("still holds it");
	});

	it("Retry is for the failures the host can be asked about again, even next to ones it cannot", () => {
		const view = finished(
			step("process:held", "failed", { code: "shell_process_kill_failed" }),
			step("process:gone", "failed", { code: "shell_process_kill_failed" }, 1, { retryable: false, confirm_ended_available: true }),
		);
		expect(view?.canRetry).toBe(true);
		expect(view?.failures.map((failure) => [failure.ref, failure.retryable])).toEqual([["held", true], ["gone", false]]);
	});

	it("after every Retry worked the card says finished and no longer asks for attention, keeping the earlier steps visible", () => {
		const view = finished(step("turn:t1", "done"), step("process:p2", "done", { status: "terminal" }, 2));
		expect(view?.headline).toBe("Kill finished");
		expect(view?.needsAttention).toBe(false);
		expect(view?.steps.map((item) => item.key)).toEqual(["turn:t1", "process:p2"]);
	});

	it("a failed step the user confirmed ended is resolved too", () => {
		const view = finished(step("process:p1", "failed", { code: "shell_process_kill_failed" }, 1, { resolved: true, retryable: false, confirm_ended_available: false }));
		expect(view?.needsAttention).toBe(false);
		expect(view?.canRetry).toBe(false);
	});
});

describe("what needs attention is read from every action, not only the newest ten (RV2-C)", () => {
	const failingKill = (id: string) => killAction({ stop_action_id: id, phase: "completed_with_failures", steps: [step("process:p1", "failed", { code: "shell_process_kill_failed" }), step("complete", "completed_with_failures")], resolution: { unresolved: 1, retryable: 1, needs_confirmation: 0 } });

	it("uses the page's attention list, so a Kill outside the recent actions still shows, and so does every other unresolved Kill", () => {
		const attention = stopAttention(sessionPage({
			stop_actions: [stopAction({ stop_action_id: "newest" })],
			stop_attention: { kills: [failingKill("kill_a"), failingKill("kill_b")], held_queue_scopes: ["conversation:old"], exhausted_summaries: [] },
		}));
		expect(attention.kills.map((kill) => kill.stopActionId)).toEqual(["kill_a", "kill_b"]);
		expect(attention.heldQueueScopes).toEqual(["conversation:old"]);
	});

	it("reads nothing from the listed actions when the page has no attention list: the server sends one whenever something needs the person", () => {
		const attention = stopAttention(sessionPage({ stop_actions: [failingKill("kill_a"), stopAction({ held_queues: [heldQueue("conversation:a")] })] }));
		expect(attention).toEqual({ kills: [], heldQueueScopes: [], exhausted: [] });
	});

	it("is empty for no page or a quiet one", () => {
		expect(stopAttention(undefined)).toEqual({ kills: [], heldQueueScopes: [], exhausted: [] });
		expect(stopAttention(sessionPage())).toEqual({ kills: [], heldQueueScopes: [], exhausted: [] });
	});
});

describe("a summary or notice nobody read after three deliveries says so, naming what it was about (RV2-C)", () => {
	it("writes the sentence with its subject", () => {
		expect(exhaustedNoticeText("the Stop summary for this conversation")).toBe("This notice was delivered 3 times and never read (the Stop summary for this conversation), so nothing more will be sent.");
	});

	it("lists exhausted Stop and Kill summaries from the attention list only", () => {
		const receivers = [{ conversation_id: "conversation_ada", summary: "exhausted" as const, attempts: 3 }, { conversation_id: "conversation_bob", summary: "pending" as const, attempts: 1 }];
		expect(stopAttention(sessionPage({ stop_actions: [stopAction({ stop_action_id: "s1", receivers })] })).exhausted).toEqual([]);
		const fromList = stopAttention(sessionPage({ stop_attention: { kills: [], held_queue_scopes: [], exhausted_summaries: [{ stop_action_id: "s1", kind: "stop", conversation_id: "conversation_ada" }] } }));
		expect(fromList.exhausted).toHaveLength(1);
		expect(fromList.exhausted[0]).toMatchObject({ stopActionId: "s1", kind: "stop", conversationId: "conversation_ada" });
		expect(fromList.exhausted[0]?.text).toBe("This notice was delivered 3 times and never read (the Stop summary for conversation conversation_ada), so nothing more will be sent.");
		const fromAttention = stopAttention(sessionPage({ stop_attention: { kills: [], held_queue_scopes: [], exhausted_summaries: [{ stop_action_id: "k1", kind: "kill", conversation_id: "conversation_ada" }] } }));
		expect(fromAttention.exhausted[0]?.text).toContain("the Kill summary for conversation conversation_ada");
	});

	it("finds the one for a given conversation, worded for its own page", () => {
		const page = sessionPage({ stop_attention: { kills: [], held_queue_scopes: [], exhausted_summaries: [{ stop_action_id: "k1", kind: "kill", conversation_id: "conversation_ada" }] } });
		expect(exhaustedSummaryFor(page, "conversation_ada")).toBe("This notice was delivered 3 times and never read (the Kill summary for this conversation), so nothing more will be sent.");
		expect(exhaustedSummaryFor(page, "conversation_bob")).toBeUndefined();
		expect(exhaustedSummaryFor(undefined, "conversation_ada")).toBeUndefined();
	});
});

describe("a Kill whose cleanup stopped before it finished is not shown as running (RV3)", () => {
	const stalled = (overrides: Parameters<typeof killAction>[0] = {}) => killProgressView(killAction({ cleanup_state: "stalled", steps: [step("turn:t1", "done")], ...overrides })) as NonNullable<ReturnType<typeof killProgressView>>;

	it("a stalled Kill says nothing runs it and offers Retry; a running one still does not", () => {
		const view = stalled();
		expect(view.stalled).toBe(true);
		expect(view.inProgress).toBe(false);
		expect(view.headline).toContain("stopped before it finished");
		expect(view.headline).toContain("Retry");
		expect(view.canRetry).toBe(true);
		expect(view.needsAttention).toBe(true);
		const running = killProgressView(killAction({ cleanup_state: "running", steps: [step("turn:t1", "done")] })) as NonNullable<ReturnType<typeof killProgressView>>;
		expect(running).toMatchObject({ stalled: false, inProgress: true, canRetry: false, headline: "Kill is running…" });
		// A host that cannot tell (no cleanup state) is read as running, as before.
		expect(killProgressView(killAction({ steps: [] }))).toMatchObject({ stalled: false, inProgress: true });
	});

	it("a command the cleanup never tried (cleanup_write_failed) says so and says to Retry, not that it failed to stop", () => {
		const view = killProgressView(killAction({
			phase: "completed_with_failures",
			steps: [step("process:p5", "failed", { code: "cleanup_write_failed", message: "disk full", not_attempted: true }), step("complete", "completed_with_failures")],
		})) as NonNullable<ReturnType<typeof killProgressView>>;
		expect(view.failures[0]?.reason).toContain("did not try");
		expect(view.failures[0]?.reason).toContain("Retry");
		expect(view.failures[0]?.reason).not.toContain("disk full");
		expect(view.canRetry).toBe(true);
	});

	// The words follow what really happened, not the code alone.
	it("a stop that did run before the write failed is not described as `did not try`; the real failure is kept", () => {
		const reason = (detail: Record<string, string | boolean>, result = "failed") => (killProgressView(killAction({
			phase: "completed_with_failures",
			steps: [step("process:p5", result, detail), step("complete", "completed_with_failures")],
		})) as NonNullable<ReturnType<typeof killProgressView>>).failures[0]?.reason ?? "";
		const attempted = reason({ code: "shell_process_kill_failed", reason: "cleanup_write_failed", stop_called: true, write_failed: true });
		expect(attempted).not.toContain("did not try");
		expect(attempted).toContain("did not stop after two signals");
		expect(attempted).toContain("could not be written");
		expect(reason({ code: "cleanup_write_failed", not_attempted: true })).toContain("did not try");
		// Without the not_attempted mark (an older record) the code alone does not claim it.
		expect(reason({ code: "cleanup_write_failed" })).not.toContain("did not try");
	});

	it("the confirmation box blocks with the Retry hint when the Kill in the way is stalled", () => {
		const view = stopConfirmationView(killPreview({ kill_in_progress: { stop_action_id: "kill_action_1", client_command_id: "c", requested_at: "2030-01-01T00:00:00.000Z" }, kill_stalled: true }));
		expect(view.blocked).toContain("stopped before it finished");
		expect(view.blocked).toContain("Retry");
		const running = stopConfirmationView(killPreview({ kill_in_progress: { stop_action_id: "kill_action_1", client_command_id: "c", requested_at: "2030-01-01T00:00:00.000Z" } }));
		expect(running.blocked).toBe("A Kill is still running. Wait for it to finish.");
	});
});

describe("a command the host stopped whose end could not be written down (RV5 N1)", () => {
	it("says only that it needs checking: never that it did not stop or that the host still holds it", () => {
		const view = killProgressView(killAction({
			phase: "completed_with_failures",
			steps: [step("process:p1", "failed", { code: "end_confirmation_not_written", stop_called: true, host_stopped: true }, 1, { retryable: true, confirm_ended_available: false }), step("complete", "completed_with_failures")],
		}))!;
		expect(view.failures).toHaveLength(1);
		const reason = view.failures[0]!.reason;
		expect(reason).toMatch(/could not be written down/u);
		expect(reason).toMatch(/check/iu);
		expect(reason).not.toMatch(/did not stop|still holds|two signals/u);
	});
});
