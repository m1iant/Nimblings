# Prompts

Every fixed text sent to a model lives in this package. This page says where
each kind of text is, how segments are used, and what must be checked after a
change. Which actor receives which segment, and in what order, is in
[the prompt context matrix](../../docs/prompt-context-matrix.md); update that
page whenever text, assembly position, filtering, tool scope or wiring
changes.

Changing any wording here is a behaviour change. Treat it like code: one
change at a time, tested against a real model with fitting examples.

## Files

| File | Content |
|---|---|
| [text.ts](text.ts) | Base instructions, roles, and complete context segments |
| [tool-prompts.ts](toolPrompts.ts) | Tool descriptions, manuals and default result texts |
| [flow-attention.ts](flowAttention.ts) | The FlowRun-ended notice and FlowRun event texts |
| [flow-host-reopen.ts](flowHostReopen.ts), [turn-interrupt.ts](turnInterrupt.ts), [node-turn-interrupt.ts](nodeTurnInterrupt.ts) | Texts for continuation after a host reopening or an interrupt |
| [reopenReport.ts](reopenReport.ts), [reopenReportCaptain.ts](reopenReportCaptain.ts) | Reopen report sections, the user-sent report attachment, `restart.resolve` description and refusals |
| [base-manifest.ts](baseManifest.ts) | Version and SHA-256 of the base instructions |
| [index.ts](index.ts) | The package's exports |

The base instructions `NIMBLINGS_BASE_PROMPT` are composed of three parts:
general rules (`NIMBLINGS_GENERAL_PROMPT`), terms (`NIMBLINGS_TERMS_PROMPT`) and
how AINode work arrives (`AI_NODE_WORK_PROMPT`). A Nimbling receives only the
general rules (`NIMBLING_BASE_PROMPT`). The versioned base prompt identity is
`nimblings.base.instructions`. Built-in texts use Nimbling for the temporary
helper role and Teammate for a reusable named role.

## Finding a segment

| Content | Template | Caller |
|---|---|---|
| Base instructions for all agents | `NIMBLINGS_BASE_PROMPT`, `NIMBLING_BASE_PROMPT`, `BASE_INSTRUCTIONS_PROMPT` | Every request composer |
| Captain role, Graph authoring and execution | `CAPTAIN_ROLE_PROMPT`, `CAPTAIN_GRAPH_AUTHORING_PROMPT`, `CAPTAIN_GRAPH_AUTHORING_EXAMPLES_PROMPT`, `CAPTAIN_HISTORY_PROMPT` | `../turnLoop/captainModelRequest.ts` |
| Context compaction request and result contract | `CONTEXT_COMPACTION_REQUEST_PROMPT`, `CONTEXT_COMPACTION_RESULT_CONTRACT` | `../turnLoop/contextCompaction.ts` |
| FlowRun-ended notice and FlowRun events | `FLOW_TERMINAL_NOTICE_TEXT`, `FLOW_ATTENTION_EVENT_TEXT` | `../server/captain/captainFlowTerminalNotices.ts` |
| How an actor outside a Graph treats runtime notices | `OUTSIDE_GRAPH_NOTICES_PROMPT` | Captain request, `../execution/agents/teammateConversationRequest.ts` |
| Foreground and background, reminders, stopping | The `shell.exec`, `agent.spawn`, `graph.run`, reminder, `agent.stop` and `shell.stop` descriptions | Tool registration |
| Session and project material; change notes | `SESSION_PROJECT_PROMPT`, `CONTEXT_CHANGE_PROMPT` | Captain request, `../modelContext/builder.ts`, `../execution/context/conversationContext.ts` |
| Identity | `TEAMMATE_IDENTITY_PROMPT`, `AI_NODE_AGENT_IDENTITY_PROMPT`, `NIMBLING_ROLE_PROMPT`, `SPAWNED_AGENT_PROMPT` | AINode and Teammate requests, delegated agents |
| Node tasks, visit opener, delegated task opener, no-message text | `NODE_TASKS_PROMPT`, `NODE_DATA_SCHEMA_PROMPT`, `AI_NODE_VISIT_PROMPT`, `DELEGATED_TASK_PROMPT`, `AI_NODE_NO_MESSAGE_TEXT` | `../execution/flowRuns/nodes/aiNodeExecution.ts` |
| Own history and tool results | `ACTOR_HISTORY_PROMPT`, `TOOL_RESULT_PROMPT`, `TOOL_EXECUTION_PROMPT` | History renderers |
| Tool and skill catalog; loaded skills | `AVAILABLE_ABILITIES_PROMPT`, `LOADED_SKILL_PROMPT` | `../modelContext/abilities.ts`, `../modelContext/loadedSkills.ts` |
| Guard feedback | `GUARD_FEEDBACK_PROMPT`, `REPAIR_CONTEXT_PROMPT` | `../execution/flowRuns/nodes/guardRuntime.ts` |
| AINode completion, failure and user input | `AI_NODE_OUTPUT_PROMPT` | `../modelContext/outputContract.ts` |
| Tool usage, Graph parameter help, provider fallback | Names in `tool-prompts.ts` | Tool registration, Graph schema, model adapters |

## How a template is used

A template returns one complete segment, or a group of closely related role
and output requirements. Headings, field labels and line breaks are maintained
together with the segment. Runtime text is passed as ordinary parameters:

```ts
import { TEAMMATE_IDENTITY_PROMPT, AI_NODE_VISIT_PROMPT } from "../prompts";

const role = TEAMMATE_IDENTITY_PROMPT({ name, definition: teammateInstructions });
const visit = AI_NODE_VISIT_PROMPT({ graphNodeId, nodeLabel });
// Both are PromptSegment values: title, text, and references to runtime values only.
```

The request composers still decide message role, order, priority and the
metadata that is recorded. `PromptSegment.references` gives exact character
positions of runtime values; text in a user's message that happens to be
identical does not become a structural coordinate.

## Runtime content is data

User messages, a node's `config.initial_prompt`, Teammate and skill text,
files, upstream results, history, tool results and errors are runtime data.
A template only wraps these values. It does not guess earlier input from the
current Graph, select history, or widen tool permissions. An AINode's task
comes from the node configuration; actor names and run identifiers are not
task text.

## Rules the texts encode

These are decided elsewhere and stated in the prompts; keep both in step.

- **Reading.** Use what the current context already contains; read again only
  when something is missing, truncated, may have changed, or the user asks.
  Introspection is read in two steps: list to get exact ids, then read one
  object's field. See [introspection](../../docs/introspection.md).
- **Waiting.** To wait for background work, end the Turn; the result arrives
  as a runtime notice. When the awaited thing does not notify, set a one-shot
  reminder first. There is no sleep tool.
- **Graphs belong to Captain.** Creating or updating a Graph produces a preview.
  Captain explains it and the user runs it, unless the user asked Captain to run.
  After a failure Captain reports the cause and its proposal. See
  [runtime design](../../docs/runtime-design.md#authoring-and-running-graphs).
- **Graph structure.** Exactly one Start; one End per outcome the user must be
  able to tell apart. Variables are for counters and small shared state within
  one FlowRun; only a TypeScriptNode writes them. A ToolNode names a real
  registered tool id.
- **Guards.** An ordinary rejection means the check ran and the result did not
  pass; the repair feedback carries the real reason and expected and observed
  values. An error inside the check itself fails the FlowRun and is not presented
  as a rejection.
- **Teammates.** One conversation per Teammate per Session, shared by node
  visits, direct chat and delegated tasks.

## After a change

- When the base instructions change, update the version and SHA-256 in
  [base-manifest.ts](baseManifest.ts). That file is the single place for
  these values.
- Search the tests for pinned hashes and literal copies of the changed text
  and update all of them; request tests pin the composed instructions.
- When merging or moving fixed text, keep dynamic values, empty values, line
  breaks, recorded positions and the request structure. Check a real request
  for duplicated or missing task, history and tool results.
- When changing a tool description, also check the registered schema, the
  actual request and the argument validation, so that text and tool agree.
- Verify behaviour with the existing Captain request, AINode context, adapter
  and guard tests. Report real-model results separately from request checks.
  Moving text is not evidence of better behaviour. For Teammate and Nimbling
  delegation changes, follow the benchmark suite and Tier-1 telemetry workflow
  in [delegation prompt evaluation](../../docs/dev/delegation-prompt-evaluation.md).
- Update the [prompt context matrix](../../docs/prompt-context-matrix.md) and
  the affected design documents in the same commit.
