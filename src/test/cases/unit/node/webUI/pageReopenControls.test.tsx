import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackgroundReminderDTO, BackgroundNoticeReasonDTO, ConversationPageDTO, FlowRunPageDTO, QueuePageDTO } from "../../../../../server";
import { ConversationReminderToolRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { BackgroundWorkRow } from "../../../../../webUI/sessions/sessionTreeRow";
import * as commands from "../../../../../webUI/data/commandHooks";
import { CommandRequestRejectedError } from "../../../../../webUI/data/commandErrors";
import { SessionGraphQueue } from "../../../../../webUI/conversations/input/conversationInputArea";
import { ConversationQueuePanel } from "../../../../../webUI/conversations/input/conversationQueuePanel";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { FlowRunControls } from "../../../../../webUI/flowRuns/flowRunControls";
import { FlowRunPanel } from "../../../../../webUI/flowRuns/pageFlowRun";
import { qk } from "../../../../../webUI/data/queryKeys";
import { CaptainTurnControls } from "../../../../../webUI/conversations/captainTurnControls";
import { backgroundNoticeReason, type BackgroundWorkRowVM } from "../../../../../webUI/sessions/sessionBackground";
import { SessionHeldQueuesNotice, SessionStopStatus } from "../../../../../webUI/sessions/sessionStopControls";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";

// PLAN-7 / answers 06:00, 07:40. These are page-contract fixtures, not invented database events.
// B/C/D page projections below are deliberately ahead of their storage exports: keep their red
// behavior cases until those batches arrive. No imports of not-yet-existing implementation exports.
const sessionId = "session_reopen_ui", conversationId = "conversation_captain";
const requestedBy = { actor_id: "actor_captain", conversation_id: conversationId };
const risk = "Resuming it may be risky.";
const abandonCopy = "If the model never answered this message, it won't see it in later requests. Work it already did stays in the history. Nothing is deleted from this page. After you abandon it, you can't resume it.";
const releasedCopy = "Queue released. This conversation still needs Resume or Abandon before it continues.";
const tooltip = "Run this interrupted reply again, keeping its recorded history.";
const releaseAllCopy = "Releases holds from Stop, Kill or a reopen. Queues you held yourself stay held.";
const mutationState = vi.hoisted(() => ({ result: undefined as unknown }));
vi.mock("../../../../../webUI/data/commandHooks", async importOriginal => {
 const actual = await importOriginal<typeof import("../../../../../webUI/data/commandHooks")>();
 // Presentation-only mutation outcomes; the real new hook/HTTP path is tested separately when its writer arrives.
 return { ...actual, useCancelReminderAsUserCommand: () => mutationState.result ?? { isPending: false, mutate: vi.fn() } };
});

function conversation(kind: "captain" | "teammate" | "nimbling" = "captain", overrides: Record<string, unknown> = {}) {
 const page = buildFreshConversationPageFixture({ sessionId, conversationId, title: kind, status: "open", now: "2030-01-01T00:00:00Z", messages: [],
  owner: { kind: "actor", actor_id: kind === "captain" ? "actor_captain" : `actor_${kind}`, actor_kind: kind, lifecycle: "active" } });
 return Object.assign(page, { recent_turns: [], retryable_interrupted_turn_id: undefined,
  pending_resume: { source_turn_id: "interrupted_source", retryable_event_seq: 40, epoch_id: "epoch_source", exit_kind: "closed", had_work: true,
   boundary_kind: "model", can_resume: true, can_abandon: true, blockers: [] },
  reopen_state: { current_epoch_id: "epoch_now_idle", notice_opening_pending: false, pending_ordinary_count: 0, queue_held: false, can_release: false, blockers: [] }, ...overrides });
}
function queue(overrides: Record<string, unknown> = {}): QueuePageDTO {
 return { status: "ok", kind: "queue", session_id: sessionId, queue_scope: `conversation:${conversationId}`, snapshot_event_seq: 42,
  held: true, hold: { command_id: "hold_reopen", event_seq: 41, reason: { kind: "reopen", epoch_id: "epoch_now" } }, pending_count: 1,
  items: [{ kind: "input", command_id: "queued_input", command_type: "captain.send_message", queue_seq: 40, effective_position: 1,
   created_at: "2030-01-01T00:00:00Z", updated_at: "2030-01-01T00:00:00Z", conversation_id: conversationId, input_item_id: "input", can_edit: false,
   preview_parts: [{ type: "text", text: "Waiting input" }], preview_truncated: false }], page: { limit: 30, has_more: false }, ...overrides } as QueuePageDTO;
}
function render(node: ReactElement, theme: string, data: QueuePageDTO = queue(), flowRunData?: FlowRunPageDTO, sessionFacts: Record<string, unknown> = {}) {
 const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
 client.setQueryData(qk.session(sessionId), { status: "ok", session_id: sessionId, graphs: [], execution_control: { status: "running", control_sequence: 1 }, ...sessionFacts });
 client.setQueryData(qk.queuePage({ sessionId, queueScope: data.queue_scope }), data);
 if (flowRunData) client.setQueryData(qk.flowRun(sessionId, flowRunData.flow_run_id), flowRunData);
 client.setQueryData(qk.steerPage({ sessionId, conversationId }), { status: "ok", kind: "turn_steers", session_id: sessionId, conversation_id: conversationId,
  snapshot_event_seq: 42, total_count: 0, items: [], page: { limit: 50, has_more: false } });
 try { return renderToStaticMarkup(<QueryClientProvider client={client}><div data-theme={theme}>{node}</div></QueryClientProvider>).replaceAll("&#x27;", "'"); }
 finally { client.clear(); }
}
const buttons = (html: string, label: string) => [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map(match => match[0]).filter(button => new RegExp(`>[^<]*${label}[^<]*<`).test(button));
function resume(page: ConversationPageDTO, theme: string, kind: "captain" | "teammate" | "nimbling" = "captain") {
 return render(<CaptainTurnControls sessionId={sessionId} conversation={page} actorId={kind === "captain" ? "actor_captain" : `actor_${kind}`} kind={kind === "captain" ? "captain" : "agent"} />, theme);
}
function flowRun(overrides: Record<string, unknown> = {}): FlowRunPageDTO {
 return { status: "ok", kind: "flow_run", created_at: "2030-01-01T00:00:00Z", nodes: [], outputs: [], variables: [], guard_checks: [], pending_ai_node_user_messages: [], graph: { nodes: [], edges: [] }, session_id: sessionId, flow_run_id: "flow_1", graph_id: "graph_1", graph_version_id: "snapshot_1", flow_status: "paused",
  actions: [{ action_id: "flow_run.resume", label: "Continue", kind: "command", target_ref: { kind: "flow_run", session_id: sessionId, flow_run_id: "flow_1" } }], ...overrides } as unknown as FlowRunPageDTO;
}
function reminder(overrides: Record<string, unknown> = {}): BackgroundReminderDTO {
 return { reminder_id: "alarm", notice_id: "notice_alarm", note: "Check progress", delay_seconds: 600, created_at: "2030-01-01T00:00:00Z", due_at: "2030-01-01T00:10:00Z",
  state: "pending", can_cancel: true, owner: { kind: "captain", conversation_id: conversationId }, origin: { operation_id: "alarm" }, ...overrides } as BackgroundReminderDTO;
}
function alarm(value: BackgroundReminderDTO, theme: string, reminderCancelError?: string) {
 const row: BackgroundWorkRowVM = { id: "reminder:alarm", kind: "reminder", label: value.note, status: "", history: value.state !== "pending", reminderCancelError: reminderCancelError, reminder: value };
 return render(<BackgroundWorkRow row={row} sessionId={sessionId} onOpen={() => undefined} />, theme);
}
afterEach(() => { mutationState.result = undefined; vi.restoreAllMocks(); });

describe.each(["classic", "notebook"])("PLAN-7 page contracts (%s)", theme => {
 for (const kind of ["captain", "teammate", "nimbling"] as const) {
  it(`${kind}: renders Resume and Abandon from pending_resume with the exact tooltip and history copy`, () => {
   const html = resume(conversation(kind), theme, kind);
   expect(buttons(html, "Resume")).toHaveLength(1); expect(buttons(html, "Abandon")).toHaveLength(1);
   expect(html).toContain(`data-resume-route="${kind === "captain" ? "captain-turns" : "agent-turns"}"`);
   expect(html).toContain(tooltip); expect(html).toContain(abandonCopy);
   expect(html).not.toContain('role="dialog"');
  });
 }
 for (const exitKind of ["closed", "lost"] as const) for (const hadWork of [true, false]) {
  it(`uses source exit_kind=${exitKind} and had_work=${hadWork}, despite a newer idle epoch`, () => {
   const page = conversation(); Object.assign(page.pending_resume, { exit_kind: exitKind, had_work: hadWork });
   const html = resume(page, theme); expect(buttons(html, "Resume")).toHaveLength(1);
   expect(html.includes(risk)).toBe(hadWork);
   expect(html.includes(exitKind === "closed" ? "Previous host closed normally." : "Previous host was lost.")).toBe(hadWork);
   expect(html).not.toContain("did not shut down cleanly");
  });
 }
 it("hides recovery for a task without pending_resume, even if a stale legacy retry id exists", () => {
  const page = conversation("nimbling", { pending_resume: undefined, retryable_interrupted_turn_id: "legacy_task" });
  expect(buttons(resume(page, theme, "nimbling"), "Resume")).toHaveLength(0);
 });
 it("keeps both recovery buttons locked while Resume is in flight", () => {
  const base = commands.useControlCaptainTurnCommand;
  vi.spyOn(commands, "useControlCaptainTurnCommand").mockImplementation(() => ({ ...base(), isPending: true }) as ReturnType<typeof base>);
  const html = resume(conversation(), theme);
  expect(buttons(html, "Resume")[0]).toContain("disabled"); expect(buttons(html, "Abandon")[0]).toContain("disabled");
 });
 it("keeps the server's ordered Resume blockers next to the still-available Abandon", () => {
  const page = conversation(); Object.assign(page.pending_resume, { can_resume: false, blockers: [{ action: "resume", code: "session_paused", message: "Continue Session first." }] });
  const html = resume(page, theme); expect(html).toContain("Continue Session first.");
  expect(buttons(html, "Resume")[0]).toContain("disabled"); expect(buttons(html, "Abandon")[0]).not.toContain("disabled");
 });
 it("explains a released queue that is still blocked by pending Resume", () => {
  expect(resume(conversation("captain", { reopen_state: { queue_held: false, pending_ordinary_count: 2, notice_opening_pending: true } }), theme)).toContain(releasedCopy);
 });
 it("shows the stored reopen Hold reason", () => {
  expect(render(<ConversationQueuePanel sessionId={sessionId} queueScope={`conversation:${conversationId}`} requestedBy={requestedBy} />, theme)).toContain("Queue on hold · reopened");
 });
 for (const reason of ["manual", "stop", "kill"] as const) it(`keeps an effective ${reason} Hold with zero ordinary inputs and notices awaiting`, () => {
  const data = queue({ pending_count: 0, items: [], hold: { command_id: `hold_${reason}`, event_seq: 41, ...(reason !== "manual" ? { reason: { kind: reason } } : {}) } });
  const page = conversation("captain", { reopen_state: { queue_held: true, pending_ordinary_count: 0, notice_opening_pending: true, can_release: true, blockers: [] } });
  const html = render(<><ConversationQueuePanel sessionId={sessionId} queueScope={`conversation:${conversationId}`} requestedBy={requestedBy} /><ConversationView sessionId={sessionId} conversation={page} openTab={() => undefined} /></>, theme, data);
  expect(html).toContain(reason === "manual" ? "Queue on hold" : `Queue on hold · ${reason === "stop" ? "Stop" : "Kill"}`);
  expect(html).toContain("Release"); expect(html).not.toContain("Results wait for your next message here.");
 });
 it.each([0, 1])("does not invent reopen notice debt from the gate with %i stored commands", storedNotices => {
  const page = conversation("captain", { pending_resume: undefined, reopen_state: { queue_held: false, pending_ordinary_count: 0, notice_opening_pending: true, can_release: false, blockers: [] } });
  const html = render(<ConversationView sessionId={sessionId} conversation={page} openTab={() => undefined} />, theme, queue({ held: false, hold: undefined, items: storedNotices ? queue().items : [], pending_count: storedNotices, pending_ordinary_count: 0 }));
  expect(html).not.toContain("Results wait for your next message here."); expect(html).not.toContain("Held since reopen"); expect(html).not.toContain("Queue on hold"); expect(buttons(html, "Release")).toHaveLength(0); expect(buttons(html, "Hold queue")).toHaveLength(0);
 });
 it.each(["owed", "queued", "exhausted"])("uses actual %s notice debt for the reopen message", state => {
  const page=conversation("captain",{pending_resume:undefined,reopen_state:{notice_opening_pending:true}});
  const notice={id:"reopen_notice",source_kind:"reminder",source_id:"reminder",title:"Check result",created_at:"2030-01-01T00:00:00Z",recipient:{kind:"captain",conversation_id:conversationId},origin:{},state,delivery_attempts:state==="exhausted"?3:0,reasons:[{kind:"reopen"}]};
  const html=render(<ConversationView sessionId={sessionId} conversation={page} openTab={()=>undefined} />,theme,queue(),undefined,{background_work:{reminders:[],flows:[],notices:[notice]}});
  expect(html.includes("Results wait for your next message here.")).toBe(state!=="exhausted");
 });
 it("explains that Release all leaves user-held queues alone", () => {
  expect(render(<SessionHeldQueuesNotice count={2} scopes={["conversation:hidden_nimbling", "session:flow"]} onReleaseAll={() => undefined} />, theme)).toContain(releaseAllCopy);
 });
 // Draft projection for missing question #1: exact shape will follow the storage export.
 it("discovers unopened Nimbling and Run holds globally, and excludes manual scopes from Release all", () => {
  const html = render(<SessionStopStatus sessionId={sessionId} />, theme, queue(), undefined, {
   held_queues: [
    { queue_scope: "conversation:hidden_nimbling", hold: { reason: { kind: "reopen", epoch_id: "source" } } },
    { queue_scope: "session:flow", hold: { reason: { kind: "reopen", epoch_id: "source" } } },
    { queue_scope: "conversation:manual", hold: { reason: { kind: "user" } } },
   ],
  });
  expect(html).toContain('data-queue-scopes="conversation:hidden_nimbling session:flow"');
  expect(html).not.toContain('data-queue-scopes="conversation:hidden_nimbling session:flow conversation:manual"');
  expect(html).toContain(releaseAllCopy);
 });
 it("shows Run queue reopen Hold separately from a paused Flow", () => {
  const data = queue({ queue_scope: "session:flow", items: [{ kind: "graph_run", command_id: "run_b", command_type: "graph.run", graph_id: "graph_1", queue_seq: 40, effective_position: 1,
   can_edit: false, created_at: "2030-01-01T00:00:00Z", updated_at: "2030-01-01T00:00:00Z" }] });
  const html = render(<ConversationQueuePanel sessionId={sessionId} queueScope="session:flow" requestedBy={requestedBy} />, theme, data);
  expect(html).toContain("FlowRun queue on hold after reopen. Release it to start the queued FlowRuns.");
 });
 it("shows a real held Run queue even when the Session has no committed Graph summaries", () => {
  const data = queue({ queue_scope: "session:flow" });
  expect(render(<SessionGraphQueue sessionId={sessionId} actorId="actor_captain" conversationId={conversationId} />, theme, data, undefined, {
   held_queues: [{ queue_scope: "session:flow", snapshot_event_seq: data.snapshot_event_seq, owner: null, hold: data.hold, pending_count: data.pending_count }],
  }))
   .toContain("FlowRun queue on hold after reopen. Release it to start the queued FlowRuns.");
 });
 for (const [reason, copy] of [["user_pause", "Paused by you."], ["host_reopen", "Paused because Nimblings reopened."], ["node_execution_limit", "Paused at a work limit."], ["node_failure_limit", "Paused at a work limit."], ["flow_execution_limit", "Paused at a work limit."]] as const) {
  it(`shows ${reason} before Continue`, () => {
   const html = render(<FlowRunControls flow={flowRun({ pause_facts: { reason, pause_event_seq: 30 } })} />, theme);
   expect(html).toContain(copy); expect(html.indexOf(copy)).toBeLessThan(html.indexOf("Continue</button>"));
  });
 }
 it("lists only the authoritative retry members with risk, separately from waiting replies", () => {
  const html = render(<FlowRunControls flow={flowRun({ pause_facts: { reason: "host_reopen", pause_event_seq: 30 }, reopen_retry_facts: [{ old_node_run_id: "old_b", graph_node_id: "b", attempt: 2, label: "Cut-off worker" }],
   interrupted_reply_nodes: [{ node_run_id: "node_a", graph_node_id: "a", label: "User interrupted worker" }] })} />, theme);
  expect(html).toContain("Continue will run these nodes again:"); expect(html).toContain("Cut-off worker");
  expect(html).toContain("They were cut off midway; actions they already took may have taken effect.");
  expect(html).toContain("Still waiting for your reply after Continue:"); expect(html).toContain("User interrupted worker");
 });
 it("offers cancelled Restart only through the server action", () => {
  const value = flowRun({ flow_status: "cancelled", actions: [{ action_id: "flow_run.restart", label: "Restart", kind: "command", target_ref: { kind: "flow_run", session_id: sessionId, flow_run_id: "flow_1" } }] });
  expect(buttons(render(<FlowRunPanel sessionId={sessionId} flowRunId={value.flow_run_id} openTab={() => undefined} />, theme, queue(), value), "Restart")).toHaveLength(1);
 });
 it.each([
  ["active_flow_run_exists", "Another FlowRun is active. Wait for it to finish or stop it before restarting."],
  ["flow_queue_held", "The FlowRun queue is on hold. Release it before restarting."],
 ])("shows page copy rather than model instructions when Restart is refused: %s", (code, copy) => {
  const base = commands.useRestartFlowRunCommand;
  vi.spyOn(commands, "useRestartFlowRunCommand").mockImplementation(() => ({ ...base(), error: new CommandRequestRejectedError({
   status: "failed", command_id: "restart_refused", command_type: "flow_run.restart", error: { code,
    message: "Call graph.run again after that Flow has ended (a reminder can wake you), or stop it first." },
  }) }) as ReturnType<typeof base>);
  const value = flowRun({ flow_status: "cancelled", actions: [{ action_id: "flow_run.restart", label: "Restart", kind: "command", target_ref: { kind: "flow_run", session_id: sessionId, flow_run_id: "flow_1" } }] });
  const html = render(<FlowRunPanel sessionId={sessionId} flowRunId={value.flow_run_id} openTab={() => undefined} />, theme, queue(), value);
  expect(html).toContain(copy);
  expect(html).not.toContain("graph.run"); expect(html).not.toContain("a reminder can wake you");
 });
 it("keeps protection details below the agreed pause sentence", () => {
  const html = render(<FlowRunControls flow={flowRun({ pause_facts: { reason: "node_failure_limit", pause_event_seq: 30 },
   work_protection: { reason: "node_failure_limit", node_label: "Worker", graph_node_id: "worker", node_run_id: "worker_old", count: 3, limit: 3, message: "Original limit message", can_resume: true } })} />, theme);
  expect(html).toContain("Paused at a work limit."); expect(html).toContain("Worker · 3/3");
  expect(html).toContain("Original limit message"); expect(buttons(html, "Retry once")).toHaveLength(1);
 });
 it("counts a long authoritative redo list and offers exact attempt navigation in inline controls", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ old_node_run_id: `old_${i}`, graph_node_id: `worker_${i}`, attempt: i + 1, label: `Worker ${i}` }));
  const html = render(<FlowRunControls inline flow={flowRun({ pause_facts: { reason: "host_reopen", pause_event_seq: 30 }, reopen_retry_facts: rows })} />, theme);
  expect(html).toContain("Continue will run these nodes again:"); expect(html).toContain("(8)"); expect(html).toContain("<details");
  for (const row of rows) { expect(html).toContain(`data-retry-node-run-id="${row.old_node_run_id}"`); expect(html).toContain(`Attempt ${row.attempt}`); }
  expect(buttons(html, "Show in graph")).toHaveLength(8);
 });
 it("offers pending reminder Cancel", () => { expect(buttons(alarm(reminder(), theme), "Cancel")).toHaveLength(1); });
 it("does not invent Cancel for an unavailable pending reminder", () => {
  const html = alarm(reminder({ can_cancel: false, cancel_blocked_reason: "This alarm is unavailable." }), theme);
  expect(buttons(html, "Cancel")).toHaveLength(0); expect(html).toContain("This alarm is unavailable.");
 });
 it("retains the losing receipt after the alarm leaves pending", () => {
  const html = alarm(reminder({ state: "fired", can_cancel: false }), theme, "Already fired before Cancel.");
  expect(html).toContain("Already fired before Cancel."); expect(buttons(html, "Cancel")).toHaveLength(0);
 });
 it("shows user cancellation in the original reminder tool row", () => {
  const html = render(<ConversationReminderToolRow sessionId={sessionId} tool={{ tool_invocation_id: "set_alarm" } as never} reminder={{ ...reminder(), state: "cancelled", cancelled_by: { kind: "user", command_id: "cancel_user" } } as never} />, theme);
  expect(html).toContain("Cancelled by you");
 });
 it("shows user cancellation attribution", () => {
  const html = alarm(reminder({ state: "cancelled", can_cancel: false, cancelled_by: { kind: "user", command_id: "cancel_user" } }), theme);
  expect(html).toContain("Cancelled by you"); expect(buttons(html, "Cancel")).toHaveLength(0);
 });
 for (const [cancelledBy, name] of [[{ kind: "captain" }, "Captain"], [{ kind: "teammate", teammate_id: "reviewer", name: "Reviewer" }, "Reviewer"], [{ kind: "kill" }, "Kill"]] as const) {
  it(`keeps ${name} cancellation attribution`, () => {
   expect(alarm(reminder({ state: "cancelled", can_cancel: false, cancelled_by: cancelledBy }), theme)).toContain(name);
  });
 }
 for (const message of ["Already fired before Cancel.", "Already cancelled by Captain.", "Already cancelled by Reviewer.", "Already cancelled by Kill."]) {
  it(`shows the actual losing Cancel outcome: ${message}`, () => {
   mutationState.result = { isPending: false, error: new CommandRequestRejectedError({ status: "failed", command_id: "cancel_loser", command_type: "reminder.cancel", error: { code: "already_fired", message } }), mutate: vi.fn() };
   const html = alarm(reminder(), theme); expect(html).toContain(message); expect(html).not.toContain("Cancelled by you");
  });
 }
 for (const [kind, copy] of [["reopen", "Waiting for your message"], ["flow", "Waiting for the FlowRun to pause or finish."]] as const) {
  it(`shows the ${kind} notice reason`, () => {
   const reason = { kind, epoch_id: "epoch_1", conversation_id: conversationId, waiting_for: "message_or_resume", flow_run_id: "flow_1" } as BackgroundNoticeReasonDTO;
   expect(render(<p>{backgroundNoticeReason(reason)}</p>, theme)).toContain(copy);
  });
 }
 for (const state of ["working", "waiting_reply"] as const) it(`shows an enabled Run now for the server-granted ${state} node room`, () => {
  const actions = Object.fromEntries(["send", "guide", "retarget_as_queue", "hold", "release", "move", "edit", "clear", "run_now", "interrupt"].map(action => [action, { available: true }])) as NonNullable<QueuePageDTO["capabilities"]>["actions"];
  const data = queue({ held: false, hold: undefined, capabilities: { queue_scope: `conversation:${conversationId}`, snapshot_event_seq: 42, actions },
   items: queue().items.map(row => ({ ...row, capabilities: { queue_scope: `conversation:${conversationId}`, snapshot_event_seq: 42, actions } })),
   execution_target: { available: true, kind: "ainode", conversation_id: conversationId, expected_turn_id: state === "working" ? "node_turn" : null, expected_node_run_id: "node_run" } });
  const html = render(<ConversationQueuePanel sessionId={sessionId} queueScope={data.queue_scope} requestedBy={requestedBy} />, theme, data);
  const runNow = buttons(html, "Run now");
  expect(runNow).toHaveLength(1); expect(runNow[0]).not.toContain("disabled");
 });
 it("keeps the server's capability refusals on Nimbling Send, Hold and Guide", () => {
  const actions = Object.fromEntries(["send", "guide", "retarget_as_queue", "hold", "release", "move", "edit", "clear", "run_now", "interrupt"].map(action => [action, { available: false, reason: `server_${action}_blocked` }])) as NonNullable<QueuePageDTO["capabilities"]>["actions"];
  const page = conversation("nimbling", { pending_resume: undefined, input_capabilities: actions, turn_interrupt: { available: true, expected_turn_id: "actual_turn" } });
  const html = render(<ConversationView sessionId={sessionId} conversation={page} openTab={() => undefined} />, theme,
   queue({ held: false, hold: undefined, capabilities: { queue_scope: `conversation:${conversationId}`, snapshot_event_seq: 42, actions } }));
  expect(buttons(html, "Send")[0]).toContain("disabled"); expect(html).not.toContain("server_send_blocked");
  expect(buttons(html, "Hold queue")[0]).toContain("disabled"); expect(html).not.toContain("server_hold_blocked");
  expect(buttons(html, "Guide")[0]).toContain("disabled"); expect(html).not.toContain("server_guide_blocked");
  expect(html).not.toContain("server_run_now_blocked");
  expect(buttons(html, "Run now")).toHaveLength(1);
  expect(buttons(html, "Run now")[0]).toContain("disabled");
  expect(buttons(html, "Run now")[0]).toContain('title="This action is currently unavailable. Refresh and try again."');
  expect(buttons(html, "Interrupt")[0]).toContain("disabled"); expect(html).not.toContain("server_interrupt_blocked");
  expect(html).toContain("This action is currently unavailable. Refresh and try again.");
 });
 it("uses page wording in capability tooltips instead of queue_held", () => {
  const actions = Object.fromEntries(["send", "guide", "retarget_as_queue", "hold", "release", "move", "edit", "clear", "run_now", "interrupt"].map(action => [action, { available: false, reason: "queue_held" }])) as NonNullable<QueuePageDTO["capabilities"]>["actions"];
  const page = conversation("nimbling", { pending_resume: undefined, input_capabilities: actions, turn_interrupt: { available: true, expected_turn_id: "actual_turn" } });
  const html = render(<ConversationView sessionId={sessionId} conversation={page} openTab={() => undefined} />, theme,
   queue({ held: false, hold: undefined, capabilities: { queue_scope: `conversation:${conversationId}`, snapshot_event_seq: 42, actions } }));
  expect(buttons(html, "Guide")[0]).toContain('title="This queue is on hold. Release it before continuing."');
  expect(buttons(html, "Guide")[0]).toContain("disabled");
  expect(buttons(html, "Run now")).toHaveLength(1);
  expect(buttons(html, "Run now")[0]).toContain("disabled");
  expect(buttons(html, "Run now")[0]).toContain('title="This queue is on hold. Release it before continuing."');
  expect(html).not.toContain("queue_held");
  expect(html).toContain("This queue is on hold. Release it before continuing.");
 });
 it("opens the Nimbling queue from server capabilities while retaining Interrupt", () => {
  const page = conversation("nimbling", { pending_resume: undefined, input_capabilities: Object.fromEntries(["send", "guide", "retarget_as_queue", "hold", "release", "move", "edit", "clear", "run_now", "interrupt"].map(action => [action, ["send", "guide", "retarget_as_queue", "interrupt"].includes(action) ? { available: true } : { available: false, reason: "server_unavailable" }])), turn_interrupt: { available: true, expected_turn_id: "direct_turn" } });
  const html = render(<ConversationView sessionId={sessionId} conversation={page} openTab={() => undefined} />, theme);
  expect(html).toContain(`data-queue-scope="conversation:${conversationId}"`); expect(buttons(html, "Interrupt")).toHaveLength(1);
  expect(html).not.toContain("server_unavailable");
  expect(buttons(html, "Guide")).toHaveLength(1); expect(buttons(html, "Run now")).toHaveLength(1);
  expect(buttons(html, "Run now")[0]).toContain("disabled");
  expect(buttons(html, "Run now")[0]).toContain('title="This action is currently unavailable. Refresh and try again."');
 });
});
