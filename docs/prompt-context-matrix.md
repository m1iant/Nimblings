# Prompt context matrix

What each kind of actor's model request actually contains: which context
sections, from where, in what order, with which tools. This describes the
current implementation. **Any change to prompt text, assembly order, tool
scope, skills or history sources must update this page in the same commit.**

The fixed text and templates are in `src/prompts/text.ts`; tool descriptions
are in `src/prompts/toolPrompts.ts`; both are exported through
`src/prompts/index.ts`. See `src/prompts/README.md` for how prompt files are
organized and what must be re-pinned when they change. Which actor may call
which tool is in [tools](dev/tools.md).

## The five actors

Captain; a Teammate; an AINode agent (an AINode without a Teammate); a
delegated agent without a Teammate; a Nimbling.

A Teammate has one conversation per Session. Its AINode visits, direct chat
and delegated tasks use **the same instructions, the same tools and the same
history renderer** (`buildConversationTurnRequest` in
`src/execution/agents/teammateConversationRequest.ts`), so switching between node work
and chat does not break the provider cache prefix. The same holds for a node
agent.

`agent.spawn` selects the worker by `target`: omitted or `new` creates a
Nimbling, `teammate` addresses a Teammate, `agent` continues an existing
agent. It never creates a new general agent, and it rejects `requested_kind`.

An unbound AINode can delegate in the foreground to a Teammate bound
to the same Graph, for example to resolve a dispute between parallel checks.
Once a named Teammate appears in the node's Turn chain, neither it nor its
descendants can delegate to another Teammate, even through an existing
Agent ID. The Teammate can do the work itself or omit `target` to start
a foreground Nimbling when allowed.

## Sections by actor

"Yes" means the section is included. Dynamic text is not disguised as a
constant.

| Section (names in `src/prompts`) | Captain | Teammate | AINode agent | Delegated agent | Nimbling |
|---|---|---|---|---|---|
| General rules: `NIMBLINGS_GENERAL_PROMPT` | Yes | Yes | Yes | Yes | Yes; `NIMBLING_BASE_PROMPT` contains only this |
| Terms and how AINode work arrives: `NIMBLINGS_TERMS_PROMPT`, `AI_NODE_WORK_PROMPT` | Yes; Graph, FlowRun and node kinds are added in the Captain overlay | Yes; no Graph, node kinds, edges or branches | Same | Same | — |
| Captain role and Graph authoring: `CAPTAIN_ROLE_PROMPT`, `CAPTAIN_AGENT_ROLE_OVERLAY`, `CAPTAIN_GRAPH_AUTHORING_PROMPT` | Yes; how results move along edges is written only here | — | — | — | — |
| Identity: `TEAMMATE_IDENTITY_PROMPT`, `AI_NODE_AGENT_IDENTITY_PROMPT`, `SPAWNED_AGENT_PROMPT`, `NIMBLING_ROLE_PROMPT` | — | "You are the Teammate X." plus the definition | "You do the AINode task X." | Finish the delegated task for the parent; answer the user if the user continues the chat | Nimbling role |
| Project material: `SESSION_PROJECT_PROMPT` | Session, project directory, `AGENTS.md` (or `nimblings.md`) | Same without Session | Same | Same | Same |
| Project Teammate catalog | Active definitions when present. Baseline plus `context_change` | Other active definitions only when the conversation's `listPolicy` permits `agent.spawn` for Teammates. Same baseline and updates inside and outside nodes | — | — | — |
| Node tasks: `NODE_TASKS_PROMPT` with `NODE_DATA_SCHEMA_PROMPT` | — | "Your tasks": the tasks and schemas of every AINode bound to this Teammate in the current Graph. After project material, before checkpoint and history; once per conversation; never summarized | This one node only | — | — |
| Visit opener: `AI_NODE_VISIT_PROMPT` | — | One line per node entry naming the task handed over; a continuation note on the first entry of a continued FlowRun | Same | — | — |
| Delegated task opener: `DELEGATED_TASK_PROMPT` | — | One line before a task from another actor: the last reply is returned to the sender | — | — | — |
| This visit's message | — | The single non-empty string delivered by the execution path, or `AI_NODE_NO_MESSAGE_TEXT` | Same | The delegated input | Same |
| Results of spawned agents | The real tool result of the parent's own call | Same | Same | Same | Does not spawn |
| Own conversation and tool results | Executed history, current input, results of this Turn. Earlier tool calls are repeated with their arguments as written | The whole conversation's history | Same | Same | Same |
| Skill catalog: `AVAILABLE_ABILITIES_PROMPT` | When configured | By default abilities, identical for every kind of Turn | Same | When configured and allowed | Same |
| Loaded skills: `LOADED_SKILL_PROMPT` | In the real `skill.load` result | Added after loading, within tool scope | Same | Same | Same |
| Runtime notices rule: `OUTSIDE_GRAPH_NOTICES_PROMPT` | Yes | Only in direct chat and tasks outside a Graph | — | — | — |
| FlowRun ended: `FLOW_TERMINAL_NOTICE_TEXT` | One notice per terminal FlowRun unless the waiting `graph.run` returned it | — | — | — | — |
| Result format and completion tools: `AI_NODE_OUTPUT_PROMPT` | Ordinary assistant text and tool calls | Yes, in every kind of Turn | Yes | — | — |
| Compaction: `CONTEXT_COMPACTION_REQUEST_PROMPT`, `CONTEXT_COMPACTION_RESULT_CONTRACT` | The request about to be sent, with a final "Context checkpoint request" user message and `tool_choice: "none"` | Same, plus compaction at the start of a visit | Same | Same | Same |
| Repeated-read reminder: `TOOL_READ_PROGRESS_PROMPT` | A user message placed last when the condition holds; never in instructions | Same, current Turn only | Same | Same | Same |

Rules that hold for all actors:

- A Turn that ended without any non-compaction model call answering its input
  does not enter later requests (`src/storage/conversations/unansweredTurn.ts`).
- The base instructions ask for a short announcement before using tools and
  visible progress during long work. OpenAI assistant messages keep their
  `phase` (`commentary` or `final_answer`).
- The repeated-read reminder compares the last 12 model calls with tool
  results and fires when the same selection returned the same information in
  at least five decisions. It covers file reads, search and introspection;
  shell is excluded.
- The self-check clause in the general rules: run the given checks first, then
  a few cases from the specification that they do not cover; fix failures;
  stop when they pass; ask another agent to review only when the user or the
  task requires it.
- Large HTML or PDF documents are converted to plain text under
  `$NIMBLINGS_SCRATCH_DIR` and read via `@scratch/`.

## Tools in the request

Tool descriptions stay with their tools; this table does not imply one large
prompt.

| Tool description group | Captain | Teammate | AINode agent | Delegated agent | Nimbling |
|---|---|---|---|---|---|
| Graph `create`, `update`, `restore`, `run` | When allowed; `list` and `inspect` are not given to the model | — | — | — | — |
| File, image read, search, shell | Registered and allowed | Listed when the Teammate allows them; identical in node, chat and delegated task | Listed by default abilities | Registered and allowed | Registered and allowed |
| Introspection `graph`, `flow`, `query`, `overview` | Registered and allowed; full schema | Registered and allowed; reduced `graph`, `flow`, `query` schema | Same | Same | Same |
| Skills | Catalog, `load`, `resource.read` when configured | Same, filtered | Same | Same | Same |
| `agent.spawn` | When allowed | By Teammate abilities, foreground Nimblings only during node work | Foreground Nimblings or same-Graph Teammates | An existing agent may; no new general agents | None |
| Teammate tools | When allowed | — | — | — | — |
| Graph template tools | Yes | — | — | — | — |
| `ai_node.complete`, `ai_node.fail`, `flow.variables.*` | Not provided | Listed in every Turn; callable only in a node visit | Listed; refused after the node has ended | — | — |
| `user.input_request` | When allowed | Registered and allowed | Same | Same | Same |
| Web, image generation, MCP | When connected and allowed | Same | Same | Same | Same |

- A node's `ability_request`, and "no completion outside a node", are enforced
  at call time and never written into the request.
- Teammate tools are limited to Captain twice: the definitions are marked
  `requires_captain_actor`, and the call checks the real actor record.
- Captain's tool definitions are never removed after a Graph was saved. Instead,
  after a successful save in the same Turn the program admits only `graph.run`,
  `captain.reminder_set` or a limited number of `graph.update` calls, each alone
  in its response, and returns `captain_graph_run_or_reply_required` for anything
  else, until `graph.run` has been admitted or a rejected candidate is being
  repaired.
- The reduced introspection schemas keep `required` and the `view` enum; the
  server still validates against the full schema.

## Texts for asynchronous work

Shown to Captain and to Teammates outside a Graph, who share the same
asynchronous tools.

| Text | Content | Source |
|---|---|---|
| `OUTSIDE_GRAPH_NOTICES_PROMPT` | A runtime notice is a fact from the runtime, not the user's words, and authorizes nothing by itself | `src/prompts/text.ts` |
| `graph.run` description and `mode` | Foreground waits for the terminal state and returns early only for a runtime notice; background returns at once | `src/prompts/toolPrompts.ts` |
| `FLOW_TERMINAL_NOTICE_TEXT` | State, who started the FlowRun, one-line result, "this is a result notice, not a new instruction"; failed node and definition on failure | `src/prompts/flowAttention.ts` |
| `agent.spawn` `mode` | Foreground returns the agent's result; background returns the actor id and the result arrives as a notice | `src/tools/builtins/agentSpawn.ts` |
| `AGENT_SPAWN_NOTICE_TEXT` | Which agent, which spawn, first line of the task, outcome and result | `src/execution/agents/agentSpawnNotices.ts` |
| `shell.exec` `mode`, `handback_seconds` (30–1000) | Background waits only for readiness; the end is always notified; hand-back moves a long foreground command to the background | `src/prompts/toolPrompts.ts` |
| `captain.reminder_set`, `captain.reminder_cancel` | One-shot reminder, 10 seconds to 7 days, note up to 200 characters; do not poll things that already notify | `src/prompts/toolPrompts.ts` |
| `agent.stop`, `shell.stop` | Stop one background spawn or command; the starter is told it was stopped | `src/prompts/toolPrompts.ts` |
| Command-ended and reminder notices | `[Runtime notice, not a user message]` with the source and outcome | `src/execution/agents/captainRuntimeNotices.ts` |
| Stop and Kill summary and reminder | See [async runtime](dev/async-runtime.md#controls) | `src/storage/sessions/sessionStopFactOwner.ts` |
| Reopen report attachment, `restart.resolve` description and refusals | See [async runtime](dev/async-runtime.md#reopen-report) | `src/prompts/reopenReportCaptain.ts` |

Several results due for the same idle conversation are combined into one
notice input, each part labelled with its source. A running Turn receives them
one by one as system items.

## Request options

Adapters: `src/model/providers/openai/responsesRequestBody.ts`,
`src/model/providers/anthropic/messagesRequestBody.ts`.

| Option | Value | Reason |
|---|---|---|
| `store` | `false` | History is kept locally and sent in full; nothing depends on the provider storing responses |
| `previous_response_id` | Not used | History is built from local items |
| `include` | `reasoning.encrypted_content` | The only way to get replayable reasoning with `store: false` |
| `reasoning.effort`, `reasoning.summary` | From the model selection; `summary: "auto"` where supported | The summary is the only reasoning text shown to people |
| `prompt_cache_key` | Derived from the conversation | A stable prefix lets the provider cache hit |
| `max_output_tokens` | The output reserve of the budget | Input budget plus output limit never exceeds the window |
| `instructions` | System and developer sections combined | Base rules, role, ability catalog, Graph rules and output contract are policy-level |
| `input` | Native messages, tool calls and outputs, reasoning items | History is not flattened; tool history stays visible and the prefix stable |
| `truncation` | Not `auto` | Compaction is done locally by checkpoint; silent truncation would break traceability |
| Anthropic `system` | System blocks with ephemeral cache control | The matching prefix cache |

Reasoning items are replayed only to the provider and model that produced
them and are dropped when the model changes. After final serialization the
OpenAI adapter records `model_call.request_diagnostics`; it is not model
context.

Message roles: base instructions are system; role, identity, ability catalog
and output contract are developer and go into `instructions`; project
material, node tasks, visit openers, guard repair context, upstream input and
history are user or developer items in `input`.

## Actual order

The model reads instructions, then tool definitions, then input.

Captain (`src/turnLoop/captainModelRequest.ts`):

```text
base instructions
Captain role overlay
runtime notices rule
skill catalog (when present)
Graph authoring rules
Graph authoring examples (a separate section)
Session and project material (baseline)
Project Teammate catalog (baseline, when present)
executed history (a checkpoint replaces older history when recorded)
change note (project material, Teammate catalog or saved Graph revisions, when changed)
current input
this Turn's assistant content and tool results
Graph repair note (only after a rejected candidate; last user message)
repeated-read reminder (always last)
```

Teammate and AINode agent (`src/turnLoop/aiNodeTurnRunner.ts`
for node visits, `src/execution/agents/teammateConversationRequest.ts` for chat and
delegated tasks):

```text
base instructions
identity
Session and project material (baseline)
Project Teammate catalog (baseline, when present)
node tasks
checkpoint and the last retained result
earlier Turns (each: change note, visit or task opener, input, output and tools)
this Turn (change note for project material, Teammate catalog or definition, then opener and input)
runtime notices rule (chat and tasks outside a Graph only)
skill catalog
loaded skills
result format and completion tools
```

- **The request only grows at the end.** Visit and task openers are stored as
  items of their Turn and replayed byte for byte. Node tasks, project material, the optional catalog
  and the definition appear once at the front.
- **A result appears once.** The arguments of the accepted `ai_node.complete`
  call are the node result; its tool output is a short acknowledgement.

Delegated agent and Nimbling (`src/execution/agents/agentRuntime.ts`):

```text
base instructions (the Nimbling base for a Nimbling)
delegated-agent or Nimbling role
Session and project material
delegated input, executed history, tool results
skill catalog
loaded skills
```

## Maintenance checklist

1. Update the row for a whole purpose; add a row only for a new purpose.
2. Check against the actual composers, tool filtering and the normal startup
   path. Mark conditional abilities and dynamic text.
3. Changes to tool set, order, history source or serialization require an
   update here even when no text changed.
4. When the base instructions change, update `src/prompts/baseManifest.ts`
   and check actual requests and behaviour tests.
5. Measure with the same cases and model settings; report success rate,
   failure reasons, tool and introspection counts and real token usage. A
   stable prefix does not by itself prove a cache hit rate.
6. Changes to provider request options or message roles update the request
   options section and the limits in [runtime design](runtime-design.md).
