# Introspection

The four read-only tools with which an agent reads recorded facts, the rules
for reading bodies, how results are stored and shown, and the reminder against
repeated reads. Objects are defined in [terminology](terminology.md); storage
in [database design](database-design.md).


Introspection organizes durable facts into views. For example, the Graph
`structure` view lists the nodes and edges that make up a revision. A
FlowRun `summary` describes its status, blocked nodes and outputs. The
`tools` view under `introspection.query` lists invocations with their
status and lets the caller select an invocation for more detail.

## Four tools

All four tools read structured facts. The model specifies a business object,
a view and its fields through the tool schema. A closed input schema validates
those selections, and
a wrong argument returns a correctable tool failure. Captain receives the full
schema. Other actors receive a reduced model-facing schema for `graph`, `flow`
and `query` — required fields, the view enum, open remaining parameters — while
the server validates against the full schema and the tool description lists
the parameters of each view.

| Tool | Views or sections | Reads |
|---|---|---|
| `introspection.graph` | `list`, `summary`, `structure`, `nodes`, `variables`, `program`, `source` | Graphs, revisions, node connections, definitions and exact bodies |
| `introspection.flow` | `summary`, `nodes`, `results`, `guards`, `policies`, `typescript`, `variables`, `inputs`, `outputs`, `events` | The state, visits and business results of one FlowRun. A continued FlowRun carries `continued_from` in every view |
| `introspection.query` | `conversations`, `turns`, `messages`, `tools`, `models`, `context`, `agents`, `spawns`, `operations`, `events` | History objects by identity, owner, state and event range |
| `introspection.overview` | sections `workspace`, `session`, `self`, `activity` | Bounded orientation. Not a per-Turn ritual and not a dump of the Session |

`graph.list` and `graph.inspect` are not model tools.

### Selecting objects

- Graph views take `graph_id` and optionally one `graph_preview_id` or
  `graph_version_id`. `program` needs an exact revision. `source` reads the
  source text Captain wrote — the text that `graph.update` replacements must
  quote.
- `nodes.fields` may be `prompt`, `code`, `config`, `guards`, `contract`,
  `abilities`, `teammate`, `description`. A `read` on nodes needs `fields`
  and applies to each field of each selected node.
- A FlowRun view needs either an explicit `flow_run_id` or `current: true`, which
  is accepted only with verified AINode provenance. Captain cannot declare a
  current FlowRun by argument.
- Lists give identity, state and whether a body is available. An exact body is
  read by object id plus `field`: a tool invocation's input, result, error,
  stdout or stderr; a message's text or JSON; a FlowRun result's or output's
  value.
- Event bounds use `after_event_seq` and `before_event_seq`. When the
  candidate scan is bounded, completeness is stated; zero hits among bounded
  candidates never means "does not exist".
- `query.context` returns the stored model calls and their request event
  bounds, and states that full historical request messages, system prompt,
  tool schemas and configuration are not available. Current configuration is
  never presented as what an old call was sent.

## Ranges, grep and the output budget

All tools share `grep` and `max_output_tokens`. Views with bodies also take
`read`.

| Parameter | Bounds |
|---|---|
| `read.start_line`, `max_lines` | Lines from 1; at most 10,000; default 120 when only a start is given |
| `read.start_char`, `max_chars` | Characters from 0; at most 256,000 Unicode characters; default 3,000 |
| `read.json_pointer` | At most 1,024 characters; reads only fields that exist |
| `read.query` | A read-only JavaScript arrow function of at most 4,000 characters applied to the selected value, run in a sandboxed child process; `import` is rejected |
| `read.depth` | 0–5: a structural view of JSON. Short scalars are shown; long strings and deeper containers are summarized by size |
| `grep` | `query` (1–512 characters), optional `regex`, `ignore_case`, `context_lines` (0–20), `max_matches` (1–10,000) |
| `max_output_tokens` | 256–64,000, default 10,000; estimated as four UTF-8 bytes per token |

A character range cannot be combined with a line range or with `depth`.

### Text form

- A field read without a range returns the JSON value with its real type —
  including null, false and 0. The model receives a string verbatim or
  indented JSON. A field that was not stored is reported as unavailable.
- With a line range, a character range or `grep`, the selected value is first
  turned into one text (`src/introspection/contentText.ts`): a string is
  split at its own line breaks and shown verbatim; an object, array or other
  scalar is rendered as YAML with literal blocks for multi-line strings.
- Line numbers, character positions and completeness refer to that text. Each
  line carries its source coordinate: the JSON pointer of the value it shows
  and, inside a literal block, the line number in the original string.
- `grep` searches that text. Because of YAML indentation and keys, `^` and `$`
  do not always correspond to the start and end of the original line; the
  tool descriptions say so and tell the model to read the exact string when it
  needs the original.
- A list-level grep renders and counts each object separately.

### Too much output and not found

- A body read that exceeds `max_output_tokens` is not truncated. It fails with
  `introspection_output_too_large`, stating the size and the budget and
  suggesting how to split the read for that view.
- `introspection_node_not_found` lists the missing ids, the nearest real ids
  and the requested ids that do exist. `introspection_variable_not_found`
  lists all declared variables. `introspection_path_not_found` says at which
  level the pointer broke and what is there.
- The base prompt and the tool descriptions teach two steps: list first to get
  exact ids, names and sizes; then read one object's field by the copied id.

## Stored results, model text and the page

The stored result has `kind: "introspection.result"` and includes `domain`,
`view`, `snapshot_event_seq` and `data`, together with the exact text the model
received.
History, reopening and later model requests use the stored result; an old
query is never rerun against newer data. A later context budget may project a
fragment further but keeps real coordinates and states the truncation.

The AppServer exposes the stored result as `introspection.result` in the
operation-detail DTO. The page uses `view` to lay out overview sections,
object tables, bodies, code and grep matches. The
structured layout and the model's plain text are two presentations of one
result. A partial or unsaved result is marked as such.

The `events` view is available for causal analysis. The FlowRun page does not
render an execution event log.

## Repeated-read reminder

`src/modelContext/toolReadProgress.ts` judges, from real settled tool results
of the current task, whether reading is making progress. It adds no database
fact, queue item or counter.

- Scope: `file.read`, `search.glob`, `search.grep` and the four introspection
  tools. Shell and MCP output are not analysed.
- Window: the last 12 model calls that produced settled results. Parallel
  duplicates in one batch count once. When the same effective read occurred in
  5 decisions and the latest one repeats it, the next request ends with a user
  reminder. At 10 the wording is stronger. The reminder is rebuilt for each
  request, is never stored in history and never goes into instructions.
- It compares the actual target, the selected range, the file version and the
  result the model could see. A mechanical change of range or budget that
  returns the same content is not progress.
- A successful write to the same file or Graph resets the matching count. A
  failed read breaks the count and is left to the failure handling.
- Polling a pending FlowRun summary or pending agents, turns and operations at
  intervals of at least one second is allowed.
- This is a soft reminder. No call is refused and no FlowRun is paused. A hard
  limit with its recovery and page contract does not exist.

## Implementation

- Schema and validation: `src/introspection/contract.ts`.
- Body reads, search, budget, model text: `contentRead.ts`,
  `grep.ts`, `budget.ts`, `result.ts`,
  `modelText.ts` in the same directory.
- Storage reads: `src/storage/repositoryReaders/introspectionRead*.ts`.
- Page: `src/webUI/operations/introspectionView.tsx`.
- Request projection and the reminder: `src/modelContext/toolReadProgress.ts`,
  `src/modelContext/requestContextBudget.ts`.
