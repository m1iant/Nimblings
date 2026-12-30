import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { SessionPageDTO } from "../../../../../server";
import { qk } from "../../../../../webUI/data/queryKeys";
import { SessionExecutionControl } from "../../../../../webUI/sessions/sessionExecutionControl";
import {
	ConversationNoticesAwaiting,
	SessionHeldQueuesNotice,
	SessionKillStatus,
	SessionNoticesAwaitingNotice,
	SessionStopConfirmation,
	killIsRunning,
	killIsStalled,
} from "../../../../../webUI/sessions/sessionStopControls";
import type { SessionStopFlowRunState } from "../../../../../webUI/sessions/sessionStopFlow";
import { killProgressView } from "../../../../../webUI/sessions/sessionStopView";
import { heldQueue, killAction, killPreview, sessionPage, sessionPageWithStopActions, step, stopAction, stopPreview } from "../../../../support/fixtures/webUI/sessionStopFixtures";

// Static rendering: it proves what each state draws. The click order lives in
// session-stop-flow.test.ts, and the real click path is the e2e cases (not run here).

function renderShell(session?: SessionPageDTO): string {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
	if (session) client.setQueryData(qk.session("session_x"), session);
	try {
		return renderToStaticMarkup(<QueryClientProvider client={client}><SessionExecutionControl sessionId="session_x" session={session} /></QueryClientProvider>);
	} finally { client.clear(); }
}
const button = (html: string, testId: string) => html.match(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>[\\s\\S]*?</button>`))?.[0];
const confirming = (kind: "stop" | "kill", over: Partial<Extract<SessionStopFlowRunState, { phase: "confirming" }>> = {}): SessionStopFlowRunState => ({
	phase: "confirming", kind, preview: kind === "kill" ? killPreview() : stopPreview(), clientCommandId: "cmd_1", ...over,
});
const noop = () => undefined;

describe("left Session controls: Pause/Continue, Stop and Kill", () => {
	it("shows Pause Session, Stop and Kill on a running Session, all usable as icon buttons with hover tooltips", () => {
		const html = renderShell(sessionPage());
		expect(html).toContain("Pause Session");
		expect(html).toContain('aria-label="Pause Session"');
		expect(html).toContain("session-control-icon-btn");
		expect(html).toContain('<span class="sr-only">Pause Session</span>');
		const stop = button(html, "session-stop") as string;
		const kill = button(html, "session-kill") as string;
		expect(stop).toContain(">Stop<");
		expect(stop).toContain('aria-label="Stop"');
		expect(stop).toContain('title="Stop —');
		expect(stop).toContain("session-control-icon-btn");
		expect(kill).toContain(">Kill<");
		expect(kill).toContain('aria-label="Kill"');
		expect(kill).toContain('title="Kill —');
		expect(kill).toContain("session-control-icon-btn");
		expect(stop).not.toContain("disabled");
		expect(stop).not.toMatch(/class="[^"]*\bdanger\b/);
		expect(kill).not.toContain("disabled");
		expect(kill).not.toMatch(/class="[^"]*\bdanger\b/);
	});

	it("keeps Stop and Kill usable while the Session is paused, and says the Session stays paused", () => {
		const html = renderShell(sessionPage({ execution_control: { status: "paused", control_sequence: 4 } as SessionPageDTO["execution_control"] }));
		expect(html).toContain("Continue Session");
		expect(button(html, "session-stop")).not.toContain("disabled");
		expect(button(html, "session-kill")).not.toContain("disabled");
		expect(html).toContain("Stop and Kill keep the Session paused");
	});

	it("disables both while the Session state is unknown", () => {
		const html = renderShell(undefined);
		expect(button(html, "session-stop")).toContain("disabled");
		expect(button(html, "session-kill")).toContain("disabled");
	});

	it("disables both while a Kill is running, and says why", () => {
		const html = renderShell(sessionPageWithStopActions([killAction({ steps: [step("turn:t1", "done")] })]));
		expect(button(html, "session-stop")).toContain("disabled");
		expect(button(html, "session-kill")).toContain("disabled");
		expect(html).toContain("A Kill is still running");
	});

	it("carries no Stop FlowRun of its own: that control sits on the Flow row in the Session tree", () => {
		const html = renderShell(sessionPage({ active_flow_run_ids: ["flow_1"] }));
		expect(html).not.toContain("Stop FlowRun");
		expect(html).not.toContain("session-stop-control");
	});

	it("has no confirmation box until a button is pressed", () => {
		expect(renderShell(sessionPage())).not.toContain('role="dialog"');
	});
});

describe("confirmation box", () => {
	it("shows the Stop sentence, the numbers from the preview and Cancel and Stop buttons", () => {
		const html = renderToStaticMarkup(<SessionStopConfirmation state={confirming("stop")} onConfirm={noop} onCancel={noop} />);
		expect(html).toContain('role="dialog"');
		expect(html).toContain('data-confirm-kind="stop"');
		expect(html).toContain("stops every agent&#x27;s current reply and cancels the FlowRun; background shells and reminders keep running");
		expect(html).toContain("Agent replies that will end: 4 (Captain 1, Teammate 2, Nimbling 1)");
		expect(html).toContain("Background shells that keep running: 2");
		expect(html).toContain("Queues that will wait for you: 1 (2 queued inputs)");
		expect(button(html, "session-stop-confirm")).toContain(">Stop<");
		expect(button(html, "session-stop-cancel")).toContain(">Cancel<");
		expect(html).not.toContain("Session stays paused");
	});

	it("shows the Kill sentence, the shells to kill and the reminders to remove", () => {
		const html = renderToStaticMarkup(<SessionStopConfirmation state={confirming("kill")} onConfirm={noop} onCancel={noop} />);
		expect(html).toContain('data-confirm-kind="kill"');
		expect(html).toContain("also kills background shells and removes all reminders");
		expect(html).toContain("Background shells to kill: 3");
		expect(html).toContain("Reminders to remove: 2");
		expect(button(html, "session-stop-confirm")).toContain(">Kill<");
	});

	it("says Session stays paused for a paused Session", () => {
		const html = renderToStaticMarkup(<SessionStopConfirmation state={confirming("kill", { preview: killPreview({ session_paused: true }) })} onConfirm={noop} onCancel={noop} />);
		expect(html).toContain("Session stays paused");
	});

	it("disables Confirm while sending or while a Kill runs, and shows a lost answer with its error", () => {
		const sending = renderToStaticMarkup(<SessionStopConfirmation state={{ phase: "submitting", kind: "stop", preview: stopPreview(), clientCommandId: "c" }} onConfirm={noop} onCancel={noop} />);
		expect(button(sending, "session-stop-confirm")).toContain("disabled");
		const blocked = renderToStaticMarkup(<SessionStopConfirmation state={confirming("stop", { preview: stopPreview({ kill_in_progress: { stop_action_id: "k", client_command_id: "c", requested_at: "2030-01-01T00:00:00.000Z" } }) })} onConfirm={noop} onCancel={noop} />);
		expect(button(blocked, "session-stop-confirm")).toContain("disabled");
		expect(blocked).toContain("A Kill is still running. Wait for it to finish.");
		const lost = renderToStaticMarkup(<SessionStopConfirmation state={confirming("stop", { error: "Could not reach the Nimblings server." })} onConfirm={noop} onCancel={noop} />);
		expect(lost).toContain('role="alert"');
		expect(lost).toContain("Could not reach the Nimblings server.");
		expect(button(lost, "session-stop-confirm")).not.toContain("disabled");
	});

	it("draws nothing when idle and a plain loading line while the preview is read", () => {
		expect(renderToStaticMarkup(<SessionStopConfirmation state={{ phase: "idle" }} onConfirm={noop} onCancel={noop} />)).toBe("");
		const loading = renderToStaticMarkup(<SessionStopConfirmation state={{ phase: "loading", kind: "kill" }} onConfirm={noop} onCancel={noop} />);
		expect(loading).toContain("Checking what a Kill would do");
		expect(loading).not.toContain("session-stop-confirm");
	});

	it("shows a failed preview with only a way out", () => {
		const html = renderToStaticMarkup(<SessionStopConfirmation state={{ phase: "error", kind: "stop", message: "Could not read the preview." }} onConfirm={noop} onCancel={noop} />);
		expect(html).toContain("Could not read the preview.");
		expect(html).not.toContain("session-stop-confirm");
		expect(html).toContain("session-stop-cancel");
	});
});

describe("Kill progress, failures and Retry", () => {
	const failed = () => killProgressView(killAction({
		phase: "completed_with_failures",
		steps: [
			step("turn:t1", "done"), step("process:p2", "failed", { code: "shell_process_kill_failed", last_attempt: "kill_failed" }),
			step("process:p3", "unknown_after_restart", { reason: "host_restarted" }), step("reminders", "done"), step("complete", "completed_with_failures"),
		],
	})) as NonNullable<ReturnType<typeof killProgressView>>;

	it("lists the steps of a Kill under way and has no Retry", () => {
		const view = killProgressView(killAction({ steps: [step("turn:t1", "done"), step("process:p1", "done")] })) as NonNullable<ReturnType<typeof killProgressView>>;
		const html = renderToStaticMarkup(<SessionKillStatus view={view} onRetry={noop} />);
		expect(html).toContain('data-kill-phase="running"');
		expect(html).toContain("Kill is running");
		expect(html).toContain('data-step-key="turn:t1"');
		expect(html).toContain('data-step-key="process:p1"');
		expect(html).not.toContain("session-kill-retry");
	});

	it("shows each failed command's ref and reason, the unresolved count and Retry", () => {
		const html = renderToStaticMarkup(<SessionKillStatus view={failed()} onRetry={noop} />);
		expect(html).toContain("Kill finished, but 2 items are still unresolved");
		expect(html).toContain('data-failure-ref="p2"');
		expect(html).toContain("did not stop");
		expect(html).toContain('data-failure-ref="p3"');
		expect(html).toContain("Confirm it has ended");
		expect(button(html, "session-kill-retry")).toContain(">Retry<");
		expect(button(html, "session-kill-retry")).not.toContain("disabled");
	});

	it("disables Retry while it is being sent and shows what the last Retry said", () => {
		const html = renderToStaticMarkup(<SessionKillStatus view={failed()} retry={{ pending: true }} onRetry={noop} />);
		expect(button(html, "session-kill-retry")).toContain("disabled");
		const said = renderToStaticMarkup(<SessionKillStatus view={failed()} retry={{ pending: false, text: "Cleanup is still running.", tone: "error" }} onRetry={noop} />);
		expect(said).toContain("Cleanup is still running.");
		expect(said).toContain('role="alert"');
	});

	it("with only unknown commands offers no Retry, only the confirm hint", () => {
		const view = killProgressView(killAction({ phase: "completed_with_failures", steps: [step("process:p3", "unknown_after_restart"), step("complete", "completed_with_failures")] })) as NonNullable<ReturnType<typeof killProgressView>>;
		const html = renderToStaticMarkup(<SessionKillStatus view={view} onRetry={noop} />);
		expect(html).not.toContain("session-kill-retry");
		expect(html).toContain("Confirm it has ended");
	});

	it("shows in the left shell only a Kill that is running or has something unresolved", () => {
		const running = renderShell(sessionPageWithStopActions([killAction({ steps: [step("turn:t1", "done")] })]));
		expect(running).toContain('data-kill-phase="running"');
		const withFailure = renderShell(sessionPageWithStopActions([killAction({ phase: "completed_with_failures", resolution: { unresolved: 1, retryable: 1, needs_confirmation: 0 }, steps: [step("process:p2", "failed", { code: "shell_process_kill_failed" }), step("complete", "completed_with_failures")] })]));
		expect(withFailure).toContain('data-failure-ref="p2"');
		expect(button(withFailure, "session-kill-retry")).toBeDefined();
		const clean = renderShell(sessionPageWithStopActions([killAction({ phase: "completed", steps: [step("process:p1", "done"), step("complete", "completed")] })]));
		expect(clean).not.toContain("data-kill-phase");
		const stopOnly = renderShell(sessionPageWithStopActions([stopAction()]));
		expect(stopOnly).not.toContain("data-kill-phase");
	});
});

describe("held queues and held-back notices", () => {
	it("says how many queues wait for you, why Continue does not release them, and offers Release all", () => {
		const html = renderToStaticMarkup(<SessionHeldQueuesNotice count={2} onReleaseAll={noop} />);
		expect(html).toContain("2 queues on hold");
		expect(button(html, "session-release-all")).toContain('title="Releases holds from Stop, Kill or a reopen. Queues you held yourself stay held."');
		expect(html).not.toContain('<p class="muted">Release all');
		expect(button(html, "session-release-all")).toContain(">Release all<");
		expect(renderToStaticMarkup(<SessionHeldQueuesNotice count={1} onReleaseAll={noop} />)).toContain("1 queue on hold");
	});

	it("disables Release all while it runs and shows queues it could not release", () => {
		const html = renderToStaticMarkup(<SessionHeldQueuesNotice count={2} releasing onReleaseAll={noop} failed={["conversation:a"]} />);
		expect(button(html, "session-release-all")).toContain("disabled");
		expect(html).toContain("Could not release 1 queue");
	});

	it("is drawn in the left shell from the Session page's stop actions, and not when nothing is held", () => {
		const held = renderShell(sessionPageWithStopActions([stopAction({ held_queues: [heldQueue("conversation:a"), heldQueue("session:flow")] })]));
		expect(held).toContain("2 queues on hold");
		expect(button(held, "session-release-all")).toBeDefined();
		expect(renderShell(sessionPageWithStopActions([stopAction({ held_queues: [heldQueue("conversation:a", { queue_held_now: false })] })]))).not.toContain("waiting for you");
		expect(renderShell(sessionPage())).not.toContain("waiting for you");
	});

	it("says how many notices wait for the next message, in the shell and in its own component", () => {
		const html = renderToStaticMarkup(<SessionNoticesAwaitingNotice total={3} />);
		expect(html).toContain("3 results waiting");
		expect(renderToStaticMarkup(<SessionNoticesAwaitingNotice total={0} />)).toBe("");
		const shell = renderShell(sessionPage({ notices_awaiting_next_message: { total: 2, conversations: { conv_a: 2 } } }));
		expect(shell).toContain("2 results waiting");
		expect(renderShell(sessionPage())).not.toContain("will be delivered with your next message");
	});
});

describe("Cancel while the command is on its way (RV2-C)", () => {
	it("is disabled once the command was sent, and Close/Cancel stay usable before that", () => {
		const sending = renderToStaticMarkup(<SessionStopConfirmation state={{ phase: "submitting", kind: "stop", preview: stopPreview(), clientCommandId: "c" }} onConfirm={noop} onCancel={noop} />);
		expect(button(sending, "session-stop-cancel")).toContain("disabled");
		expect(sending).toContain("already sent");
		const ready = renderToStaticMarkup(<SessionStopConfirmation state={confirming("stop")} onConfirm={noop} onCancel={noop} />);
		expect(button(ready, "session-stop-cancel")).not.toContain("disabled");
		const loading = renderToStaticMarkup(<SessionStopConfirmation state={{ phase: "loading", kind: "stop" }} onConfirm={noop} onCancel={noop} />);
		expect(button(loading, "session-stop-cancel")).not.toContain("disabled");
	});

	it("is a dialog that labels itself and is modal, for the keyboard handling around it", () => {
		const html = renderToStaticMarkup(<SessionStopConfirmation state={confirming("kill")} onConfirm={noop} onCancel={noop} />);
		expect(html).toContain('aria-modal="true"');
		expect(html).toContain('data-testid="session-stop-dialog"');
	});
});

describe("left shell: what needs attention is not cut to the recent ten (RV2-C)", () => {
	const failing = (id: string, ref: string) => killAction({
		stop_action_id: id, phase: "completed_with_failures", resolution: { unresolved: 1, retryable: 1, needs_confirmation: 0 },
		steps: [step(`process:${ref}`, "failed", { code: "shell_process_kill_failed" }), step("complete", "completed_with_failures")],
	});

	it("shows every unresolved Kill from the attention list, each with its own Retry", () => {
		const html = renderShell(sessionPage({
			stop_actions: [stopAction({ stop_action_id: "newest" })],
			stop_attention: { kills: [failing("kill_a", "pa"), failing("kill_b", "pb")], held_queue_scopes: [], exhausted_summaries: [] },
		}));
		expect(html.match(/data-kill-phase="failed"/g)).toHaveLength(2);
		expect(html).toContain('data-stop-action-id="kill_a"');
		expect(html).toContain('data-stop-action-id="kill_b"');
		expect(html.match(/data-testid="session-kill-retry"/g)).toHaveLength(2);
	});

	it("names the old held queues, so Release all takes them too", () => {
		const html = renderShell(sessionPage({
			stop_actions: [stopAction()],
			stop_attention: { kills: [], held_queue_scopes: ["conversation:old", "session:flow"], exhausted_summaries: [] },
		}));
		expect(html).toContain("2 queues on hold");
		expect(html).toContain('data-queue-scopes="conversation:old session:flow"');
	});

	it("says which Stop or Kill summary was delivered 3 times and never read", () => {
		const html = renderShell(sessionPage({ stop_attention: { kills: [], held_queue_scopes: [], exhausted_summaries: [{ stop_action_id: "k1", kind: "kill", conversation_id: "conversation_ada" }] } }));
		expect(html).toContain('data-testid="session-summary-exhausted"');
		expect(html).toContain("This notice was delivered 3 times and never read (the Kill summary for conversation conversation_ada)");
	});
});

describe("a conversation page says when its own summary was never read (RV2-C)", () => {
	it("shows the sentence for that conversation only", () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
		client.setQueryData(qk.session("session_x"), sessionPage({ stop_attention: { kills: [], held_queue_scopes: [], exhausted_summaries: [{ stop_action_id: "s1", kind: "stop", conversation_id: "conversation_ada" }] } }));
		try {
			const ada = renderToStaticMarkup(<QueryClientProvider client={client}><ConversationNoticesAwaiting sessionId="session_x" conversationId="conversation_ada" /></QueryClientProvider>);
			expect(ada).toContain('data-testid="conversation-summary-exhausted"');
			expect(ada).toContain("This notice was delivered 3 times and never read (the Stop summary for this conversation)");
			const bob = renderToStaticMarkup(<QueryClientProvider client={client}><ConversationNoticesAwaiting sessionId="session_x" conversationId="conversation_bob" /></QueryClientProvider>);
			expect(bob).not.toContain("never read");
		} finally { client.clear(); }
	});
});

describe("the Session page's attention list is the only source for the Kill state", () => {
	it("a page that lists a Kill but sends no attention list draws no Kill card and keeps Stop and Kill usable", () => {
		const page = sessionPage({ stop_actions: [killAction({ steps: [step("turn:t1", "done")] })] });
		expect(killIsRunning(page)).toBe(false);
		expect(killIsStalled(page)).toBe(false);
		const html = renderShell(page);
		expect(html).not.toContain("data-kill-phase");
		expect(button(html, "session-kill")).not.toContain("disabled");
	});
});

describe("a stalled Kill leaves a way out (RV3)", () => {
	const stalledPage = () => sessionPageWithStopActions([killAction({ cleanup_state: "stalled", steps: [step("turn:t1", "done")] })]);

	it("draws the card as stalled with Retry, and Stop and Kill are usable again with a note that points to Retry", () => {
		const html = renderShell(stalledPage());
		expect(html).toContain('data-kill-phase="stalled"');
		expect(html).toContain("stopped before it finished");
		expect(button(html, "session-kill-retry")).toContain(">Retry<");
		expect(button(html, "session-kill-retry")).not.toContain("disabled");
		expect(button(html, "session-stop")).not.toContain("disabled");
		expect(button(html, "session-kill")).not.toContain("disabled");
		expect(html).toContain("A Kill stopped before it finished");
		expect(html).not.toContain("A Kill is still running");
	});

	it("a Kill the cleanup is running keeps both buttons disabled", () => {
		const html = renderShell(sessionPageWithStopActions([killAction({ cleanup_state: "running", steps: [step("turn:t1", "done")] })]));
		expect(button(html, "session-stop")).toContain("disabled");
		expect(html).toContain("A Kill is still running");
		expect(html).not.toContain("session-kill-retry");
	});
});

describe("the confirmation box while the preview loads (RV5 N3)", () => {
	it("draws only Cancel, no Confirm, until the preview is there", () => {
		const html = renderToStaticMarkup(<SessionStopConfirmation state={{ phase: "loading", kind: "stop" } as SessionStopFlowRunState} onConfirm={noop} onCancel={noop} />);
		expect(button(html, "session-stop-cancel")).toBeDefined();
		expect(html).not.toContain('data-testid="session-stop-confirm"');
		const ready = renderToStaticMarkup(<SessionStopConfirmation state={confirming("stop")} onConfirm={noop} onCancel={noop} />);
		expect(button(ready, "session-stop-confirm")).toBeDefined();
	});
});

