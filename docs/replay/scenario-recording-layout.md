# Scenario recording layout

The input format of a recorded scenario and the rules for writing one. How a
scenario is executed is in [architecture](architecture.md). The executable
schema is `src/test/tooling/replay/engine/scenarioInput.ts`; this page
explains it and does not repeat every limit.

## Files

Registered scenarios are listed explicitly; directories are not scanned.

```text
src/test/data/scenarios/
  example-1-http-server/{scenario.json,conversation.jsonl}     extended
  example-2-art-gallery/{scenario.json,conversation.jsonl}     extended
  example-3-parallel-audit/{scenario.json,conversation.jsonl}  default
  example-4-async-desk/{scenario.json,conversation.jsonl}      default
  json-yaml-converter/{scenario.json,conversation.jsonl}      extended
  <scenario-id>.runtime-references.json                        beside a directory, when needed
src/test/scenario-provenance/<scenario-id>.json                response provenance
```

Each scenario directory holds exactly two UTF-8 files. Databases, events, tool
output, screenshots, build output and reports never go there.

`DEFAULT_SCENARIO_IDS` is the default set, run by `test:scenarios` and
`test:all`. `EXTENDED_SCENARIO_IDS` is run on demand by
`test:scenarios:extended`.

| `input_state` | Meaning |
|---|---|
| `design_seed` | The initial design and user actions without model responses. Proves nothing about a run |
| `authoring` | Responses are being added one exported request at a time; a run may stop at the next gap |
| `strict_ready` | Complete input for strict replay. It still has to pass a real run and its acceptance |

## `scenario.json`

Top level: `classification: "large_visual_scenario"`,
identity, title, description and state, and:

| Field | Contract |
|---|---|
| `workspace.seed_files` | Relative paths and contents of the starting files. Everything later is produced by real tools |
| `actors` | Expected logical identities: Captain, a Teammate, a Nimbling, an agent. Runtime identifiers are never pre-written |
| `graph_bindings` | The coordinate of the Captain call that actually created each Graph, and of later updates |
| `channels` | Stable response routing for Captain, Teammate direct chat, Graph AINodes and spawned agents |
| `actions` | User and page actions: id, kind, target, payload, wait condition, timeout. User text is referenced by `message_entry_id` |
| `lifecycle_controls` | Explicit host restart or kill boundaries and their wait conditions |
| `resource_policy` | Resource scope required, no external network, number of loopback ports, cleanup and an unchanged protected worktree; optionally the project's Playwright browser for tools |
| `acceptance` | Declared requirements for story, surfaces, native tools, causal links, viewports and cleanup. A declaration must be proven by run evidence |

Actor and channel declarations use the `nimbling` actor kind for a Nimbling.
Recordings identify matching requests with `request_match_key` when required.

### Graph bindings and channels

- Captain's channel is `{channel_id: "captain", kind: "captain", actor_key: "captain"}`.
- A Graph binding names the exact Captain call that created the Graph by
  `captain_channel_id`, `turn_ordinal`, `call_ordinal` and `tool_call_id`:
  either a successful `graph.create`
  (`captain_graph_create_tool_result`), or a rejected `graph.create` followed
  immediately by the `graph.update` that repaired it
  (`captain_graph_create_rejected_then_update`). A longer chain of rejected
  repairs is not supported. `later_revision_sources` lists later updates.
- A Graph AINode channel gives `graph_binding_id` and `graph_node_id`.
- A Teammate direct-chat channel has `kind: "teammate_direct"`, the expected
  Teammate and `created_by`, the coordinate of Captain's `teammate.create`.
- A spawned-agent channel gives `parent_channel_id`, `parent_turn_ordinal`,
  `parent_call_ordinal` and `spawn_tool_call_id`, and may state that it reuses
  the actor of another channel.

Captain's authoring responses use Graph source text: `graph.create {source}` and
`graph.update {base, replacements | source}`, where `base` is the preview id
or rejected-candidate id that the previous call actually returned.

### Actions

Targets are always source handles — a channel, a Turn, a tool call, a Graph
binding and node name — never process ids, database ids or CSS selectors. A
tool source is `{channel_id, turn_ordinal, call_ordinal, tool_call_id}`.

| Kind | Notes |
|---|---|
| `session.create`, `captain.prompt.submit` | Start and Captain messages |
| `conversation.message.submit` | `mode: queue` targets a conversation by channel; guidance targets a Turn, and its message entry carries `message_mode: "guide"` |
| `conversation.interrupt` | Ends the exact Turn; the next user message opens a new one |
| `graph.preview.wait`, `graph.preview.confirm`, `graph.run.start` | A confirmation of an unpublished preview must be followed by a FlowRun on the same Graph |
| `flow.pause`, `flow.resume`, `flow.cancel`, `recovery.restart` | FlowRun controls |
| `flow.continue_from` | Target a named node; payload `{run_ordinal, attempt_ordinal}` |
| `input.answer` | Answers the pending question of a node |
| `process.stop` | Payload `{call_ordinal, tool_call_id}`; the product's own Stop |
| `process.signal` | As above plus `signal`. Sent only to a process group still owned by this run; the page announces it as an external event |
| `reopen_report.send_to_captain` | Payload `{note?, analysis_only?, pending_captain?}`. The source must identify exactly one report; a pending Captain Turn requires an explicit choice |
| `reopen_report.hand_back` | Payload `{note?, excluded_sources?}` |
| `ui.wait_for` | Waits for a native fact |

Wait conditions include command and Turn states, `tool.status`
(running or terminal), `tool.result`, `agent.returned`, `notice.delivered` and
`notice.turn.completed`. An expected refusal states the native reason, for
example `{kind: "command.result", status: "failed", code:
"flow_teammates_busy"}`; another state or code fails.

Lifecycle controls: `server.restart` restarts the host in process;
`server.sigkill` really kills an isolated host process and reopens the
same database. After a kill, a tool that was running is accepted as
unfinished only when it belongs to a Turn the product itself recorded as
interrupted by the host restart.

## `conversation.jsonl`

One JSON object per line; no blank lines, duplicate keys, duplicate entry ids
or invalid coordinates. Both kinds share `entry_id`,
`channel_id` and `turn_ordinal`.

| `kind` | Content |
|---|---|
| `message` | `role: "user"`, string `content`; referenced by an action |
| `model_response` | `role: "assistant"`, `call_ordinal`, `content` (string or null), `tool_calls` in the model's real shape, optional `request_purpose` |

`request_purpose` is `conversation` (default) or `context_compaction`. A
compaction request needs a response with that purpose.

A response may be captured from a provider or authored for the actual request.
Both must satisfy the same tool schemas, coordinates, purposes and causal
checks. Tool results, internal events, final state, screenshots and expected
pages are never written as input, and responses to requests that have not
occurred are not guessed in advance.

## Authoring a gap

```sh
bun run replay:author --scenario <id> --run-id <id>
bun run replay:run --scenario <id> --run-id <id>
```

At the next missing response authoring exports the actual request with its
exact channel, Turn and call, cleans up and returns
`authoring_waiting_response` (exit 20). Read that request, the current tool
schemas and the real results; add that one response; continue.

When tools, prompts, context or compaction change later requests, realign
from the actual gap. Moving response coordinates to hide a behavioral mismatch
is not allowed.

A terminal FlowRun does not mean its automatic notice to Captain has been handled.
Before freezing, authoring stops FlowRun scheduling and waits for notice
enqueueing, Captain and child work, then reads the authenticated missing
response.

## Runtime references

A later model call may quote an identifier from an earlier real tool result:
a process reference, a spawn id, a reminder id, a reopen report item. These
differ between runs. Replay projects only identity slots of native tool
arguments, immediately before delivering the response; the recorded text,
reasoning, prompts, command and Graph source text stay as recorded.

- Each authoring gap also exports the runtime-reference sources visible in
  that request, bound by request hash, coordinates and field path. They are
  merged into `<scenario-id>.runtime-references.json` beside the directory.
- Strict replay and authoring load the same manifest. Each delivery resolves
  the source again in the current run and requires the source tool to have
  finished before the target call. Unknown, missing, conflicting or future
  sources fail.
- A reopen report item is recorded with its source coordinate, the order of
  the report, the member kind and its role, and is resolved to the single
  matching item of the current report.
- A recording with stale identifiers and no manifest fails explicitly. The
  binding is never inferred from an old identifier or from another run.

## Trigger policy

When the product opens Turns by itself, later user Turns no longer have the
ordinal they had when recorded. A trigger policy, kept outside the scenario
directory and passed with `--trigger-policy`, declares the real source of each
Turn. It is bound to the digest of the admitted input.

```json
{
  "input_sha256": "<digest of the admitted input>",
  "captain_user_turns": [
    {"source_action_id": "captain-turn-01", "message_entry_id": "message-captain-1",
     "conversation_channel": "captain", "turn_kind": "user"}
  ],
  "inserted_turns": [
    {"source": "flow_terminal", "graph_binding_id": "graph-primary", "run_ordinal": 1,
     "conversation_channel": "captain", "turn_kind": "notification",
     "handling": "requires_real_response", "turn_ordinal": 2}
  ]
}
```

- User Turns keep their recorded logical coordinate and are matched at run
  time by the real command, input and Turn.
- Inserted Turns may come from a FlowRun ending, from runtime notices (commands,
  reminders, returned agents; a combined notice must match its whole set of
  sources) or from a report hand-back. Each needs a real authored response
  and its own logical `turn_ordinal`. A tool may not skip a notice Turn by
  interrupting it. Unknown or undeclared sources are refused.
- `conversation_turns` declares user Turns in Teammate conversations and the
  Turn created by a report sent to Captain.

## Response provenance

Every `model_response` of an extended recording has exactly one row in
`src/test/scenario-provenance/<scenario-id>.json`. Commit changes to the
manifest with the recording. The scenario's `description` references it with
`[response-provenance:src/test/scenario-provenance/<scenario-id>.json]`.

```json
{
  "schema_version": 1,
  "scenario_id": "example-2-art-gallery",
  "responses": [{
    "entry_id": "current-response-id",
    "sha256": "<sha256 of the complete current entry>",
    "classification": "migrated",
    "reason": "Kept the reply while updating the recording format."
  }]
}
```

| `classification` | Meaning |
|---|---|
| `migrated` | Kept as recorded, or only coordinates or format changed |
| `modified` | Text or tool behavior changed in part |
| `authored` | Written for an actually exported request. The reason identifies the request. |

Hashes are computed with `responseEntrySha256` in
`src/test/tooling/replay/engine/responseProvenance.ts` over the complete entry. A run writes the
validated manifest and per-classification consumption counts to its artifact
directory. Admission checks the exact response IDs and hashes in the current
recording. Existing migrated or modified rows may contain an optional
`original` object as archival metadata. Replay loads the current files
independently of Git history. Real tool calls, results, subsequent requests
and terminal assertions prove the scenario's behavior.

For a migration review, include the migration audit and the per-response
differences. Current-entry hashes establish what replay consumes. The diff
shows what changed from the original.

Format migration of an older recording is explicit and never happens at load
time:

```sh
bun src/test/tooling/replay/commands/replayMigrate.ts \
  <source directory> <new directory> <rules.json> <audit.json outside the directory>
```

## Limits and acceptance

Input is checked before any side effect: file type, UTF-8, JSON shape,
references, coordinates and resource bounds. The budgets — scenario size,
conversation size, line and text size, number of entries and finer limits —
are in `DEFAULT_SCENARIO_INPUT_POLICY`.

`strict_ready` only means the input is complete. A strict run must consume
the right responses, form the real chain of model call, tool call, invocation,
result and next request, verify terminal states and finish cleanup. A
registered scenario must also pass browser interaction, layout and overflow
checks in both viewports, the checks of any generated application, and an
independent visual review.

Open data used by scenarios is described in
[open data sources](open-data-sources.md).
