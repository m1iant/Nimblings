# Asynchronous runtime

How background work is owned, how its results are delivered, how each control
is implemented, and what happens when the host closes or is killed. The
user-facing description is in [background work](../user/background-work.md)
and [reopen report](../user/reopen-report.md). Turn and FlowRun basics are in
[runtime design](../runtime-design.md).

Terms: a **Turn** is one reply of an actor to one input. An **actor outside a
Graph** is Captain, or a named Teammate that is not currently inside a node
visit. The **host** is the running product process.

## Ownership

Every piece of background work records who started it, and that actor is the
recipient of its result.

| Work | Started with | Allowed for |
|---|---|---|
| Background command | `shell.exec` with `mode: "background"`; a foreground command handed back by `handback_seconds`; a foreground call moved by the user | Captain; a named Teammate outside a node while no FlowRun that binds it is running |
| Background agent | `agent.spawn` with `mode: "background"` | The same actors |
| Reminder | `captain.reminder_set`: fires once, 10 seconds to 7 days ahead | Captain; a Teammate not bound to a non-terminal FlowRun |
| Background FlowRun | `graph.run` with `mode: "background"`, or a foreground `graph.run` moved by the user | Captain |

Graph nodes always work in the foreground. A Nimbling and an agent without a
Teammate cannot start background work. A refused background call returns a
correctable error that tells the model to use the foreground form
(`src/execution/agents/backgroundCallDenial.ts`).

A foreground call that is moved to the background is recorded in
`tool_invocation_detachments` (by `user` or by `handback`). From then on it is
treated as background work by Interrupt, Stop and the busy rules. The row in
the conversation shows `Moved to background` or `Handed back to background`.

## Notices

A notice is the runtime telling an actor that something it owns has ended:
a background command exited or was lost, a background agent finished, failed
or was stopped, a reminder fired, a FlowRun reached a terminal state. Notice text
starts with `[Runtime notice, not a user message]` and names the source.

### Notice source and recipient state

Read across a row for one event. The Hold column applies when delivery needs
a new Turn. A queue Hold controls consumption; an eligible running Turn can
still receive an inline notice before its next model request.

| Event and recipient | Eligible Turn running | Recipient idle | Recipient's queue on Hold | Existing conversation after host reopen | Verification |
|---|---|---|---|---|---|
| Background or moved shell ends → its starter | Attach the outcome before the next model request. | Queue a notice Turn for the starter. | Wait for Release and queue order. | Wait for applied user input or Resume. A lost process has an unknown outcome. | [Shell delivery and queue states](../../src/test/cases/unit/bun/storage/noticeDeliveryBehaviorTable.test.ts) |
| Background agent ends → its starter | Attach the child's outcome to the starter's Turn. | Queue a notice Turn for the starter. | Wait for Release and queue order. | Wait for the starter's user opening. A child interrupted by reopening is reported as interrupted. | [Spawn delivery](../../src/test/cases/unit/bun/storage/noticeDeliveryBehaviorTable.test.ts) · [Reopen facts](../../src/test/cases/unit/bun/storage/reopenReport.test.ts) |
| Reminder fires → its owner | Attach the reminder at the next eligible request. | Queue a notice Turn. A reminder held by a Teammate's bound FlowRun waits for that restriction to clear. | Release allows consumption subject to FlowRun eligibility. | Re-arm the reminder. An overdue reminder records the gap and delivery observes the user-opening rule. | [Reminder and FlowRun states](../../src/test/cases/unit/bun/storage/reminderFlowStateTable.test.ts) |
| FlowRun ends → Captain | A foreground terminal tool result satisfies delivery. Otherwise Captain is owed a FlowRun-ended notice. | Queue an owed notice for Captain. | An owed notice needing a Turn waits for Release and queue order. | An owed notice waits for Captain's user opening. | [Terminal delivery channels](../../src/test/cases/unit/bun/storage/noticeDeliveryBehaviorTable.test.ts) · [Stop-held FlowRun result](../../src/test/cases/unit/bun/storage/heldFlowNoticeBehavior.test.ts) |

The queue consumer also observes Session Pause. After reopen, Release alone
does not open an existing conversation for notice delivery. Applied user input or a user Resume opens the conversation for delivery.
[User-opening tests](../../src/test/cases/unit/bun/storage/conversationUserOpening.test.ts)

- **Captain waiting in a foreground `graph.run`**: the call returns early for a
  notice, never for a queued user message; the FlowRun keeps running.
- A notice counts as delivered only when a non-compaction model response
  answers the request that carried it. It is carried at most three times;
  after that the pages show it as never read and nothing more is sent.
- A Teammate may run at most 24 automatic Turns (notice Turns and tasks that
  originate from automatic Turns) since its last real user input. A new user
  message resets the count.

Implementation: `src/execution/agents/agentSpawnNotices.ts`,
`src/execution/agents/noticeDelivery.ts`, `src/storage/notices/runtimeNoticeSources.ts`.

## A busy Teammate blocks FlowRun admission

A Teammate cannot be occupied by a FlowRun node while any of these holds
(`src/storage/agents/teammateIdleFactReader.ts`). Admission is refused with
`flow_teammates_busy`, listing each reason, object and remedy
(`src/storage/agents/teammateRunAdmission.ts`).

| Reason | Meaning | Released by |
|---|---|---|
| `turn_running`, `turn_paused`, `turn_waiting_input` | One of its Turns is running, paused or waiting for the user | Finishing, continuing, answering, or Stop |
| `queued_turn`, `queued_command` | Admitted work or a message that has not started | Processing or cancelling it |
| `background_shell` | A background command it started is running | Exit, Stop on the page, or `shell.stop` |
| `background_agent` | A background agent it started is running | Completion or `agent.stop` |
| `notice_owed` | A result has not been delivered to it yet | Delivery; after a reopening, a real user message to this Teammate |
| `process_unsettled` | A stop was requested but the host still holds the process | Retry stop, or the user confirming it has ended |
| `resume_pending` | A direct Turn was cut by a host restart and waits for Resume | Resume or Abandon |
| `notice_turn_limit` | 24 automatic Turns used and notices still owed | A new user message |

A command whose outcome is unknown after a restart, and notices written by
startup recovery for lost or closed work, do not make a Teammate busy.

A reminder set before a FlowRun started does not block the FlowRun. While that FlowRun is
running, a fired reminder's notice is held: it opens no Turn and does not count
as busy. Setting a new reminder while bound to a non-terminal FlowRun is refused
with `reminder_not_allowed_during_flow`.

## Controls

| Control | Target | Ends | Leaves |
|---|---|---|---|
| Interrupt | One conversation's running Turn | The Turn and what it waits for in the foreground: foreground command, foreground spawn, the wait of a foreground `graph.run` | FlowRun, background commands and agents, reminders |
| Stop (Session) | The Session | Every open Turn; the active FlowRun is cancelled; queued notice commands are cancelled; queues with user input are held | Background commands outside the Graph, reminders |
| Kill (Session) | The Session | Everything Stop ends, plus live background commands; reminders are removed | Nothing |
| Pause / Continue | Session execution | Nothing; execution coordination pauses | Background commands |
| Hold / Release | One queue | Nothing; queue consumption stops | Running work |
| Stop FlowRun | One FlowRun | That FlowRun | History, queued messages |
| Stop on a background agent, `agent.stop` | One background Turn | The Turn and the background commands it started | Everything else |

Details:

- **Interrupt** inside a node ends the Turn as interrupted by the user, cancels
  its foreground work, and leaves the node open; the FlowRun is not paused. Input
  is accepted again only after cleanup is confirmed; the reply continues the
  same node visit in a new Turn. An interrupted Captain Turn is not resumed
  automatically.
- A targeted wake signals the active FlowRun scheduler and also prioritizes the
  FlowRun in the background drainer's next scan. This lets the scheduler pick
  up an eligible Turn for a waiting AINode while a parallel branch is working.
- **Stop and Kill** are planned and applied in one transaction
  (`src/storage/sessions/sessionStopFactOwner.ts`); the confirmation dialog shows
  the result of the same planning function without writing. A paused Session
  stays paused. Kill then cleans up step by step — cancelling agents in
  memory, FlowRun node commands, each remaining command, reminders — and the
  Session starts nothing new until the final step is written. A Kill whose
  cleanup is not running any more is `stalled` and can be retried from the
  first unwritten step.
- **Summary.** Each affected conversation receives one summary of the action,
  limited to its own Turns, commands, reminders, held queues and the text of
  its cancelled notices (at most 8,000 characters per notice and 24,000 per
  summary). It is attached to that conversation's next real input Turn, up to
  three times. Notices from sources older than the action are deferred until
  the summary has been delivered.
- Unconsumed guidance becomes `needs_retarget` after Interrupt, Stop or Kill.
  Pause keeps it.

## Normal close

On SIGTERM or product close, `closeProductSessionRuntime`
(`src/server/bootstrap/start.ts`) closes the execution gate and ends work in a fixed
order, logging each phase.

| In flight | Recorded as |
|---|---|
| Model call | Aborted without a terminal state; marked interrupted at next startup. A response that already completed is kept |
| Foreground command | Stopped and saved as a failure `shell_host_closing` with the output collected. If exit cannot be confirmed, close fails and the database stays open |
| Foreground spawn | The parent gets `agent_spawn_host_closing`; the child Turn is cancelled and is not respawned |
| Other tools | Cancelled, with a structured marker that the host closing stopped them |
| Background command | Stopped; its owner is owed a notice saying it was ended by the host closing, which is not completion |

That notice claims a confirmed end only when the command's close fence and
system stop-success confirmation agree in the delivery transaction. With no
captured output it says `No output was captured.`; an unconfirmed stop keeps
the reminder to check the process for final output.

Turns never continue on their own after a close, normal or not.

## Reopening

Normal close and a kill follow one rule: **after reopening nothing acts by
itself**. Startup first ends the previous runtime epoch
(`prepareSessionRuntimeStartup`, `src/storage/sessions/sessionRuntimeLifecycle.ts`),
recording it as `closed` or `lost`, then runs recovery
(`src/storage/sessions/startupRecovery.ts`).
If the host clock goes backward, a Turn interrupted during recovery keeps a
terminal time at or after its recorded creation and start times.

| Object | After reopening |
|---|---|
| Background command of a lost host | No process id is stored, so it is marked unknown. Its owner is owed a notice that says "outcome unknown". It does not block anything |
| Unfinished Captain Turn, direct Turn of a Teammate or Nimbling | Interrupted with `stopped_by: system / host_restart`, retryable. The page offers Resume and Abandon. If the epoch had work in flight, Resume carries a risk warning |
| Turn waiting for a questionnaire outside a Graph | Kept; still answerable |
| Unfinished FlowRun | Paused with reason `host_reopen`; cut node attempts are interrupted. Only Continue schedules it again, creating the next attempt |
| Queue holding user messages or a pending FlowRun | Held with reason `reopen`; Release lets it proceed. A user's own Hold is kept |
| Owed notices of existing conversations | Wait for a real opening by the user: an applied user input or a Resume. Release, Continue, Abandon, guidance and delegated tasks do not count |
| Background agent Turn | Interrupted, not continued; its starter is owed a notice |
| Reminder | Re-armed; one that fell due while the host was down fires with a note that the runtime was not watching |

Startup then settles moved calls whose result was not saved, reattaches
foreground `graph.run` waits, scans for owed notices in a fixed order
(`runCaptainStartupDeliveries`), and finally runs a read-only check for
background work without an executor, which only logs.

## Reopen report

After startup, the objects that were actually affected are sealed into a
report for that epoch. No report is produced when nothing was affected or on
first open. `GET /sessions/:id/reopen-reports` reads reports grouped by
reopening and conversation. Item references have the form `r<report>:i<n>`.

### Hand everything back

Routes: `GET …/reopen-reports/hand-back-preview`, `POST
…/reopen-reports/hand-back`, `POST …/hand-back/:actionId/retry`. Preview and
execution share one planning function. The user may exclude conversations or
single items. Captain’s section is labeled Captain when the conversation title
is unavailable.

An action freezes its scope, the epoch and the user's note, then records in
order: each section handed to its conversation, Resume of cut Turns outside
the Graph, Continue of FlowRuns paused by this reopening, Release of holds added
by this reopening. Each step must still target the frozen boundary; something
already handled by someone else is recorded as handled. Completed steps are
not repeated; Retry redoes failed steps and performs unattempted ones.

A section reaches its conversation as a system item at the start of that
conversation's next Turn outside a node, before the first model request, and
is carried at most three times. Tables: `reopen_handback_actions`,
`reopen_handback_steps`, `reopen_report_handoffs`,
`reopen_report_section_deliveries`.

### Send to Captain

A user message may contain an ordered part `{type: "restart_report",
report_ids, analysis_only?}`. At admission the server freezes the report text
(at most 24,000 characters; longer reports are summarized per item), the event
watermark, the epoch and the exact boundary of every member.

- Authority over the report's items is granted only when that input is
  actually applied in that conversation. Copying the text grants nothing.
- If Captain has a Turn waiting for Resume, the command carries
  `captain_pending_turn` with the Turn, its expected retryable boundary and a
  choice: `abandon_and_send` (default) or `resume_with_report`.
- The recipient resolves items with `restart.resolve`:
  `items: [{item, action: "hand_back" | "leave", note?}]` or `remaining:
  "hand_back"`. `leave` requires a reason. `hand_back` reuses the hand-back
  steps. The model cannot abandon, stop a FlowRun or clear a queue. A Teammate
  can resolve items it owns; FlowRun actions are Captain's. `analysis_only`
  restricts this tool only.
- Each decision is stored in `reopen_report_resolutions`. User and model race
  fairly: whoever handles an item first wins, and the other is told by whom
  and when.

## Keeping this page true

Changes to ownership, notice delivery, busy reasons, control scope or
recovery require updating this page, and the user pages named at the top when
visible behaviour changes.
