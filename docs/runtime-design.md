# Runtime design

How Graphs, FlowRuns, actors and conversations work in the current
implementation. Source paths are relative to the repository root. Object names
are defined in [terminology](terminology.md); storage constraints in
[database design](database-design.md); background work, controls and recovery
in [async runtime](dev/async-runtime.md); what each actor's model request
contains in [prompt context matrix](prompt-context-matrix.md).

## Positioning

Nimblings is a browser-based workbench for a person working on a project with
agents. Captain can handle a simple task directly. When an agreement must hold
across steps, Captain can express it in a Graph that the user reviews before
execution.

The Graph fixes the control rules for a FlowRun. For example, a review verdict
can select an edge back to the author, with a counter bounding the number of
attempts. An AINode gives its agent a model loop and tools to produce the
result on which that decision depends. Two FlowRuns may produce different
verdicts while following the same routing rules. See
[Graph abstraction](#graph-abstraction).

## Objects and ownership

| Object | Responsibility |
|---|---|
| Workspace | The real project directory with its configuration and instruction files |
| Session | One SQLite database managed by one host process that holds an OS lifetime lock. Owns Graphs, actors and conversations |
| Graph | A stable identity. Each successful authoring step produces an immutable snapshot. Preview and version are public identities of snapshots, not extra tables |
| FlowRun | One execution of one snapshot. A Session has at most one non-terminal FlowRun. A terminal FlowRun is never changed; running again creates a new one |
| NodeRun | One real execution of a node in a FlowRun. Loops and repairs keep each attempt and its result |
| Actor, Conversation, Turn | An actor does work; a conversation stores its interaction; a Turn consumes one input and runs the model and tool loop. Queued input is not yet history |
| Operation, ToolInvocation | The lifecycle of an execution, and a tool request with its result. A model choosing a tool does not mean a handler ran |
| Event | `event_seq` orders business facts across FlowRuns, Turns and Operations in a Session. It is not a copy of conversation text and not a log the page must show |

The scheduler lives inside the host. After a reopening it restores from stored
facts and starts nothing by itself.

## Graph abstraction

This stance explains the compilation rules and the storage model, and is the
yardstick for new features.

- **Typed nodes with fixed contracts.** Each node kind has a defined input,
  output and execution contract. The compiler therefore knows which edges may
  connect which nodes, who can produce a result and who can write a variable.
- **No shared state.** Data lives in exactly three places: node results
  `{text, data?}` delivered along edges to named consumers; small typed FlowRun
  variables that only a TypeScriptNode writes; and an agent's memory in its
  conversation. Every result has a producer and consumers, so introspection
  and the FlowRun page can account for each one, and recovery can tell which
  external side effect has an unknown outcome.
- **Policy is in rules, not in node code.** Only TypeScriptNode writes
  variables; an AINode visit receives at most one non-empty string; a
  conditional join and a parallel join cannot be mixed in one input group; a
  loop needs a Decision exit; parallel branches have separate results and
  Teammates; guards repair along declared relations.
- **An AINode does not know the Graph.** The model inside it sees a fixed
  work description and this visit's message. It completes, fails, or asks in
  text. Captain writes node tasks as business instructions for someone who has
  never seen the Graph: no node names, edges or neighbouring steps.
- **Only stable things are written into a Graph**: responsibilities,
  standards, budgets, output locations. Data for one FlowRun arrives through
  `initial_variables` and is turned into messages by a TypeScriptNode.
  FlowRun state lives in FlowRun variables; work products are files, and variables
  hold only their paths.

Proposals that add shared writable state, a universal node or arbitrary jumps
at run time trade accountability for expressiveness and are declined by
default. New abilities are added as typed nodes, named results and
compile-time rules.

Implementation: `src/graph/definition/connectionRules.ts`,
`src/graph/validation/validate.ts`,
`src/graph/structure/loopJoinAnalysis.ts`,
`src/graph/validation/soundness.ts`.

<a id="edge-execution-decision"></a>

## Edge and node execution protocol

Graphs use one edge kind, `execution`.

**The Graph describes connections; the compiler recognizes structure; the
runtime schedules; nodes do the work.**

| Layer | Responsibility |
|---|---|
| Node kind and configuration | What this step does, what it accepts and produces |
| Edge | An execution hand-over from one node to another, with an optional branch condition and input name. It delivers the upstream result |
| Compiler | Analyses node contracts and edges together; pairs forks with joins, finds branch members and loop boundaries, rejects ambiguous structure, and produces the internal execution plan |
| Runtime | Follows the plan: selects branches, starts runnable nodes, waits at joins, delivers results, and keeps the identity and outcome of every visit |
| Code or AI inside a node | Business computation only. It never counts arriving edges, polls other nodes or maintains scheduling identities |

The same wiring shape means different things depending on the nodes:

| Structure | Derived rule |
|---|---|
| A Decision with conditional edges to several branches | Conditional fork: one branch is chosen. Where its branches meet, the chosen path continues |
| A TypeScriptNode to several branches that later meet in a TypeScriptNode | Parallel fork and join: branches that received a task start; the join runs once all of this fork's branches have succeeded, failed or been skipped |
| A structured back edge into an earlier node | Loop: the same nodes and edges, with a new visit and result boundary each time |

Five situations, one edge kind: plain connection, conditional fork, parallel
fork, conditional join, parallel join. Fork and join are roles the compiler
derives; authors do not declare them. An input name does not change where a
fork or join is.

```yaml
edges:
  prepare_1 > work_1:
  work_1 > choose_1:
  choose_1 > repair_1: {case: revise, input: feedback}
```

`repair_1` receives the business result of `work_1`. The condition `revise`
only selects the route; `input: feedback` only names the result.

Structure is fixed at authoring time; which branch ran, which branches got a
task and which round this is are recorded by the runtime. A result from an
earlier round, or from another fork, never satisfies the current join.

## Authoring and running Graphs

Captain uses `graph.create`, `graph.update`, `graph.restore` and `graph.run`.

- **Source text.** Captain writes YAML: nodes keyed by id with their fields,
  edges keyed by `source > target`. It is parsed by `src/graph/source/`,
  validated, compiled and saved as a snapshot with its source. Creation and
  update accept only source text.
- **Update.** `graph.update {base, replacements | source}`: `base` is the
  latest preview or a rejected candidate; each `old_text` must occur exactly
  once. A candidate that fails compilation is stored as rejected with line
  numbers, and its id is the base of the repair.
- **Validation** covers schema, topology, block structure, embedded
  TypeScript, variable declarations and types. Failure is a correctable tool
  result; only success saves a snapshot.
- **After a save in the same Captain Turn**, the next response may contain only a
  single `graph.run`, a single `captain.reminder_set`, or a limited number of
  further `graph.update` calls, unless a rejected candidate is being repaired.
- **Captain does not run by default.** After building or changing a Graph, Captain
  explains it and the user presses **Run**. When the user asks to run it, Captain
  runs once and reports. After a failure Captain reports the cause and its
  proposal; it changes and reruns only if the user asked for that. This is a
  prompt rule, not a program check.
- **Execution modes.** `graph.run` in `foreground` (default) blocks the tool call
  until the FlowRun is terminal; `background` returns at once. See
  [Captain waiting for a FlowRun](#captain-waiting-for-a-flowrun). Captain's `graph.run` is
  never queued: any state that prevents immediate start is refused.
- **Snapshots are fixed per FlowRun.** A running FlowRun keeps its snapshot; a later
  version does not change earlier FlowRuns.

### Templates

Reusable shapes are kept out of Captain's standing prompt and fetched on demand.
Built-in YAML is in `graphTemplates/`; project templates are in
`.nimblings/graphTemplates/`. Captain uses `graph.template.list`, `.get` and
`.save`. A Graph refers to a template with `templates.<alias>.from:
id[@version]`; the server expands it and freezes the template text in the
snapshot, so later library changes do not alter saved Graphs. Templates never
decide the size of a task, its checks or its number of runs; the user's
request does.

### Block structure

The compiler checks loops, conditional branches, parallel sections and their
combinations, and the runtime uses the same structure.

- Every node is reachable from Start; every node except End has an outgoing
  edge.
- A loop is entered only at its head, back edges point only to the head, and a
  loop is left only through a Decision branch. The loop's name is the head's
  `loop_label` (one line, at most 20 characters).
- A node with several inputs is either a conditional join of one Decision's
  branches or the TypeScriptNode that ends parallel branches, never both.
- A token-flow check over Decision choices and parallel arrival orders rejects
  structures that would wait forever, start twice, finish before all branches
  arrive or never reach an end. Diagnostics name the choice and the node, and
  put the specific parallel error first.
- One Start; one or more Ends, each with a distinct label when there are
  several. Reaching any End is success; only a node error is failure. A
  parallel branch cannot go directly to an End.
- Edge labels are allowed only on Decision edges and back edges.

### Parallel branches

- Apart from Decision, only a TypeScriptNode may connect to several targets;
  it is the fork. All branches meet in one TypeScriptNode, the join
  (`src/graph/structure/parallelSections.ts`).
- The fork returns a JSON object keyed by branch name. A branch whose value is
  missing or null is not started in this round. The first node of a branch
  receives only its own value.
- The join runs once after every started branch has delivered a result or
  failed. It reads `ctx.inputs.<branch>.status`: `succeeded`, `failed` or
  `skipped`. A failed node ends only its branch.
- Branches run concurrently. AINode, ShellNode, ToolNode and Decision
  nodes may run at the same time; only one TypeScriptNode runs at a time.
  Nodes bound to the same Teammate start one after another.
- The program does not infer which files a branch may touch. Captain's prompt
  tells branches to use their own files and to change shared files after the
  join. A node's `files` ability can restrict paths.

### Node abilities

A node's `ability_request` does not change what the AINode sees. Tool list,
tool descriptions and skills are given by the default abilities (the Session's
AINode policy, narrowed by the Teammate). The node's request is checked at
call time and refused with an explanation. See [tools](dev/tools.md).

## Actors and context

| Actor | Specific content and authority |
|---|---|
| Captain | The Session's overall task; Graph and Teammate tools |
| Teammate instance | Reusable instructions, allowed abilities, optional model and effort. One conversation per Session; one Turn at a time, first in first out; cannot hand a task to itself |
| AINode | The node task, one line per visit, this visit's string input, the complete, fail and question tools, read-only variable tools. No Graph authoring. Runs in its Teammate's conversation when bound |
| Agent without a Teammate | The anonymous executor of an unbound AINode. `agent.spawn` does not create new ones; an existing one can be continued |
| Nimbling | The smallest agent: created for one task, returns its last reply to its starter, cannot spawn |

All share the base prompt, the real project directory and instructions, their
allowed tools, and their own history and tool results.

An AINode's `context_mode`:

- `fresh`: no Captain conversation; project instructions, the node task, this
  visit's input and the conversation's own history.
- `fork_captain`: adds what had happened in Captain up to the authoring point of the
  snapshot, filtered of Graph authoring calls, within a budget.

`config.conversation_scope`, for AINodes without a Teammate:

- `run` (default): one conversation per node per FlowRun; loop re-entry and guard
  repairs continue it.
- `visit`: a new actor and conversation for every NodeRun, for independent
  items.

### Teammate conversation and node rooms

An unbound AINode can delegate in the foreground to a Teammate bound
to the same Graph, for example to resolve a dispute between parallel checks.
Once a named Teammate appears in the node's Turn chain, neither it nor its
descendants can delegate to another Teammate, even through an existing
Agent ID. The Teammate can do the work itself or omit `target` to start
a foreground Nimbling when allowed. The refusal code is `teammate_spawn_forbidden_in_graph`.

- A Teammate's conversation is created at first use and never closed. Every
  AINode visit, delegated task and direct chat opens a new Turn in it, and
  each Turn keeps its exact node run or spawn lineage.
- A reviewing node must not use the Teammate whose work it reviews; it would
  remember having written it.
- Because one conversation spans many visits, an AINode request only grows at
  the end: history is rebuilt from the database in Turn order for every model
  call (`src/execution/flowRuns/nodes/aiNodeModelHistory.ts`).
- The **room** a Teammate is in is derived from stored facts
  (`src/storage/conversations/conversationRoom.ts`) and survives restarts: working in a
  node, waiting for a questionnaire answer, waiting for a written reply, or
  outside any node. A message to the Teammate is routed by its room
  (`src/server/conversations/conversationMessageRouting.ts`): guidance, replacement of
  the questionnaire answer, the reply, or direct chat.
- One conversation runs one Turn at a time in `turn_ordinal` order. A paused
  node Turn does not block later chat.

## Node input and output

- **Hand-over.** A node reads the exact results delivered along the path that
  was actually taken. TypeScriptNode and Decision code read `ctx.handoff`,
  `ctx.handoffText` and `ctx.inputs.<name>`. A Decision records its choice and
  passes on the original business result.
- **An AINode receives a string**: a TypeScriptNode's string, the `text` of
  an upstream AINode, or an InputNode answer. The compiler traces possible
  producers through Decisions and back edges and rejects a Shell or Tool
  object reaching an AINode. With no non-empty message the AINode works from
  its fixed task.
- **`ai_node.complete`** returns `{text, data?}`. `text` is required. With a
  `data_schema`, `data` carries the details and `text` only summarizes. A
  reply without a completion call is a message to the user, and the node waits
  for an answer.
- **ShellNode and ToolNode** results are also `{text, data?}`. A ShellNode
  command may insert simple variable values with `{{var.name}}`.
- **Shell results for models** start with exit code and wall time, followed by
  the merged output, truncated to head and tail. A foreground command without
  its own time limit stops after 120 seconds.
- **Guards** are checks at a node boundary, not business nodes. A guard
  rejection links a repair attempt to the same visit and keeps that visit's
  input.

### Asking the user

The input route depends on the state of the node's conversation room.
A written AINode question leaves the node visit open after its Turn ends.
A questionnaire leaves a pending input request and a waiting Turn.
`user.input_request` must be the only tool call in its response. It offers
one to three questions with two or three options each and a free-text choice.

| State and user action | What receives the input | What can run next | Verification |
|---|---|---|---|
| Answer an InputNode's fixed question | The InputNode takes the answer as its result. | The scheduler can pass the result downstream. | [Fixed question and result](../src/test/cases/unit/bun/server/flowParallelQuestions.test.ts) |
| Reply to a written AINode question from its node or bound Teammate page, or use the node's Continue action | A new Turn receives the input on the same node visit. | The owning FlowRun is woken. The Turn can start while a sibling is still working. | [Room route, sibling state and retry combinations](../src/test/cases/unit/bun/server/aiNodeConversationRooms.test.ts) |
| Submit the questionnaire form | The answer is recorded against the pending request. The waiting Turn receives its tool result. | The control service signals the owning FlowRun. Other branches keep their own waits. | [Questionnaire answers across branches](../src/test/cases/unit/bun/server/flowParallelQuestions.test.ts) |
| Send a new room message in place of a pending questionnaire | The replacement action cancels the request and starts a replacement Turn on the same visit after cleanup. | The replacement Turn receives the new instruction. | [Questionnaire replacement from either page](../src/test/cases/unit/bun/server/aiNodeConversationRooms.test.ts) |
| Send a message from the AINode page while the node is working | The message becomes Guide for the active Turn. | The Turn consumes it at a safe model-request boundary. | [Guidance while a node works](../src/test/cases/unit/bun/server/aiNodeConversationRooms.test.ts) |
| Queue an input for later | The queue owns the command until application. Hold defers consumption. | Release permits consumption when the target is eligible. The current Turn keeps its own input. | [Conversation input order](../src/test/cases/unit/bun/execution/teammateConversationInputOrder.test.ts) |
| Answer a questionnaire while its recovered FlowRun is paused | The request becomes answered. The FlowRun, node and Turn stay paused. | FlowRun Continue lets the waiting Turn use the saved answer once. | [Answer before Continue](../src/test/cases/unit/bun/server/flowParallelQuestions.test.ts) |

Captain and the FlowRun page list individual blocked nodes. The FlowRun as a whole
waits for input when every unfinished branch is waiting. To trace a reply,
match the next model request to the asking node's `node_run_id` to verify execution resumed. For the corresponding page reads, see
[state changes and page refresh](webui-layout-and-interaction.md#state-changes-and-page-refresh).

### FlowRun variables

- The set of variables is declared in the Graph and fixed: name, type
  (`string`, `number`, `boolean`, `json`) and optional initial value.
- Only a TypeScriptNode that declares `writes_variables` writes them. Writes
  of one execution are applied together, and only one TypeScriptNode runs at
  a time, so parallel branches do not overwrite each other.
- AINodes read them with `flow.variables.list` and `flow.variables.get`,
  scoped to the current FlowRun by the runtime.
- `graph.run` accepts `initial_variables` for that one FlowRun.

## Captain waiting for a FlowRun

A FlowRun's result reaches Captain in exactly two ways: the return of `graph.run`,
or a FlowRun-ended notice. Captain has no waiting tool.

- **Foreground `graph.run`** returns at the terminal state, or early when a
  runtime notice needs Captain. Node failures and node questions in between do
  not return it and do not call the model. Waiting costs no tokens. Messages
  sent to Captain meanwhile are queued.
- **Every terminal FlowRun owes Captain one notice** unless the
  `graph.run` result already delivered it. This includes FlowRuns started by
  Captain or through **Run**, **Restart** and **Continue from here**.
- Captain does not answer questions on behalf of the user, change the Graph or
  rerun it while waiting.

Implementation: `src/storage/flowRuns/flowAttentionFactOwner.ts`,
`src/server/captain/captainFlowRunWait.ts`; text in
`src/prompts/flowAttention.ts`.

## Continue from a step

`graph.run` with `continue_from_node_run_id`, or **Continue from here** on the
FlowRun page, starts a new FlowRun from a chosen node execution of a finished FlowRun.

- The continuation point is the moment that execution became ready. The new
  FlowRun uses a version of the same Graph, by default the selected one, so the
  Graph can be repaired first.
- **Progress is referenced, not copied.** The new FlowRun sees the old FlowRun's
  executions that succeeded before the continuation point, plus its own.
  Failed executions, and executions that completed after the point, are not
  inherited and run again.
- **Variables are restored to their values at that point.** Besides the latest
  value, the start values of every FlowRun and every successful TypeScriptNode
  write are recorded, so the state at the continuation point can be rebuilt
  (`src/execution/flowRuns/flowContinuation.ts`). The latest values are wrong whenever the
  user goes back several steps or parallel branches progressed past the point.
- **Files are not rolled back.** Repairing files or scripts is done before
  continuing.
- Conversations: a Teammate continues across FlowRuns anyway; an unbound node
  with `run` scope reuses its conversation; `visit` scope starts anew.
- The FlowRun page states which FlowRun and step are continued and lists the kept
  steps.

## Input, queue and guidance

| Action | Meaning |
|---|---|
| Send | Stores ordered text and images with an idempotent command; runs or queues according to state |
| Edit, Cancel, Reorder | Manage queued input that has not been applied; the replacement relation stays traceable |
| Guide | Puts one input into the running Turn at the next safe boundary before a model request. Shown once in that Turn when applied |
| Run now | Stops the current work, cleans up and applies the input. In a node room a new Turn continues the same node; the FlowRun is not paused |
| Hold, Release | Stop or resume consumption of a queue; accepted input and its order are kept |
| Pause, Continue | Pause or resume execution coordination of the Session |
| Stop, Stop FlowRun | Request termination of the target and clean up; history is kept. Success is not shown before the terminal state is confirmed |
| Resume, Abandon | For a Turn cut by a host close or kill. Resume opens a new Turn; a terminal record is never turned back to running |

- Guidance is accepted for a started Turn that is running or waiting on a
  tool, an agent or input. It is applied in admission order as an ordinary
  user item after the items the Turn has already produced. A compaction call
  never carries guidance.
- After Interrupt, Stop, Kill or an exhausted budget, unconsumed guidance
  needs a new target. Pause keeps it.
- Item insertion order differs from Turn application order. Transcript and
  model history are organized by Turn, then by item within the Turn, so queued
  input never enters an earlier Turn's request.

Implementation: `src/storage/commands/commandQueueState.ts`,
`src/storage/conversations/turnSteerModelStart.ts`,
`src/storage/conversations/turnInterruptFactOwner.ts`,
`src/server/conversations/queueCommandHandlers.ts`.

## Tool failures and limits

- An error a model can correct — arguments, visibility, call combination or
  order — is saved as a failed tool result and returned in the same Turn. The
  message names the offending argument, the legal values or nearest real
  candidates (`src/core/util/nearestNames.ts`) and the next step.
- A batch of spawns that fails validation starts none of them.
- Real internal errors, explicit failures, permission and budget limits can
  still end execution.
- Protection limits: ten consecutive failures on the same real target, and
  500 executions of one node per FlowRun. Total model and tool work is
  unlimited by default.
- Local reads have no time limit but are cancellable.

## Context management

Captain and named Teammates keep an optional Project Teammate catalog just
after project material, before node tasks and history. Captain sees active
definitions. A Teammate sees peers only when its stable tool list permits
delegation to Teammates, even when a particular task narrows execution.
The catalog uses IDs, names, tags and short descriptions, capped at 6,000
UTF-8 bytes. An empty catalog adds no block. The first Turn stores the
baseline. Later changes to project material, the catalog or the agent's own
definition arrive as a `context_change` at the next Turn without rewriting
the prefix. Compaction rebases these texts and drops their old updates.
Saved Graph revision notices remain relevant to the checkpoint.

Limits come from the model table (`src/core/limits/modelLimits.ts`): window, maximum
output, usable percentage (default 95), compaction percentage (default 90) and
a per-result cap (default 10,000 tokens).

- **Ledger.** Real usage of each model call is stored; the next call is judged
  from the last response's total plus an estimate of what was added
  (`src/storage/conversations/contextLedger.ts`).
- **Compaction, never rolling deletion.** When the ledger reaches the
  compaction point and enough history can be summarized, the same model first
  writes a continuation checkpoint from the request that was about to be sent;
  then the normal call proceeds. Captain, AINodes and delegated agents use the
  same procedure.
- **At the start of a node visit**, a conversation that already uses 30% of
  the window is compacted first, so a long-lived Teammate does not carry its
  whole history into every node.
- **The node-task block** — the tasks of all nodes of this Teammate in the
  current Graph — sits after the project instructions and before checkpoint
  and history, and is never summarized. When the Graph changes, older content
  is compacted with the old block before the new block is stored.
- **Changed project instructions or Teammate definitions** are recorded as a
  diff item at the start of the Turn that notices them; the baseline at the
  front of the request stays unchanged.
- **After a checkpoint** the following stay verbatim: this visit's block and
  input, tool results that no successful normal call has read yet, and the
  last user message or newest guidance.
- **If it still does not fit**, the step fails with an explicit context code.
  A provider "too long" error triggers one compaction and one retry, never an
  endless loop. The only refusal before any model call is when the fixed parts
  plus the output reserve exceed the window, which is a configuration error.
- **Earlier tool call arguments** are repeated verbatim in later requests; an
  argument object above 64 KiB has its longest string replaced by a
  placeholder.
- **Tool results** are truncated to the per-result cap before sending: command
  output keeps head and tail, file reads keep continuation coordinates,
  Introspection uses the structured projection. 64 KiB is the hard cap.
- **Stored from a response**: reasoning items in response order for replay to
  the same model, refusals as assistant text marked as refusal, and
  incomplete responses with their stop reason.
- **Web search** is an ordinary tool executed by the program;
  **`web.fetch`** refuses private and loopback addresses.

Read strategy and the repeated-read reminder are in
[introspection](introspection.md).

## Session naming

When the first input creates the Session, a separate request to the default
agent model summarizes that input into a short title. It is not a Turn and
does not enter any context. The title replaces the initial one only if the
user has not renamed the Session. It runs only with real providers.

## Teammate avatars

`src/teammateIcons/teammate-icons.json` groups the Teammate avatars by
meaning (implement, test, review, research, plan, write, general). When a
Teammate is created or updated with `ui.icon_meaning`, the registry picks an
unused avatar of that meaning, then any unused one. Each avatar has a priority.
The registry uses the highest available priority in the selected pool and
breaks ties deterministically by Teammate ID. Planet and moon avatars have
the lowest priority. People may choose any catalog avatar in the Teammates
manager.
If a saved avatar is unavailable, the Teammate uses automatic selection.
Nimblings use a separate set of sixteen avatars. A new Nimbling's random
Conversation ID selects an avatar and keeps the assignment stable when reopened.
