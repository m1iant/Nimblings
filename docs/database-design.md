# Database design

The design of a Session's database: what it stores, which tables own which
facts, and the invariants the schema enforces. The executable definition is
the fresh schema under `src/storage/sqlite/`; this page explains it and must
change in the same commit as the schema.

## One file per Session

- Each Session is one SQLite file under `$NIMBLINGS_HOME/workspaces/<workspace-id>/sessions/`,
  managed by one host process that holds an OS lifetime lock.
  The default home is `~/.nimblings`. The workspace index maps each canonical project
  path to its own random ID. File-backed Artifacts live in the same workspace under
  `artifacts/<session-id>/` and pending uploads under `input-uploads/` expire after 15 minutes.
- An empty database receives the fresh schema. An existing database must match
  the exact schema objects and the Session identity. Any other database is
  refused with the reason and a request to create a new Session.
- There is no upgrade chain and no compatibility layer. A schema change is
  published as a new fresh schema.

## Catalog and diagram

`bun run db:erd:generate` builds a fresh database, reads its real catalog and
writes the diagram. The catalog holds **42 STRICT tables and no views**; the
expected totals for columns, foreign keys, indexes and triggers are pinned in
`scripts/databaseErdCatalog.ts` and must be derived again after any schema
change.

- Editable diagram: [nimblings-database-design-current.drawio](nimblings-database-design-current.drawio)
- Static preview: [nimblings-database-design-current-preview.html](nimblings-database-design-current-preview.html)

Both are generated artifacts, not a second definition. `bun run db:erd:verify`
checks them against the schema; `bun run test:erd` also checks that invalid
changes are rejected.

## Table families

| Family | Tables | Owns |
|---|---|---|
| Session and admission | `storage_metadata`, `session_runtime_epochs`, `commands`, `events`, `operations` | File identity; host epochs and how each ended; idempotent commands and queues; causal order; execution lifecycles |
| Graph and execution | `graphs`, `graph_snapshots`, `flow_runs`, `node_runs`, `node_results`, `output_node_emissions`, `flow_variables`, `guard_checks`, `guard_policy_decisions` | Graph identity and immutable snapshots; FlowRuns, node attempts, results, published outputs, variables and guard outcomes |
| Actors and conversations | `actors`, `conversations`, `conversation_items`, `turns`, `ai_node_owners` | Who acts; what was said and returned; Turn order; which conversation an unbound AINode uses |
| Model and tools | `model_calls`, `tool_invocations`, `input_requests`, `typescript_executions`, `shell_processes`, `shell_console_outputs` | Each model call with usage; each tool request and result; questionnaires; program and command executions with bounded console data |
| Delegation and notices | `agent_spawns`, `agent_spawn_deliveries`, `captain_runtime_notice_deliveries`, `reminders`, `captain_flow_terminal_deliveries` | Delegated Turns and their mode; every attempt to deliver a result or notice; one-shot reminders |
| Session controls | `session_stop_actions`, `session_stop_action_receivers`, `session_stop_action_steps`, `session_stop_summary_deliveries`, `tool_invocation_detachments` | The frozen scope of each Stop or Kill, its cleanup steps and summaries; calls moved to the background |
| Reopening | `reopen_report_resolutions`, `reopen_handback_actions`, `reopen_handback_steps`, `reopen_report_handoffs`, `reopen_report_section_deliveries` | Decisions on reopen report items; hand-back actions, their steps and the sections actually delivered |
| Stored content | `artifacts`, `artifact_links` | Verifiable bytes or paths, and explicit links to their owners and roles |

Public and page terms map onto these owners and never imply further tables:
a preview and a version are both a `graph_snapshots` row; a message is a
`conversation_items` row; a background process is a `shell_processes` row
attached to an operation.

## Invariants

- **One active FlowRun.** A Session admits at most one non-terminal `flow_runs`
  row across all its Graphs. Running again creates a new row; terminal rows
  are immutable.
- **Snapshots are immutable and owned.** A Graph's selected snapshot belongs
  to that Graph through a composite foreign key. A FlowRun pins its snapshot.
- **Conversation ownership.** A conversation belongs either to a real actor or
  to the default AINode branch, never both. A Teammate has one conversation
  per Session. A temporary Nimbling actor has the stored kind `nimbling`.
- **Conversation portraits.** `conversations.avatar_id` stores an optional
  portrait ID for a Captain or Nimbling conversation in its Session.
  `NULL` uses the automatically assigned portrait. A Teammate's portrait
  comes from its Workspace definition.
- **Results have one body.** A node result is exactly one of text, JSON or an
  artifact reference. Artifact bodies are linked explicitly.
- **Typed operations.** A model call, a tool invocation, a TypeScript
  execution and a shell process each extend one operation with an exact
  subtype identity. An input request extends a user-input tool invocation.
- **Idempotent commands.** A command is identified by `client_command_id` and
  a hash of its normalized request. The same id with the same hash returns the
  existing command; a different hash is a conflict. Queue positions are
  ordered within their scope.
- **One-time facts.** Partial unique indexes express singletons — one active
  FlowRun, one open epoch, one successor per host reopening — and facts that may
  happen once, such as a detachment or an end confirmation.
- **Cross-row rules are triggers.** Triggers validate ownership across rows,
  lifecycle transitions, immutability of history, and the lineage of notices
  and deliveries. Rules are enforced in the database, not only in callers.
- **Nothing cascades.** Foreign keys restrict deletion.

## Order and provenance

- `events.event_seq` is the authoritative order of business facts in a
  Session, across FlowRuns, Turns and operations.
  Operation transitions and Turn settlement use persisted time as a lower
  bound when the host clock moves backward. Their lifecycle events record
  the resulting persisted time.
- An item's ordinal is the order in which content was admitted. A Turn's
  ordinal is the order of application and execution. The two are not
  interchangeable: a queued input has an item before it has a Turn.
- A tool invocation points to the model call and the exact tool-call item that
  produced it, or to its direct owner. A result points to its stored result
  item.
- A delivery row records an attempt. Whether a notice counts as read is
  decided by actual model exposure: a non-compaction model response to the
  request that carried it. What is still owed is derived from these facts.
- Variables keep only their latest value in `flow_variables`; the start values
  of each FlowRun and every successful write are also recorded, so the state at
  any earlier point of a FlowRun can be rebuilt.

## Host epochs

`session_runtime_epochs` records each period during which a host had the
Session open and whether it ended by a clean close or by loss of the host.
Recovery, the reopen report and hand-back actions keep the original boundary
of every affected object. They never infer success and never repeat a side
effect. Behaviour is specified in
[async runtime](dev/async-runtime.md#reopening).

## Changing the schema

1. Change the fresh schema and its constraints together; raise the version.
2. Run the storage tests for the affected owners.
3. Regenerate and verify the diagram.
4. Update this page, and [async runtime](dev/async-runtime.md) or
   [runtime design](runtime-design.md) when behaviour changes.

Use a database owned by the test. Never migrate, repair or seed a user's
Session to verify something.
