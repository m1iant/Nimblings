# WebUI layout and interaction

The contract of the browser application: what each area shows, how input,
state and live updates behave. Exact sizes, colours and spacing live in the
style sheets under `src/webUI/`; they are not repeated here. Related contracts:
[Graph visualizer](graph-canvas.md),
[tool display](ui-components/tool-display.md). The user-facing description is
in [docs/user](user/getting-started.md).

## Foundations

- The page reads and writes only through AppServer routes and DTOs. React and
  TanStack Query manage reads and invalidation; XYFlow renders Graphs.
- The page address stores only `session`. Tabs, selection, sidebar width,
  canvas viewport and manual node positions are browser-local and are never
  written into a Graph.
- The page does not show implementation terms, internal identifiers or raw
  storage JSON. The one exception is Graph Create detail, which shows the
  Graph source that call submitted.
- The interface is in English.
- Internal links keep the exact Session, Graph, FlowRun, NodeRun, Conversation
  and Operation they refer to. External links open a new browser tab.

## Sidebar

The header shows the Nimblings lantern mascot beside the Session name, which
can wrap to two lines. Its buttons open the Session list, a new conversation,
a new Nimbling and the Teammates manager. Below are the
Session controls; **Needs attention**; Captain; then collapsible groups
**Teammates**, **Graphs**, **Background** and **Ended background**; and **Settings**
at the bottom. The tree scrolls independently.

- **Session controls** show the Session state (`Session active`, or paused)
  with **Pause Session** / **Continue Session**, **Stop** and **Kill**. See
  [Session-level controls](#session-level-controls).
- **Needs attention** appears only when something needs the user: unfinished
  items after a reopening with **Open report**, queues on hold with **Release
  all**, results waiting for the next message, and the progress of an
  unfinished Kill. Each line has its own count and is absent at zero.
- **Captain** shows one of sixteen portraits from the felt Captain sheet,
  selected by the Session's randomly generated ID. The draft preview, sidebar
  and pinned tab show the Session portrait. Captain's **Details** lets the
  user save another portrait for that Session or restore the automatic
  selection.
- **Teammates**: Teammates used in this Session and Nimblings come first.
  Teammates never used here are folded into a `+N more` line when there are
  more than three. Each row shows the full avatar, name, state, model and
  reasoning effort on one line. Long names use an ellipsis when space is tight.
  The avatar keeps its proportions in the sidebar, tab and conversation heading.
  While a Teammate is inside a Graph node the row adds `in <node>`.
- **Graphs**: each Graph with its version (`Vn`, or a preview mark), its
  variables directly beneath it, and its FlowRuns as `FlowRun N`. The current FlowRun's
  row has the Stop FlowRun control.
- **Background** lists running commands, background agents and reminders; one
  row each with the program or task name, its arguments, the state, and `By
  <owner>`. The full command is in the hover text. Rows offer **Stop** or
  **Cancel**. A command whose end cannot be confirmed after a reopening reads
  `Outcome unknown after reopen`.
- **Ended background** lists finished items, most recent first, and loads more
  on request. It expands independently of **Background**.
- Selecting a background item draws a
  dashed line from its launcher's row to it. Selecting an agent in the
  sidebar or tab strip shows the links to the visible, ongoing background
  items that agent launched.
- A blocker listed in a FlowRun refusal links to the exact row here.

## Tabs

- One tab per real object; opening the same object again focuses its tab. A
  late response never steals focus from a tab the user chose afterwards.
- **New Nimbling** opens the conversation and focuses its message box when
  creation is accepted. Its sidebar row becomes selected when the tree
  refreshes, and opens the same conversation tab.
- Titles are the object's name. A FlowRun tab adds `· FlowRun N`.
- The default Graph tab follows the latest version of its Graph; a tab opened
  on a specific version or FlowRun keeps that identity.
- The tab strip scrolls independently and has an overflow list. The active tab
  stays visible when the window narrows.
- Graph and FlowRun tabs can show a brief loading state while their page
  loads. Settings has its own loading state so the current tab stays visible.

## State marks

The sidebar, tabs and the Graph canvas use one set of marks
(`src/webUI/components/statusMarker.tsx`); the display rules are in
`src/core/contracts/runDisplayStatus.ts`.

| State | Mark |
|---|---|
| Working: started and not finished, whatever the internal step | Green spinner |
| Queued, pausing, or Captain waiting for an agent it started | Yellow spinner |
| Waiting for the user's answer | Blinking yellow exclamation mark |
| Paused | Yellow still ring |
| Interrupted or cancelled | Purple still ring |
| Failed | Red dot |
| Finished successfully, not yet viewed | Green dot |
| Idle, closed, or finished and viewed | No mark and no reserved space |

- Tree states are computed by the server. A finished Turn keeps its real
  terminal state.
- Deliberate stops are purple everywhere; only failure is red.
- "Viewed" is stored in the browser per Session, keyed by the identity of the
  most recent terminal work. Only finished work can be marked viewed. A tab
  and its sidebar row share the record.
- Every mark has a text hint on hover and on keyboard focus.

## New Session and input

- Entering the product or pressing New conversation creates a local draft.
  The first accepted Send creates the Session. Settings and Teammates are
  available before that.
- A new Session is named from the first 80 characters of the first message,
  then replaced by a short generated title unless the user renamed it first.
- The composer starts at one line and grows. Images can be pasted and mixed
  with text in order. Unsent drafts survive page switches; text drafts of a
  node reply also survive a reload of the same browser tab.
- Sending while idle shows the message at once as an ordinary user message.
  A short observation window avoids a flash of the queue when the server
  applies it quickly. An accepted input stays visible until the real
  transcript or queue takes over by command identity; it never disappears in
  between.
- A message is shown under **Queued inputs** only when the server really
  queued it. The queue panel appears only when non-empty and offers Edit,
  Cancel, reorder, Guide, Run now, Hold or Release, and Clear.
- A user message carries the mark `Guide` only after the server confirms that
  it was applied as guidance to the displayed Turn.

### Delivery and recovery

| Fact | Presentation |
|---|---|
| Not sent | Still a draft; reconnecting does not submit it |
| Sent, receipt unknown | The frozen payload keeps its client command id; confirmation or retry merges into one item |
| Received, not started | The durable queue with edit, cancel and reorder |
| Started, model connection failed | The same Turn reconnects; the input does not become editable again and completed tools are not rerun |
| Refused | The specific reason is shown and the content is kept |

## Conversation page

One real Conversation has one page and one tab, whether it is opened from the
sidebar, a Graph node, a FlowRun or a row in Captain's conversation. There is no
separate node chat page.

- **Top bar**: beside the tabs are the state, **Details** (model, Teammate
  description and prompt, context, initial task and version) and **Messages**
  (every input of this conversation with a filter; selecting one jumps to it).
  Captain and Nimbling conversations also offer **Avatar** in **Details**.
  The Session database stores each choice with its conversation.
  **Automatic** restores the assigned portrait.
- **History** loads by Turn, newest first, and loads earlier Turns when the
  user scrolls up, keeping the reading position. Within a long Turn, earlier
  steps load on demand. Server pushes re-read only Turns that can still
  change. When the user scrolls away from the end, following stops and **Back
  to latest** appears.
- **Layout**: user messages are bubbles aligned to one side; assistant text
  has no bubble and a fixed reading width; tables, code, tool rows and results
  use the full width.
- **Activity**: while a Turn is unfinished the page always shows a real
  activity or waiting line, derived from actual request and tool lifecycle
  events. While the model reasons, **Thinking** shows the current summary
  on the same line. Summaries are not listed in history. Stop is a request: the page shows
  "stopping" until the server confirms a terminal state.
- **Compaction** shows one line at the point where it happened, with the
  estimated sizes before and after. The summary text is not shown.
- **Timestamps**: each finished Turn ends with a short relative time; hover
  shows the full local date and time. Precise times are kept where order and
  intervals matter (FlowRun header, step lifecycle, tool detail).
- **Agent rows**: a delegated task is one row with task, state and duration.
  **Open detail** opens the delegate's own conversation; for a Teammate it
  opens the same tab as the sidebar.
- **Runtime notices** show a title row with a link to the source; the text
  the agent received is folded under **Notice text**.

### Teammate conversation

- A stretch contributed by a Graph node visit is tinted and labelled with the
  node name and `FlowRun N · Attempt A`.
- A Turn created by another actor's `agent.spawn` has a narrow warm gradient
  along the left edge of its transcript. Its rows touch so the gradient runs
  continuously down the task. It opens with `Task from <sender>`
  and closes with `Result returned to <sender> · time · status`, or a line
  saying the result has not been returned yet.
- The user's own direct messages carry no label.
- A message to a Teammate is routed by where the Teammate is: guidance while
  it works in a node, a replacement for a questionnaire answer while it waits
  for one, the reply while the node waits for written input, direct chat
  otherwise. A line above the composer states the room and offers **Show in
  graph**; the placeholder text changes accordingly.
- An agent created for a single delegation shows no composer after its result
  has been returned.

### Appearance

Two themes, **Classic** and **Notebook**, share components, data, entries,
state meanings and labels; they differ in style. The choice is made in
Settings → Appearance, takes effect at once and is stored in the browser for
all Sessions. The Graph canvas and the Settings page are identical in both.
Theme rules are in `src/webUI/theme-notebook*.css`.

## Graph and Inspector

- The Graph header is one compact row: **Run**, the current FlowRun and state, and
  **Current**, which locates the running node or nodes. Details are in a
  collapsed dropdown. **Run** is a complete action with no second confirmation.
- One click selects a node; double-click or Enter opens its detail. Selecting
  a variable highlights the nodes that read or write it. Clicking empty canvas
  clears the selection without moving the viewport.
- The node Inspector shows type, name, state and bound Teammate; an action
  row (**Open conversation**, **Open operation** or **Open source**, **Edit
  task**, locate); and the tabs **Result**, **Task** or **Rule**, and
  **Attempts N**.
- On the latest version, an AINode's task text and Teammate can be edited in
  the Inspector and saved as a new Graph version. There is no whole-Graph
  editor.
- The bottom bar has zoom, **Fit all**, **Follow**, **Playback** and **More**
  (reset layout, export SVG).
- A node visited more than once shows `#N`.

## FlowRun page

- **Timeline** (`src/webUI/flowRuns/flowRunChart.tsx`): one row per node in canvas
  order, one bar per attempt. Bar length is compressed, not proportional to
  time; simultaneous starts align. Colour encodes the outcome; text on bars is
  minimal; details are in the hover hint. Loops and parallel branches are
  grouped. Long FlowRuns get an overview strip with pan and zoom.
- **Step detail** (`src/webUI/flowRuns/flowRunStepDetail.tsx`) below the Timeline
  shows the selected attempt: the full lifecycle sequence, diagnostics for
  failures, live console output for commands, and the actions **Open
  conversation** or **Open operation**, **Output ›**, **Show in Graph**, and
  **Continue from here** on finished FlowRuns.
- Default selection: a step waiting for the user; otherwise the most recently
  started step while running; the step that ended the FlowRun on failure or stop;
  nothing after success. **Follow** keeps the newest activity in view until
  the user navigates.
- **Output** opens a step's complete result in its own tab.
- **Current values** shows the FlowRun's variables as bounded previews with access
  to the full value.
- A failed FlowRun shows the actual reason and **Restart**. There is no in-place
  resume of a failed FlowRun. A finished FlowRun offers **Continue from here** per
  step. The active FlowRun can be stopped from its sidebar row. Its history
  remains available.
- The page has no execution event log.
- Places where the active FlowRun waits for the user are also listed at the end of
  Captain's conversation, above the composer.
- A questionnaire is a card with one box per question, options and **Other**.
  After it is answered or closed, the question and the answer remain at the
  position of the call.

## Session-level controls

Four places each control one thing:

| Place | Control | Scope |
|---|---|---|
| Session controls, top left | Pause / Continue Session, Stop, Kill | The whole Session |
| The current FlowRun's row in the sidebar | Stop FlowRun | That FlowRun |
| Beside a composer | Interrupt | That conversation's running Turn and what it waits for in the foreground |
| A running foreground `shell.exec` or `graph.run` row of Captain | Move to background | That call |

- Stop and Kill read a preview from the server and show its numbers in the
  confirmation dialog: replies that will end by actor kind, the FlowRun that will
  be cancelled, background commands and reminders affected, queues that will be
  held. Nothing is sent before confirmation.
- Continue only lifts the Session pause; it does not release queues held by
  Stop, Kill or a reopening.
- While a Kill's cleanup is running, Stop and Kill are disabled with the
  reason. An unfinished Kill shows its steps, failures and **Retry**.
- An interrupted Captain Turn is not continued automatically; **Resume** and
  **Abandon** appear beside the composer with the number of inputs queued
  behind it.
- The Stop or Kill summary appears in each affected conversation as a notice
  card titled `Stopped by you` or `Killed by you`.

Control behavior are defined in [async runtime](dev/async-runtime.md#controls).

## Reopen report

- **Needs attention** links to the report when it has open items; a quiet
  **Reopen reports** link keeps earlier reports reachable.
- The report tab reads as a document grouped by reopening and conversation.
  Its heading states how many items need the user's action. Items marked for
  information do not count.
- Actions use existing commands and the report's current action availability;
  nothing is inferred from the frozen snapshot. **Copy as text** copies the
  server-produced text.
- **Send to Captain…** opens Captain's composer with the report attached;
  composers also offer **Attach report**. If Captain has an interrupted Turn, the
  composer asks whether to abandon it or resume it with the report.
- **Hand everything back** shows a preview with items that can be excluded,
  then one command; the result lists steps in server order.

Behavior are defined in
[async runtime](dev/async-runtime.md#reopen-report).

## Live connection and reads

- Live updates only invalidate reads. On every change the page re-reads the
  authoritative DTOs; it never infers a terminal state from a stream.
- The connection state is shown at the top right only when it is not healthy:
  `Refreshing`, `Reconnecting`, `Reload needed`, `Offline`.
- The server sends a heartbeat on each Session stream every 15 seconds. A
  connection that delivers nothing for 45 seconds is treated as dropped; the
  page reconnects and re-reads the Session. Heartbeats are not replayable
  history and do not advance the page's cursor (`src/core/limits/liveTiming.ts`,
  `src/webUI/data/liveConnection.ts`).
- After a transport error the page retries with growing delays. On reconnect
  it replays missed pushes from its cursor and re-reads the Session.
- On a Conversation read, `scope=root` selects the whole transcript. A
  `turn_id` takes precedence. The root scope takes precedence over
  `node_run_id`.
- Page reads have a deadline: 8 seconds for the first attempt and 30 seconds
  for retries; observed reads retry three times. Reads issued directly by
  navigation fail fast and fall back. Writes wait 30 seconds
  (`src/webUI/data/readClient.ts`, `src/webUI/data/readQuery.ts`). Settings requests have their
  own limit of 15 seconds (`src/webUI/settings/settingsClient.ts`).
- Model connection failures are handled by the server and shown as one
  updatable notice with attempt count, first failure time, countdown and the
  available retry and stop actions.

### State changes and page refresh

Each row follows a committed change through a server hint to the reads used
by the page. A push can include several rows. Active reads refresh, and a
second invalidation during a read schedules a fresh read after it.

| Committed change or connection event | Publication or recovery path | Reads and visible result | Verification |
|---|---|---|---|
| A conversation receives a message or advances its Turn | Conversation publication includes `conversation_page`, `element_tree` and `session_page`. | Re-read the conversation and element pages, navigation tree and Session. The room determines the composer action and outstanding question. A message bubble alone does not establish that the node resumed. | [Hint mapping](../src/test/cases/unit/node/webUI/liveInvalidation.test.ts) · [Room reads after a reply](../src/test/cases/unit/bun/server/aiNodeConversationRooms.test.ts) |
| A node waits, resumes or finishes and its FlowRun publishes an update | `flow_run_page`, `flow_run_timeline`, `element_tree` and `session_page` name the FlowRun and Session. | Refresh that FlowRun's page, summary and timeline, graph variables and navigation tree. The node's mark follows its own wait. A working sibling and a node awaiting input can have different marks. | [FlowRun and tree states](../src/test/cases/unit/bun/server/aiNodeConversationRooms.test.ts) · [Hint mapping](../src/test/cases/unit/node/webUI/liveInvalidation.test.ts) |
| A questionnaire answer is committed | The completed FlowRun control publishes a FlowRun update. An `input_request` hint carrying a FlowRun ID also invalidates the owning FlowRun. | The FlowRun's pending inputs and the conversation's question card reflect their respective reads. An answered request in a paused FlowRun can disappear from pending inputs while the FlowRun still shows paused. | [Answer and pause boundaries](../src/test/cases/unit/bun/server/flowParallelQuestions.test.ts) |
| The connection drops during a change | Reconnect from the stream cursor and invalidate Session reads and the Session list. | Active pages read current state even if a push was missed. A response already in flight when invalidated cannot settle the later refresh on its own. | [Browser reconnect](../src/test/cases/e2e/webUI/liveReconnectTree.e2e.ts) · [Overlapping reads](../src/test/cases/unit/node/webUI/readInvalidation.test.ts) |

For a stale wait mark, compare the room, node and FlowRun for the same visit.
A written question has no questionnaire row. Follow the visit from
`node_runs` to its `turns` and check whether a follow-up Turn started. For
a questionnaire, also check `input_requests.status` for that request.
A blinking yellow exclamation means user input is needed. A yellow spinner
can mean queued work. Trace publication in [the server](../src/server/live/publish.ts),
cache keys in [live invalidation](../src/webUI/data/liveInvalidation.ts) and the
mark in [display status](../src/core/contracts/runDisplayStatus.ts).

## Settings and Teammates manager

Settings has Global and Project levels with separate drafts. **Save** writes
the selected level; **Apply** activates saved settings and is unavailable
while any level has unsaved edits. Appearance is browser-local and outside
Save and Apply. Details are in
[settings and image APIs](settings-and-image-apis.md).

The Teammates manager keeps unsaved edits per Teammate while the user looks
at another one, marks them `Unsaved` and offers **Discard changes**. Avatars
come from the local [Teammate catalog](../src/webUI/assets/teammateAvatars/README.md).
People can select any of its forty-eight avatars, including vehicles, planets,
and navigation and science imagery. Nimblings receive
one of the sixteen [Nimbling avatars](../src/webUI/assets/nimblingAvatars/README.md)
from their randomly generated Conversation ID, so the avatar stays stable on
reload. The WebUI displays each assigned cell from its local sheet
with transparent space around the portrait. The classic lantern mascot is the
application icon and browser favicon.
