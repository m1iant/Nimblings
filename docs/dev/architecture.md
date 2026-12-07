# Architecture

This is the map of the code: the design principles, what each source package
is for, how a message and a FlowRun travel through the system, and which
automated checks keep the structure in place. Behavioural contracts live in
the documents linked from each section.

Use the source map to locate a subsystem, then follow an input or FlowRun
through the code. The [developer guide](README.md) maps changes to their
relevant design contracts.

## Design principles

These principles decide trade-offs. A change that conflicts with one of them
needs a recorded user decision (see [decisions](decisions.md)).

1. **The user outranks the system.** Structure, roles and reruns are the
   user's choice; the system provides suggestions and defaults. The user can
   address any agent at any time by queueing, guiding or interrupting.
2. **AI authors Graphs; the compiler and the user gate them.** Captain writes
   Graph source text. Compilation rejects malformed structure, unused data
   edges and illegal parallel or loop shapes. Nothing is orchestrated by
   hand-written code per task.
3. **No shared mutable state between agents.** Nodes exchange data only over
   explicit edges and declared variables. Agents learn what happened through
   introspection of recorded facts. Every result is attributable to an actor,
   a step and its inputs.
4. **A Teammate is one conversation per Session.** Graph node visits,
   delegated tasks and direct chat all append to it, marked by source. This
   keeps memory continuous and the provider cache prefix stable.
5. **Asynchronous work is first-class and owned.** Every background command,
   agent and reminder records its initiator, its waiter and its result
   recipient. Results return as runtime notices. An actor with outstanding
   work is not admitted into a FlowRun.
6. **Report after a crash; never rerun silently.** A host that reopens after
   being killed records what was lost and what is unknown, and waits for the
   user. Unknown is not failure.
7. **Controls have exact scopes.** Interrupt, Stop, Kill, Pause and Hold are
   distinct commands with stated targets.
8. **Recordings are the acceptance standard.** Registered scenarios replay
   model responses only; tools, storage and the pages run for real.

The user-facing explanation of these principles is in
[concepts](../user/concepts.md).

## Source map

Production code is under `src/`; tests, fixtures and test tooling are under
`src/test/`. Packages import each other through their registered entry points.
Most packages expose `index.ts`. The `graphCanvas` package also exposes
`focus.ts` and `nodePresentation.ts`.

| Package | Responsibility |
|---|---|
| `core` | Identifiers, references, value types, limits, shared contracts (server push, command results, display status), and helpers with no product concept. Depends on nothing else. |
| `graph` | Graph definition schema, authoring source text, validation, compilation into an execution plan. |
| `graphTemplates` | Template catalog and contract for reusable Graph fragments; the YAML sources are in the repository-level `graphTemplates/`. |
| `graphCanvas` | Canvas data, layout and node presentation shared by server and browser. |
| `typescriptExecution` | Preflight and child-process execution of TypeScriptNode programs. |
| `guards` | Input checks and output guards for nodes, and their repair contracts. |
| `model`, `codexAccount` | Provider adapters, request transport, streaming, retries and provider session state. |
| `modelContext` | Assembly of a model request: instruction layers, history rendering, tool-result projection, budgets and compaction. |
| `prompts` | Every fixed text sent to a model, and tool descriptions. See `src/prompts/README.md`. |
| `tools` | Tool registry, invocation service, visibility and denial rules, and the built-in tools (files, search, shell, web, image, agent spawn and stop, reminders, restart resolution). |
| `abilityPolicy` | What a given actor may list and call: the Session policy narrowed by Teammate and by the delegating task. |
| `mcp` | MCP server lifecycle and transports. |
| `skills` | Skill discovery, loading and resource reads. |
| `introspection` | Read-only queries over recorded Session facts, used by agents and by the pages. |
| `config` | Global and project configuration, Teammate definitions and registry, workspace `.nimblings` files. |
| `turnLoop` | The common model turn loop (`modelTurnLoop.ts`), request construction for Captain and AINode turns, tool batches, and Captain's Graph tool specifications. |
| `execution` | The execution layer: scheduling, node execution, AINode and Teammate turns, agent spawns, notices, FlowRun control. |
| `storage` | The Session database: schema, writers that own each fact, readers, command store, queues, runtime notices, reopen reports. |
| `server` | The host process: Session lifecycle and startup recovery, HTTP routes, read pages (DTOs), Captain agent execution, live push. |
| `launcher` | Entry points that start the host and the page server. |
| `webUI` | The browser application: pages, components, read queries, live connection, commands. It reads and writes only through `server` routes. |
| `teammateIcons` | Avatar catalog. |

General dependency direction: `core` at the bottom; `graph`, `model`,
`tools`, `introspection` and `config` above it; `modelContext` and
`turnLoop` above those; `storage` and `execution` above those; `server`
on top; `webUI` beside it, talking to it over HTTP.

Related documents: [terminology](../terminology.md),
[runtime design](../runtime-design.md), [async runtime](async-runtime.md),
[database design](../database-design.md), [tools](tools.md),
[prompt context matrix](../prompt-context-matrix.md).

## How a message travels

1. **Page.** The message box builds a command envelope — a client command id
   and a payload — and POSTs it. The page shows the message optimistically and
   reconciles it by command id.
2. **Admission.** The route parses the body; the command store admits it in
   one transaction. The client command id makes the command idempotent: the
   same id with the same content returns the existing command, with different
   content it is a conflict. The user input becomes a conversation item. Plain
   text is stored as text whichever wire form carried it.
3. **Queue.** Each conversation has a queue. An idle conversation applies the
   command at once and creates a Turn; a busy one keeps it queued, where it
   can be edited, cancelled, reordered, held, or turned into guidance for the
   running Turn.
4. **Turn loop.** The runtime builds a model request from instruction layers,
   the conversation's history and the tool definitions the actor may use,
   sends it through the provider adapter and streams the response.
5. **Tools.** Each tool call is checked against the actor's role, its listed
   tools and its task's abilities, then executed by its handler. The call and
   its result are stored as items and an operation; a refused call returns a
   stored tool result that explains the reason, so the model can correct
   itself within the same Turn.
6. **Next request.** Results, runtime notices and applied guidance join the
   history, and the loop repeats until the model answers without tool calls
   or the Turn is ended by a control.
7. **Live update.** Every committed fact has an event sequence number.
   Changes are published on the Session's push bus and streamed to the page,
   which invalidates exactly the affected reads and fetches them again. The
   page never derives state from the stream itself. See
   [WebUI](../webui-layout-and-interaction.md#live-connection-and-reads).

## How a FlowRun travels

1. **Authoring.** Captain calls `graph.create` or `graph.update` with source
   text. The server expands templates, validates and compiles it. Success
   stores a snapshot shown as a preview; failure returns diagnostics to Captain.
2. **Confirmation.** Running a preview from the page, or `graph.run` by Captain,
   publishes the snapshot as a Graph version.
3. **Admission.** A FlowRun starts only if the Session has no other active FlowRun
   and no Teammate bound to the Graph is busy. A refusal lists the blockers.
4. **Scheduling.** The FlowRun runtime follows the compiled plan. Each node visit
   is a NodeRun with attempts. Parallel branches run concurrently between a
   TypeScriptNode that opens them and one that joins them.
5. **Node execution.** An AINode runs Turns in the conversation of its bound
   Teammate, or in its own conversation when it has none; ShellNode runs a
   managed process; TypeScriptNode runs in a child process; ToolNode makes a
   single tool call; InputNode waits for the user. Guards check outputs and
   can request repair attempts.
6. **Results.** A node's result is delivered along its outgoing edges.
   Variables hold declared small values. Larger material stays in files.
7. **End.** A terminal FlowRun is immutable. A new FlowRun is created by **Run**,
   Restart, or Continue from a chosen step. Captain receives the terminal result
   either as the return of its waiting `graph.run` call or as a notice.

Contracts: [runtime design](../runtime-design.md).

## Structural checks

`bun run test:audit` and the unit suites enforce the structure:

| Check | Rule |
|---|---|
| `component-import-boundary-scan` | Packages import each other only through `index.ts`. |
| `component-dependency-cycle-scan` | No dependency cycles between packages. |
| `production-import-scan` | Production code does not import test code. |
| `browser-runtime-import-scan`, `web-render-import-scan` | Browser code stays free of server-only modules. |
| `server-public-dto-raw-json-scan`, `server-storage-json-import-scan` | Public DTOs do not expose raw storage JSON. |
| `source-line-count-scan` | Source files stay within the [source size limits](contributing.md#source-size-and-cohesion). |
| `source-package-list-scan` | Every source file belongs to a known package. |

All scans are in `src/test/tooling/audit/`; the executable policy is covered
by `src/test/cases/unit/bun/tooling/testing.test.ts` and
`src/test/cases/unit/node/tooling/coverageGate.test.ts`. Test layers and
commands are in [testing](testing.md) and [commands](commands.md).

## Where a contract is documented

| Changing | Update |
|---|---|
| Schema, durable facts | [database design](../database-design.md) and the generated diagram |
| Context layers, prompt text, tool descriptions | [prompt context matrix](../prompt-context-matrix.md), `src/prompts/README.md` |
| Which actor may use which tool | [tools](tools.md) |
| Turns, FlowRuns, control and recovery | [runtime design](../runtime-design.md), [async runtime](async-runtime.md) |
| Pages | [WebUI](../webui-layout-and-interaction.md), [Graph visualizer](../graph-canvas.md), [tool display](../ui-components/tool-display.md) |
| Test commands and layers | [testing](testing.md), [commands](commands.md) |
| User-visible behaviour | The matching page under [docs/user](../user/getting-started.md) |

The same commit that changes behaviour changes its document; see
[contributing](contributing.md).

For documentation changes that accompany code changes, see
[Contributing](contributing.md#what-must-change-in-the-same-commit).
