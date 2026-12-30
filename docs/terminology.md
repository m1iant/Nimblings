# Nimblings terminology

The working vocabulary for the implementation, the documents and the pages.
If another document uses a term differently, this file wins. User-facing
explanations of the main words are in [concepts](user/concepts.md).

Database structure and durable ownership are defined by
[database design](database-design.md). Opening a Session database accepts only
the exact current schema; a database of any other version is refused with the
reason, and the Session list shows it as a greyed-out row that cannot be
opened. Public and page terms such as Message, GraphPreview and GraphVersion
map to the owners defined below; they never imply extra storage tables.


## Product Naming Rules

- The project name is `Nimblings`.
- Product UI must not show implementation terms such as `DTO`, `projection`,
  raw storage table names, storage paths, raw storage JSON, `ServerPush`,
  `target_updated`, or `content_delta`.
- Product-generated views never dump
  internal request/result/diagnostic objects as JSON, including generic tool
  fallback and detailed views. Captain Agent
  rows retain a compact task/status/duration summary. Open detail is also provided for the exact delegated
  Agent's own Conversation, including unnamed Agents, without embedding its transcript in Captain.
  Detail means that Conversation itself, using the conversation page rather than a separate execution panel.
  Named Teammates still open their actual Conversation from the sidebar;
  Teammate settings remain in the manager.
- Graph Create is the explicit exception to the no-internal-JSON display rule:
  its Detail shows the Graph source text actually submitted by that call, even
  if compilation failed. It has no Dropdown or field-count summary and does not
  substitute the current Latest Graph.
- Current assistant body deltas are visible activity. The duplicate ordinary
  activity line is hidden only during the exact active ModelCall's three-second
  text window; quiet output restores a neutral waiting hint. Pause, retry,
  uncertain UI connection, waits and actual tool execution take priority. The
  connection state at the top right appears only while the browser-to-Nimblings
  connection is not healthy (`Refreshing`, `Reconnecting`, `Reload needed`,
  `Offline`); it says nothing about the model provider.
- Product code, UI text, tests, and current docs do not use project-phase or
  task names as product terminology.
- `Captain session` and `Captain agent` refer to the same user-facing entry.
  Clicking Captain agent opens/focuses the captain conversation.
- Beside Captain, the sidebar's Teammates group lists the reusable `Teammate`
  definitions and the Session's Nimblings. Teammates use meaningful
  responsibility names. Other runtime Agents and spawn lineage remain runtime
  facts, not a global people tree or parent/child sidebar.
- Temporary execution conversations belong to their Graph / AINode or actual
  parent Conversation context; a Captain-spawned Agent needs no Graph to be inspected
  through its delegation row's Open detail.
  Opening an AINode conversation opens a separate AINode execution tab for the
  exact Graph / FlowRun / NodeRun; the owning Graph tab stays open, and no
  separate Agent tab is created. Tool calls remain inside execution. Teammate definition names must survive retained Replay views.
- The product does not implement `Task` as a product data model or left-tree
  group. A task handed to a Teammate is a Turn of that Teammate's
  Conversation.
- The sidebar groups are **Teammates**, **Graphs**, **Background** and
  **Ended background**.

## TypeScript names for product roles

Captain input and Turn controls use `/sessions/<session>/captain-turns`.

The code uses `Teammate` for the reusable role called Teammate in product
settings and Graph definitions. `Captain` denotes the Session's Captain Agent.
`Reminder` denotes the delayed notification implemented by the reminder tools.

## Core Object Spine

Normalized relationship:

```text
Session
  Captain Agent
  Captain Conversation
  Graph[]
    GraphSnapshot[]
      FlowRun[]
  Agent[]
  Conversation[]
  Event[]
  Current State / Read Models
```

## Single-Server Session Ownership

The WebUI is a frontend of the Nimblings AppServer. It never opens SQLite and it
never owns, schedules, or recovers runtime work directly.

Exactly one Nimblings Server process may own one Session database file at a
time. One Server process may own several different Session databases, but a
second Server process must not concurrently open an already-owned Session for
active use. Background queue consumers, FlowRun scheduling, Agent scheduling,
and per-Actor serialization are in-process workers of that owning Server, not
independent database-coordinated worker processes.

The Server must hold one operating-system lifetime lock for each active
Session database. A second Server that cannot acquire the lock fails clearly;
it does not wait for a database lease to expire or silently take the Session
over. Shell child processes and provider subprocesses never open the Session
database. Process exit or crash releases the operating-system lock, after
which a new Server may open the Session and recover from durable business
facts.

Consequently, process heartbeats, worker claim tokens, claim expiry, and
cross-process execution leases are not product data and do not belong in the
Session schema. The schema records one runtime epoch per opening of the
Session (`session_runtime_epochs`: opened, close started, ended as `closed`
or `lost`); that is how the next opening recognizes a lost host. The database
also persists
accepted Commands, exact `agent.spawn` ToolInvocations and child Turns,
FlowRuns, NodeRuns, Turns, Operations, InputRequests, results, and Events. On startup the owning Server
scans those nonterminal facts and applies explicit recovery rules; it never
blindly repeats an external side effect whose outcome is unknown.

Automatic multi-process or multi-host failover for one Session is a different
product architecture and is not a current Nimblings requirement.

## Architectural Boundary: Conversation History Is Not Execution History

Nimblings has two different durable histories and they must not be collapsed:

- Conversation history contains accepted user, model, and tool content for one
  Conversation. `conversation_items.item_ordinal` is that Conversation's
  insertion order; it is not a Session-wide clock.
- Execution history contains meaningful boundaries across Graph/FlowRun runtime,
  including work that has no Conversation. `events.event_seq` is the one
  Session-wide factual order used by the FlowRun timeline and recovery/read
  cursors.

A queued accepted Item can be inserted while an earlier Turn is still running.
For example, Item 22 may be the next queued user prompt while Item 23 is the
current Turn's later assistant result. Therefore the transcript orders Turns
by `turn_ordinal`, shows each Turn's input, and then orders that Turn's produced
Items by `item_ordinal`; it must not display or build model history by taking
all Items through the largest ordinal. An Item with no applied Turn remains in
the accepted-content ledger, but outside the applied Turn transcript and model
history until that Turn exists.

An exact-turn Guide is applied to the already-existing Turn when its next
ModelRequest starts. The WebUI then shows that accepted input once as an
ordinary user message in that Turn, at its recorded application boundary,
not at an earlier queue-admission position. Before delivery it remains in the
ordinary pending-input presentation. There is no separate Guidance history
panel and no extra Turn created merely to display it.

The existence of a FlowRun alone does not logically require an Event table. If a
product needed only current state and accepted losing its execution trace and
recovery history, it could omit Events. Nimblings explicitly promises an ordered
FlowRun log, repeated-attempt history, cross-system causality, and restart
recovery evidence. Under those requirements, removing Events would require
separate FlowRun, NodeRun, Operation, input/output, and recovery history tables
plus another global ordering mechanism—an Event system under different names.

This is an important product-model difference from a conversation-centric
Codex-style Thread/Turn/Item view. It does not claim that Codex has no internal
events; it means Nimblings business history includes first-class Graph/FlowRun facts
that cannot be reconstructed from ConversationItems. Conversely, an accepted
ConversationItem already proves its content exists, so Item insertion does not
automatically create a duplicate Event. Events remain limited to
business-visible or recovery-relevant boundaries.

## Captain repair and execution

Captain can call graph.run. A first new
Graph defaults to the user pressing **Run** unless execution was explicitly requested.
A programmed node or Guard exception fails that FlowRun at its actual node; Captain
receives one runtime notice (or the failure in the `graph.run` result) and
defaults to reporting the cause and what it would change, not to repairing the
Graph and running again; it repairs and runs a new version only inside what the
user said (for example "fix it yourself, at most 3 runs"). Ordinary Guard rejection asks for corrected content using the actual check
reason only when a repair AINode can be selected and its attempt budget remains;
after exhaustion the consumer fails and the FlowRun fails; Restart creates a new FlowRun (optionally with `initial_variables`). Missing/non-AI sources, policy refusal and checker exceptions are terminal in the same way. A normal AINode/provider
failure likewise ends the FlowRun as `failed`. Pause, Stop and
process interruption are not converted into automatic repairs. The Captain graph.run
tool in `foreground` mode (the default) waits for its exact admitted FlowRun's terminal outcome, or returns earlier only when a
runtime notice needs Captain (`execution_phase: "execution"`, the FlowRun keeps running and its end is
reported as a notice); in `background` mode it returns at once and the end is reported as a notice. A failed branch, a question to the user or a slow check in the middle of
the FlowRun does not return it. Queued, waiting-input and paused states with nothing new are still pending. Its result supplies the failure
directly when that Captain wait owns it, so the fallback runtime notice must not create
a second repair. Stopping Captain detaches its wait; stopping the FlowRun cancels execution.

## Runtime Terms

| Term | Meaning | Notes |
| --- | --- | --- |
| `Session` | The whole durable work process represented by one SQLite file. | `storage_metadata` fixes its identity. Normalized Graph/Snapshot, Conversation/Item/Turn, Actor, Command, Event, Operation/subtype, FlowRun/Node/result, Input and Artifact rows own facts; AppServer read state joins them rather than persisting a generic read-model owner. Graphs may run repeatedly and earlier FlowRuns remain history. |
| `Draft Conversation` | A browser-local Captain composer targeting a reserved Session identity before first accepted Send. | Ordinary startup/New, typing and image staging do not create a Session database. Only accepted first input publishes the Session; unknown receipts reuse the same target and command. Draft content/File retention covers the current page lifetime. This is distinct from a persisted Captain Conversation. |
| `Captain Agent` | The fixed top-level agent for a Session. | User-facing Captain session. Opening Captain agent means opening the captain conversation page. |
| `Captain Conversation` | The fixed conversation owned by Captain Agent. | Stored separately in runtime/read models, but not shown as a separate child under Captain agent in the Session Tree. |
| `Agent` | A runtime actor that can own conversations and operations. | Spawned execution is inspected inside its owning Graph / conversation. A Teammate reference supplies a reusable role; true runtime parent ownership is retained internally. |
| `Teammate` | A pre-existing reusable named agent definition with instructions, tool choices and optional model/effort; its entries are flat. | The definition is distinct from any runtime Agent using it. Within one Session a Teammate has exactly one Conversation: created on first use, never closed, shared by every AINode execution, spawned Agent and direct user chat that uses the Teammate, each as a new Turn. Its memory is that Conversation plus the automatic compaction checkpoints; nothing is re-assembled from other Conversations. One Teammate executes one Turn at a time (FIFO) and cannot delegate to itself. The sidebar entry opens that Conversation, shows whether the Teammate is working and which AINode room it is in; definitions are edited only in the Teammates manager. |
| `Agent Spawn Mode` | How an `agent.spawn` call hands back the child's result. The model writes `mode`: `foreground` (default) or `background`; the stored values (`agent_spawns.mode`) are the same two words. The same two words are the `mode` of `shell.exec` and `graph.run`. | `foreground`: the call's result is the child's result and the caller waits for every foreground spawn of that response. `background`: the call ends at admission, the child runs on its own, and its outcome reaches the caller once as a Runtime Notice. Available to Captain and to a named Teammate outside any graph node while no FlowRun runs (either may start a Nimbling, a Teammate or an existing Agent); in a graph node, or for a Teammate while a FlowRun runs, it is refused when called, and the caller spawns in the foreground. A Nimbling has no `agent.spawn` tool at all. A spawn started by a Teammate's automatic Turn counts against the target Teammate's 24 automatic Turns. |
| `Runtime Notice` | A message the runtime, not the user, hands to a model. | It starts with `[Runtime notice, not a user message]` and names its source. Sources: a background `agent.spawn` result, the end of a background shell command (always reported to whoever started it), a Reminder coming due, and the end of a FlowRun (Captain only). It is a `system` Item of the still-open Turn of the Agent that asked (before its next ModelCall), or the input of a new notice Turn once that Turn has ended; the page shows it as a notice, never as the user's message. Each notice is delivered at most 3 times; a delivery counts only while the Item that carried it still reaches the model. A named Teammate gets at most 24 notice Turns after the last real input to it; Captain's notice Turns have no limit. |
| `Teammate Definition` | Reusable workspace configuration for a Teammate. | The Teammates manager supports create/edit/delete before a Session exists. Creation generates a stable ID; normalized workspace names are unique and rename preserves identity. Prompt supplies execution instructions; Description identifies the role. Current applied Default agent supplies inherited model/effort. |
| `Conversation` | Long-lived AI interaction container for Captain or an agent. | `conversation_items` own accepted content, `turns` own application/execution order, and ModelCall/ToolInvocation facts are reached through exact Turn/Item lineage. |
| `Message` | Product/UI vocabulary for one visible conversation entry. | Never a `messages` table or delivery mailbox. A user Message is an accepted ConversationItem plus its normalized Command/Turn application facts; assistant/tool display is projected from accepted Items and their producer/model/tool lineage. |
| `Turn` | One user/runtime input through completion, waiting, pause, failure, stop/cancel, or interruption. | A Turn may contain multiple model calls and tool calls. It is not the same as one model call. Every nonterminal Turn retains truthful activity feedback; current visible text can replace the auxiliary status line during its three-second activity window. Waits, pause, retry and tools have precise state indicators; only authoritative Turn terminal confirmation ends activity. Text, a completed ModelCall, Stop click or disconnected stream is not that confirmation. A stopped Turn is terminal and cannot Continue. |
| `Agent Instruction Source` | The single repo-owned Nimblings adaptation of the current base instructions. | Captain, AINode and spawned-Agent builders insert the shared base once, using their applicable role/context templates; Captain uses the common instruction composer. The Session schema reconstructs Prompt/configuration in memory and does not persist Prompt version/hash tables; provider adapters and role-specific code do not keep duplicate copies. |
| `Model Call` | One provider API call. | It may be recorded/replayed in deterministic tests, but that generic fact does not establish formal capture provenance. UI should summarize it through operation/detail surfaces, not raw provider payloads. |
| `Tool Invocation` | One structured tool call and result. | Usually displayed through compact tool rows and operation detail. |
| `Context Checkpoint` | An immutable, model-authored compact continuation of older conversation history for Captain, an AINode or a child Agent. | Created when the history reaches the compaction point (and is a real share of it) or no longer fits, as many times per Turn as needed; history is never dropped item by item. The compaction request is the next normal request plus a final checkpoint request. It preserves relevant goals, later corrections, decisions, outcomes, blockers, and next work; what comes after it remains exact. All checkpoints are marked `contextCheckpoint` and record `retained_item_ids`, `covered_result_ids` and `covered_through_ordinal`; unread tool results, the newest Guide and the newest step left out of an oversized compaction request stay verbatim, and an AINode checkpoint also keeps the current visit, the latest user message and the newest task results within a tenth of the input budget. The transcript shows it as one "Context compacted" row with the size of the history it replaced and of the summary, never its text. It survives reload/retry. |
| `Introspection` | Registered read-only access to durable Nimblings execution facts. | Use only when the current request needs prior work recalled or a Graph/FlowRun's execution, input, output, result, or status inspected. It is not an ordinary-work preflight and does not mutate Graphs. |
| `Operation` | The shared lifecycle supertype for exactly one ModelCall, ToolInvocation, TypeScriptExecution, or background ShellProcess. | GuardCheck/GuardPolicyDecision and Command are independent facts, never Operation subtypes. Non-conversation operations may use a drilldown page; ordinary conversations project only user-visible tools inline and hide ModelCall/Policy records. |
| `Background Shell` | A shell command started with `mode: "background"`, or a foreground command that was moved or handed back to the background, that keeps running after the call returns. | Listed in the sidebar together with background Agents and Reminders. Ongoing commands appear under Background and finished commands are paged under Ended background. Its end reaches the caller as a Runtime Notice. The database keeps no pid: a command whose host was killed is marked lost/unknown, and "Confirm it has ended" records it as ended without sending a signal. Shell detail is an operation detail renderer, not a terminal emulator. |
| `Command` | An explicit AppServer control/mutation request. | Mutation commands include `client_command_id`; reads use AppServer routes. |
| `Read Model` | AppServer-produced display-safe view of current facts. | WebUI reads AppServer routes, never SQLite/storage directly. |
| `Current State` | AppServer/read state rebuilt at a chosen latest or fixed `event_seq` boundary. | Events provide ordering and admissible historical boundaries; identity/body/lifecycle come from the normalized owner rows joined at that boundary, never from Event payload alone. UI does not expose raw tables. |
| `Content Ref` | Reference to a larger body such as logs, file content, raw output, or long text. | Large bodies stay behind detail views; compact rows show summary only. |
| `Workspace` | The filesystem root Nimblings is operating on. | Product startup uses the caller's cwd unless explicitly overridden. Workspace history, Settings and Teammate definitions are available without a Session. Listing or renaming history does not start historical runtimes. AI file tools and default shell cwd resolve relative to this directory. |
| `.nimblings` | The Workspace-local Nimblings control directory. | Shared project config lives at `.nimblings/project.json` and personal local overrides live at `.nimblings/project.local.json` (secrets are forbidden in both). Global config (`config.json`), credentials (`credentials.json`, mode `0600`), global skills, and per-workspace runtime state (`workspaces/<workspace-id>/{sessions,artifacts,input-uploads,playwright.json}`) live in `$NIMBLINGS_HOME` (default `~/.nimblings`). Do not place project config in the repository source tree outside `.nimblings/`. |
| `Start Entrypoint` | The product server startup boundary. | `bun run start` runs the server entrypoint. Code can call `startNimblingsServer({ workspaceRoot })` directly for embedded/test startup. |

### Product-host durable Session-ID contract

The product host and its Workspace-local Session storage use the normalized
Session-ID grammar `^[a-z0-9][a-z0-9_.-]*$`. This boundary is deliberately
narrower than the general internal stable-ID grammar in `src/core/identity/ids.ts`,
which continues to allow uppercase ASCII and colon for internal identifiers.
An identifier can therefore be a valid internal stable ID without being a
valid durable product-host Session ID.

At the product-host/storage boundary:

- the ID is already lowercase and filename-safe; the host never lowercases or
  otherwise normalizes an explicit ID into another identity;
- the exact database filename is `<session_id>.sqlite`, so normalized IDs stay
  one-to-one with storage on case-sensitive and case-insensitive filesystems;
- uppercase, slash, colon, percent-encoded slash after URL decoding, and every
  other value outside the normalized grammar are rejected as Session aliases;
- a durable `session.create` command derives its generated target as
  `session_<command_id>`, from the stored id of that command, before creation
  begins, making that target
  reconstructable after restart; and
- discovery lists only files whose names are normalized Session IDs, and an
  exact normalized open refuses a file whose name differs only by letter case
  rather than activating it under a second product identity.

## Graph and FlowRun terms

Graph source, snapshots and TypeScript use the executable node kinds
`AINode`, `TypeScriptNode`, `ShellNode` and `ToolNode`.

| Term | Meaning | Notes |
| --- | --- | --- |
| `Graph` | One stable workflow identity in a Session. | A Session may own multiple Graphs. The Graph row keeps only `graph_id`, its selected Snapshot pointer, and lifecycle times; revision content belongs to GraphSnapshots. Selection is mutable, history is not. |
| `Graph Candidate` | A complete Graph source proposal produced inside one active Captain Turn. | It is transient until schema, topology, embedded TypeScript, declared variables and value types all pass. A rejected candidate remains only in actual Model/Tool facts; a valid candidate is saved as one immutable GraphSnapshot before authoring succeeds. An unconfirmed update preserves the older selected Snapshot and never starts execution. |
| `GraphSnapshot` | One immutable validated revision of one Graph. | It owns the revision number and the complete Graph JSON. New revisions are append-only. Selecting an older Snapshot only changes `graphs.selected_snapshot_id`; it does not rewrite a revision. Public `GraphVersion` and the restart-safe `GraphPreview` authoring projection share this Snapshot authority. Neither term names a physical table. Confirmation is explicit; process restart preserves draft identity, hash and latest/history without confirming or running it. |
| `Graph Execution Profile` | AI-authored Graph-level guidance describing rerun and recovery advice. | It lives inside the immutable GraphSnapshot JSON. It is advisory, never automatic authority. `rerun` is `safe`, `conditional`, `not_recommended`, or `unknown`; `recovery` is `resume`, `restart`, `manual`, or `unknown`. Runtime facts and explicit user choice win. |
| `FlowRun` | One execution of an immutable GraphSnapshot, including its state, inputs, outputs and history. Use FlowRun in TypeScript, model context and the WebUI. Runtime payloads use fields such as `flow_run_id`. | Tracks NodeRuns, branches, variables, guards and execution context. A Session admits at most one active FlowRun across all of its Graphs at a time. A selected-mode `graph.run` resolves the Graph's selected Snapshot when its Command is applied; an exact-mode `graph.run` names one same-Graph Snapshot. The **Run** button creates a distinct FlowRun; after a failure Restart creates a new FlowRun on the source's exact Snapshot (a failed FlowRun is not resumed), while a paused FlowRun continues with Continue. A FlowRun is paused by its own Pause on its page (`user_pause`), by a work limit (`node_execution_limit`, `node_failure_limit`, `flow_execution_limit`), or by a reopening of the host (`host_reopen`); Continue schedules it again, and after a reopening it creates the next attempt of the nodes that were cut off. The Session Pause additionally gates all dispatch. Stop terminalizes the FlowRun. Continuing from a step of a finished FlowRun starts a new FlowRun that records the NodeRun it continues from. WebUI presents current state, required actions, causal node visits and results; the page does not render an Execution Event Log; immutable events retain global causal ordering. |
| `FlowRun Timeline` | Causally ordered node visits and execution progress. | Repeated node runs keep their own rows, attempt identity and output. Immutable events supply ordering internally; the page has no raw Execution Event Log. |
| `Node` | Any graph element. | Business graph only. Guard is not its own graph node. |
| `NodeKind` | The type of a graph node. | The product includes StartNode, EndNode, InputNode, OutputNode, DecisionNode, AINode, TypeScriptNode, ShellNode, ToolNode. |
| `NodeRun` | One runtime attempt to execute a node. | Every durable NodeRun row is one attempt and is immutable once terminal. Statuses include `paused`, used while its FlowRun is paused. Interrupting the conversation of the agent executing an AINode ends that Turn as interrupted by the user and leaves the node open, waiting for the user's reply; the FlowRun is not paused, and the reply continues the same node visit in a new Turn. A failed AINode attempt fails the FlowRun once its dependencies settle; the next run is a new FlowRun created by Restart. |
| `Node Execution State` | AppServer-owned presentation projection for one Graph node execution row. | `not_run` means the node has not been reached; `ran` means an earlier or not-yet-final successful loop iteration; `completed` means the final successful execution is known; `failed` covers terminal unsuccessful execution. Durable NodeRun status remains the runtime fact, and active/waiting/pause/recovery statuses take display priority. |
| `DecisionNode` | A branch node. | Each visit selects one outgoing route; re-entering it starts a new selection. Mutually exclusive paths may merge by execution edges, including after a retry loop. UI shape should be a diamond. |
| `InputNode` | A node that asks the user a fixed question and waits. | The question is `config.prompt` (the node label when absent), decided when the Graph is built; an incoming result does not replace the question. A question composed from earlier results is asked by an AINode in plain text: it ends its reply without completing and the node waits for the person, who can ask back before answering. The answer is plain text (a blank answer is refused). UI shape should be a parallelogram. Its durable InputRequest is answered on the owning FlowRun page and on the Captain page. |
| `OutputNode` | A node that emits upstream handoff text to visible output/trace. | UI shape should be a parallelogram. It is not a general data store. |
| `AINode` | A graph node executed by an agent inside a Conversation. | With a Teammate reference it runs in that Teammate's Conversation. Without one it runs in an anonymous Conversation: with `conversation_scope` "run" (the default) the Conversation is owned by this node for the lifetime of the FlowRun and a loop that re-enters the node continues it; with "visit" every NodeRun gets its own new Conversation without earlier visits; after the FlowRun ends the Conversation takes no more node visits but still accepts direct chat. Each visit is a new Turn whose message is the single non-empty string delivered along the active execution relation. The fixed `initial_prompt` remains in the separate node-task context; an empty handoff adds the no-message hint, not a second copy of the task. Decision forwards its original upstream result; a retry retains the same visit's input, while a new loop visit receives only the new result. The node finishes with `ai_node.complete` (`text` required; `data` required and checked when the node declares a `data_schema`, optional otherwise) or `ai_node.fail`; a reply that ends without either, or a pending questionnaire, leaves the node waiting for the user. |
| `AINode Failure` | The boundary after an AINode Turn fails and every exact ModelCall/Tool/Input/child dependency is durably settled. | The failed Turn and NodeRun stay terminal and immutable and the FlowRun fails; the user starts a new FlowRun with Restart (optionally passing `graph.run` initial variables so the Graph can resume from a chosen iteration). Interrupting the agent's conversation is not a failure: the node stays open and waits for the user's reply. Pause, Stop and Cancel keep their meanings. |
| `Room` | The node a Teammate (or an AINode's anonymous agent) is in right now. | Derived from existing Turn/NodeRun rows: working in a node, waiting on its questionnaire, or waiting for the user's reply after a plain-text reply or after an Interrupt; otherwise none. A message to the Conversation follows the room, from whichever page it was sent: Guide while working, Send now on a questionnaire, a reply that continues the node while it waits, direct chat outside a room. |
| `Questionnaire` | What `tool:user.input_request` asks a model's user. | One to three short questions, each with a header of at most 12 characters and 2-3 exclusive options; the page adds "Other". The answer `{"answers": {"<id>": {"answers": [...]}}}` returns as the call's result in the same Turn. Open questions are asked in plain text instead. |
| `AINode Context Mode` | Model-authored node-level choice between `fresh` and `fork_captain`. | `fresh` starts from current shared instructions, the Node prompt, this visit's string input and the Conversation's own history (the Teammate's Conversation or the node's anonymous Conversation; which anonymous Conversation is decided by `AINode Conversation Scope`, not by the context mode). `fork_captain` additionally selects eligible Captain conversation history through the immutable Graph authoring event, excludes Graph authoring/tool authority, and supplies that history as lower-priority evidence in the AINode ModelRequest. The AINode page shows the mode and verified Captain source. Nimblings does not persist a reusable context bundle or configuration revision; a later start may differ after current project/Teammate/Tool/Skill changes. |
| `AINode Conversation Scope` | `config.conversation_scope` of an AINode without a Teammate: `run` (default when absent) or `visit`. | `run`: one anonymous Conversation for the node in the FlowRun; loops and Guard repairs continue it and a continued FlowRun keeps it. `visit`: each NodeRun of the node (including a Guard repair attempt and every NodeRun of a continued FlowRun) gets its own Actor and Conversation without earlier visits' history; Turns of the same NodeRun (tool loop, user answers, Pause/Continue, replacement, restart recovery) stay in it. Independent of `context_mode`. Refused with `teammate_ref`, since a Teammate has one Conversation per Session. |
| `AINode Context Resolution` | In-memory construction of one AINode Agent's current request context. | At Agent start/resume the Server reads its GraphSnapshot location, current project files, current Teammate and current Tool/Skill/MCP configuration. Those definitions do not hot-reload. The user's explicit Conversation model/effort selection is the narrow exception: it is resolved at each next model request boundary without changing the in-flight request or historical facts. A process-resumed Agent resolves current state again. Missing required configuration fails explicitly. This is not a database row. |
| `AINode Guidance Queue` | Durable FIFO of accepted user guidance for one nonterminal AINode Conversation. | It is not a mailbox or Message table. The immutable body is a ConversationItem, FIFO/admission belongs to a Command, and actual execution belongs to the applied Turn. Status and position are projections from those rows. Terminal or stale node tasks reject guidance for that task without writing Command/Item; the Conversation itself stays open for later visits and direct chat. |
| `TypeScriptNode` | A graph node that runs TypeScript logic. | Main place where Graph variables can be read/written under policy. |
| `ShellNode` | A graph node that runs shell commands. | Shell operation details show command, output summary, exit code, elapsed time, and content refs. |
| `ToolNode` | A graph node that invokes one explicitly selected tool. | `config.tool_name` is required and names the exact registered tool; no implicit tool selection from a label. Runtime availability, permissions and argument validation still apply. Render through operation/tool detail conventions. |
| `Edge` | An execution handoff between graph nodes. | One `kind: "execution"` connects source and target, optionally with a Decision condition and input name. The compiler infers single/XOR/AND endpoint groups, branch membership and loop boundaries; the runtime hands over the exact active upstream result. |
| `Conditional merge (XOR)` | Continuation of mutually exclusive paths. | Only the selected path arrives in this visit. This is an inferred target input rule, not an edge kind or a first-wins race. |
| `Parallel join (AND)` | Collection of one fork visit’s branches. | Waits for that visit’s branches to settle as succeeded, failed or skipped. A TypeScriptNode receives named results and outcomes; business code does not count arrivals. |
| `Guard` | Input/output/contract check associated with a node or boundary. | Guard is a clickable internal node area/status, not a separate graph node. |
| `Input Guard` | Guard applied before or around node input. | Click `In`/input area to inspect. |
| `Output Guard` | Guard applied before node output can be emitted/used. | Click `Out`/output area to inspect. |
| `Handoff Text` | The readable text of a NodeResult as seen by the next step. | For an AINode, ShellNode or ToolNode result `{ text, data? }` it is `text`; TypeScript reads the whole value as `ctx.handoff` or `ctx.inputs.<name>.value`. |
| `Graph Variable` | Small typed control-flow state declared by a GraphSnapshot and instantiated for each FlowRun. | `flow_variables` stores only the current restart-safe value and explicit set/unset bit for each FlowRun/name. The declaration/type comes from that FlowRun's Snapshot. Completed FlowRuns retain their final values, but Nimblings stores no within-run value history or copied last-writer identity. Good for flags, counters and branch decisions, not logs, reports, file bodies or diffs. |

## Execution Control Terms

| Term | Meaning | Notes |
| --- | --- | --- |
| `Pause` | Request the single Session-wide safe-boundary pause. | No new ModelCall, ToolInvocation, NodeRun, or queued item starts after the accepted Session fence. Already-started work finishes and commits; the Session is `Pausing` until its in-flight units settle, then `Paused`. Captain, Agents and all Graphs share this decision. A FlowRun additionally has its own Pause and Continue on its page. |
| `Continue` | Release the same Session-wide pause. | Continues eligible existing work without replaying completed model/tool work. It does not release Queue Hold, revive stopped work, or select recovery. This is distinct from `Resume`, which continues one interrupted reply in a new Turn. |
| `Stop` | Immediately end the selected execution scope: one Turn, one FlowRun, one background Agent or one background shell command. | The durable terminal fence is written before external cancellation. Abort provider streams, terminate the managed process trees of the scope, and signal cancellable tools. Late completion cannot commit after the fence. The stopped Captain Turn or FlowRun cannot Continue; existing internal terminal status may remain `cancelled`. Stop cannot undo external side effects that occurred before interruption. The Session-wide buttons are the next two terms. |
| `Session Stop` | The Stop button of the Session control area. | Ends every open Turn, cancels the active FlowRun, cancels queued notice commands and holds queues that have user input waiting. Background shell commands and Reminders keep running. It does not change Pause. The notices it held back reach each affected conversation once, as a summary, with its next real input. The background Agents a conversation started are stopped too: the summary names them, and no notice or notice Turn follows for them. |
| `Session Kill` | The Kill button of the Session control area. | Does everything a Session Stop does, and also stops every live background shell command and removes every Reminder. Until its cleanup has finished the Session starts nothing new. A step that cannot be confirmed stays visible for Retry or for the user's "Confirm it has ended". |
| `Interrupt` | The button next to Send that ends only the current reply of one conversation. | For Captain it ends the current Turn and what that Turn waits for in the foreground (a foreground command, a waiting foreground Agent, a foreground `graph.run`). Background commands, background Agents, Reminders and FlowRuns keep running. An interrupted Captain reply is not continued by itself: the page shows Resume and how many messages and notices are queued behind it. A Teammate's direct-chat reply cut off by a restart also shows Resume (`POST /sessions/:sessionId/agent-turns/:turnId/resume`); until it is resumed the Teammate is busy with reason `resume_pending`. |
| `Stop Summary` / `Stop Reminder` | What a conversation reads after a Session Stop or Kill held its notices back. | The summary (title "Stopped by you" / "Killed by you") is delivered with the next real input and lifts the hold. A notice Turn opened meanwhile reads only a reminder ("Stop reminder" / "Kill reminder"): the action, the counts, and that it is not a new Stop; a reminder lifts nothing. |
| `Reminder` | A one-shot timer a Captain or a Teammate outside any graph node sets for itself (`tool:captain.reminder_set`, 10 seconds to 7 days ahead, a one-line note of at most 200 characters). | When it comes due it arrives once as a Runtime Notice. It is a row of the `reminders` table (`reminder_id` is the id of the `reminder_set` call; `outcome` is `fired` or `cancelled`). Up to 3 may be waiting per conversation and 24 not-cancelled ones may be set since the last real input. `tool:captain.reminder_cancel` cancels one; a Session Kill removes all; a Session Stop, an Interrupt and a reopening do not. Setting one is refused for a Teammate bound to a non-terminal FlowRun. |
| `Move to background` / `Handback` | Turning a running foreground call into a background one. | The user's "Move to background" button (Captain's `shell.exec` and `graph.run` rows only) does it at once. `handback_seconds` on `shell.exec` (Captain or a Teammate outside any graph node, 30–1000 s) does it by itself if the command is still running after that time. The call returns "moved to background"; the command or FlowRun keeps running and its end is reported as a Runtime Notice. Interrupt and Session Stop do not stop it; Session Kill does. |

`Stop` must never name a resumable pause. Any AINode UI or document that
uses “Stop, then Continue” must expose that action as Pause/Continue or adopt the
terminal Stop definition. JavaScript/TypeScript cannot safely force-interrupt
arbitrary code running on the same event-loop thread; interruptible long-running
code must cooperate with a cancellation token or run in a terminable Worker or
child process.

## WebUI Terms

| Term | Meaning | Notes |
| --- | --- | --- |
| `App Shell` | Overall two-panel browser layout. | Left Panel + Main Panel + top tabs. |
| `Left Panel` | Navigation area. | Shows Captain, Teammates, Nimblings and Graphs. **Background** lists ongoing work and **Ended background** lists finished work. |
| `Main Panel` | Primary content area. | Shows tabs such as conversation, graph, FlowRun, operation detail. |
| `Tab` | Browser-local main-panel view. | Product URL stores only `session`; tab state and MRU order are local. Closing the active Tab focuses the most recently used remaining Tab, then Captain only as fallback. |
| `Pinned Tab` | Tab that cannot be closed. | Captain agent tab is pinned. |
| `Session Tree` | Left navigation tree for the selected Session. | It is a UI adapter over read models, not a raw ElementTree dump. |
| `Graph Canvas` | Read-only graph render surface. | Uses React Flow / XYFlow. Layout comes from AppServer graph visualizer data. |
| `Inspector` | Detail area for selected graph node/edge/guard. | A resizable/expandable region in the owning Graph surface; narrow layouts can stack it. |
| `Tool Row` | Compact inline representation of user-visible tool activity in a conversation or non-conversation runtime surface. | The caret expands the bounded Dropdown in place. When the per-tool matrix allows Detailed, a separate explicit action opens the de-duplicated Operation Detail. ModelCall and Policy records are not Tool Rows. |
| `Operation Detail` | Detailed tab/page for an allowed ToolInvocation or a non-conversation operation reached from FlowRun, Graph, Guard, or managed shell surfaces. | De-duplicate by operation id; tools without Detailed never show a dead action. |
| `Read State` | Loading/error/success/stale state for read-route data. | Managed by TanStack Query. |
| `Last Good Data` | Previously successful read data retained while reload/error occurs. | Prevents blanking useful UI on transient errors. |
| `Reload` | Refetch read routes. | Stale read state allows reload, not mutation. |
| `Reconnect` | Live transport recovery path. | Live/reconnect must invalidate/refetch read data; it should not replay mutation logic in browser. |
| `Selected` | Browser-local selected graph node/edge/guard/timeline row. | Not saved in product URL. |
| `Collapsed` | Compact display state. | Should show enough summary and elapsed/status. |
| `Expanded` | In-place detail state. | Expands vertically, not sideways. |

## Testing And Recording Terms

| Term | Meaning | Notes |
| --- | --- | --- |
| `Scenario` | One of the registered large, human-viewed product stories (`DEFAULT_SCENARIO_IDS` and `EXTENDED_SCENARIO_IDS`): Parallel Audit and Async Desk by default, HTTP Server and Art Gallery in the extended set. | Each is a complete multi-turn software outcome with strict Replay, real browser evidence, and independent visual review; the comprehensive stories are not Scenarios. |
| `Focused Comprehensive Test` | One of the real-runtime stories under `src/test/cases/comprehensive/` that proves a bounded cross-component capability. | It executes the Nimblings components and causal chain it claims, but it is not a large visual story and does not become one by using a replay fixture. |
| `Registered Scenario Input` | The two-file input under `src/test/data/scenarios/<scenario-id>/scenario.json` and `conversation.jsonl`. | It contains authored scenario state plus user/model conversation entries. Provider, model, API-key, capture-mode, and per-line hash provenance are not selectors or required normalized fields. Tool results, events, state, screenshots, and expected data are never injected as input. |
| `Model Response Fixture` | The only substitutable runtime fact in registered Scenario Replay. | A response may be captured from a provider or authored by an AI. In both cases it must answer the actual ModelRequest, use the exposed tool schema, be routed to the exact Captain/Graph/Agent channel coordinate, and be consumed exactly once. |
| `Recording` | A generic term for captured model responses and post-run evidence. | It is not itself the normalized two-file contract. Captured non-LLM evidence remains comparator/evidence and never becomes invented runtime input. |
| `Recorded Provider` | Replay-only deterministic adapter that supplies one prepared Model Response Fixture for the actual ModelCall. | It never calls a live model during strict Replay and never supplies planner, AINode runtime, tool, shell, file, MCP, storage/read-model, transport, or WebUI facts. |
| `Authoring Path` | The no-provider `replay:author` loop that runs real Nimblings until the next response is missing. | Each authorized authoring attempt exports its actual request, proves cleanup and returns `authoring_waiting_response`, not PASS. Responses are prepared one actual request at a time. |
| `Replay` | Running a registered Scenario with prepared model responses through real Nimblings runtime paths. | Strict Replay must consume every response exactly once and prove ModelCall → response tool call → real ToolInvocation/result → next ModelRequest. Large-Scenario completion additionally requires real browser and visual acceptance. |
| `Replay Path` | The normalized strict path that supplies only prepared LLM responses and treats all other expected data as post-run comparators. | It never calls a live LLM. Every claimed non-LLM layer executes through the normal Nimblings product path inside supported containment, or the attempt fails/blocks without a synthetic success. |
| `Replay Execution Policy` | Only the LLM response is substituted; every other claimed fact must come from normal Nimblings execution. | The runtime derives and verifies GraphSnapshot/FlowRun/NodeRun/attempt/Actor/Conversation/Turn/ModelCall identity for each actual call. Planner, Graph, Tool, Shell, File, MCP, storage/read-route, transport, WebUI, action, result, Event, state and cleanup facts are never authored as successful input. |
| `Replay Resource Supervision` | Explicit supervision of files, processes and ports for recording/replay, separate from ordinary shell commands. | The macOS and Linux backends report enforce/continuous/snapshot/unsupported capabilities, check protected paths, and verify cleanup of owned processes and ports. Hostile-code confinement and prevention before every side effect are outside the capability contract. See `docs/replay/sandbox-policy.md`. |
| `Golden File` | Stable expected output file. | The compiled Graph baselines under `src/test/data/golden/`. |
| `Evidence Artifact` | File that proves a runtime/UI fact. | Includes screenshots, DOM snapshots, graph metrics, traces, command logs, and scenario summaries. |
| `Independent Replay Review` | A reviewer who did not do the work performs a read-only Replay/evidence audit after local tests pass. | The reviewer checks actual ModelRequest/response/channel/ToolInvocation causality, strict response consumption, FlowRun node-level boundaries, separate AINode Conversation, evidence-derived tool rows, supported resource policy, cleanup, and the absence of invented non-LLM facts. Visual review is a separate required role for large Scenarios. |
| `Introspection Audit` | A ToolNode or AINode check that queries actual durable runtime evidence to verify that claimed operations really happened. | Use `tool:introspection.query` or an equivalent read-only introspection capability. The audit is evidence, not merely a note in metadata. |

## Cross-Product Term Mapping

These mappings help when reading about other agent products. They are not
Nimblings naming requirements.

| External Term | Product | Nimblings Mapping |
| --- | --- | --- |
| `Thread` | Codex / OpenCode | Usually closest to Nimblings `Conversation`, not top-level `Session`. |
| `Session` | Codex core | Usually a conversation runtime host, closer to Nimblings `Conversation` runtime than top-level Session. |
| `Turn` | Codex / Claude-like | Similar to Nimblings `Turn`. |
| `RolloutItem` | Codex | Similar to append-only event/item history. |
| `Tool Use` | Claude-like | Similar to Nimblings `Tool Invocation` / `Operation`. |
| `Task` | Claude-like Web | Do not introduce a separate Nimblings Task object; use Graph/FlowRun/NodeRun/Agent pages. |
| `Subagent` | Claude-like / Codex | Maps to a spawned Nimblings runtime Agent, possibly using a Teammate definition or a restricted Nimbling kind. The pre-existing Teammate definition itself is not the spawned child. |
| `Hook` | Claude-like | Similar evidence can inform guard/policy/operation display, but Nimblings uses its own guard and operation model. |

## Terms To Avoid In Product UI

These may appear in code/docs but should not appear as normal product UI labels:

- `DTO`
- `projection`
- `read model projection`
- raw storage table names
- raw SQLite/storage paths
- raw provider request/response
- `Model call`
- provider/model identifiers in ordinary conversation
- `Policy` or ability-policy decisions outside an explicit diagnostics surface
- `ServerPush`
- `target_updated`
- `content_delta`

## Maintenance Rule

When a name or meaning changes, update this file and the affected documents in
the same commit.
