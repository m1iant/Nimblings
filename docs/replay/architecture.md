# Replay architecture

How recorded scenarios are executed and verified. The test layers are in
[testing](../dev/testing.md); the input format in
[scenario recording layout](scenario-recording-layout.md); resource
supervision in [sandbox policy](sandbox-policy.md); the user-facing
description in [recordings](../user/recordings.md).

## Execution boundary

Replay runs the real AppServer, Session, Graph, FlowRun, agents and native
tools. Only the model's output is replaced, by a response that was captured
or authored for the actual request. Provider, model, API key and hashes of old
recordings are not admission conditions. Ordinary provider paths outside
replay are unchanged.

```text
user message / page action
  → the real model request
  → the recorded response for that channel, Turn, call and request purpose
  → native tool invocation / Graph execution
  → the real result is stored
  → the next real model request
```

Tool results, events, database state, screenshots and final pages are all
produced by the run. They are never injected as recorded input; expected
values are used only for comparison. The runtime links the model's tool-call
id, the arguments, the actual invocation, the typed result and the next
request. A successful result elsewhere in history cannot stand in for the
current call.

The scope of verification is facts produced through supported product paths.
Editing SQLite directly or constructing impossible event chains is outside
the threat model.

## Identity and routing

A scenario addresses model calls through four kinds of channel:

- **Captain**: the fixed `captain` channel.
- **Graph AINode**: `graph_binding_id + graph_node_id`. The binding points to
  the result of Captain's actual `graph.create` call and resolves at run time to
  a stable Graph and node; later revisions still belong to that Graph.
- **Teammate direct chat**: bound to Captain's actual `teammate.create` call
  and the Teammate it returned; ordered by that conversation's real direct
  Turns, excluding node visits and delegated tasks.
- **Spawned agent**: the parent channel, the Turn and call coordinate of the
  parent response, and the spawn tool-call id. Reuse of the same Teammate is
  verified against real lineage.

Execution identities — Graph version, FlowRun, NodeRun, attempt, actor,
conversation — are derived from the actual model call and verified. Authors do
not guess them. Ordinary work requests and `context_compaction` requests are
matched separately; a compaction summary cannot be consumed as a work
response.

### Runtime references

Recorded responses contain identifiers from the recording run, such as a
process reference or a reopen report item. `runtimeReferenceManifest.ts`
keeps a manifest beside the scenario directory, and `runtimeReferenceMap.ts`
resolves each one again from the native tool result at its recorded source
coordinate. Unknown, ambiguous or conflicting sources, and sources that do not
precede the current request, are refused. The recorded response is not
edited.

### Runtime-triggered Turns

Turns that the product opens by itself — a notice Turn, a FlowRun-ended Turn, a
Turn created by a user-sent reopen report — are matched by their real
trigger: the native delivery item or command, not by counting Turns. The
scenario's trigger policy declares which source leads to which Turn.

To inspect a scenario in the browser, see
[Watch a recorded scenario](watching.md).

## Authoring and strict replay

| Entry | Behaviour |
|---|---|
| `bun run replay:author --scenario <id> --run-id <id>` | Runs for real without a provider. At the next missing response it exports the actual model request, cleans up and returns `authoring_waiting_response` (exit 20) |
| `bun run replay:run --scenario <id> --run-id <id>` | Consumes a `strict_ready` input. A missing response, a coordinate or purpose mismatch, an unconsumed response, or a failed execution, terminal state or cleanup cannot pass |
| `bun run test:scenarios`, `bun run replay:all` | The registered scenarios in two viewports against the real product, with the generated-application checks that apply |
| `bun run replay:watch` | A visible browser on the real replay host, for watching |
| `bun run replay:requests:export`, `replay:requests:diff` | Export every model request and compare two commits; see [request diff](request-diff.md) |

- `--input-root` and `--artifact-root` select the input and a task-owned
  output root.
- Authoring answers **one exported request at a time**: read the complete
  context, tool schemas and real results of that request, write the response,
  then advance to the next gap. Responses for requests that have not appeared
  are not written in advance. Waiting for an author is not a strict pass.
- Authoring can continue from a checkpoint; see
  [author checkpoint](author-checkpoint.md). A formal replay always runs from
  the beginning.
- `commands/replayAuthorModel.ts` can draft one missing response with a real
  model from the exported request, using the product's configured model. It
  does not copy credentials, change configuration, retry or edit the reply,
  and it keeps a call budget beside the input directory. It requires the
  user's consent.
- Extended recordings list every current response and its hash in the
  manifest under `src/test/scenario-provenance/`. Replay can consume a
  matching recorded response from these files without historical Git objects.

## Browser replay

Page replay and offline replay share one correspondence logic. The offline
executor resolves each action and builds its request; the page performs the
same action by clicking, and the browser's request is intercepted, compared in
full, registered through the same function and then released. See
[page action gate](page-action-gate.md).

- The formal set runs every registered scenario at 1200×800 and 1440×900.
- The page's original requests must reach the real AppServer command path. A
  test may not replace a POST, advance events by hand or write to the
  database to produce a page state. The page reads only AppServer DTOs.
- A run links page action, model call, response, native tool, next request,
  FlowRun history and terminal state. Browser checks cover DOM, screenshots,
  layout and horizontal overflow, browser errors and real interaction.
- A scenario that generates a web application starts its own acceptance
  listener on the output of that run and checks the application's behaviour.
  That listener does not stand in for a shell the model called.
- Each scenario and viewport runs in its own child process with its own
  database, workspace, cache, browser and port. The parent checks every exit
  code, signal and result.

## Asynchronous facts

Waits such as `tool.status`, `notice.delivered` and `notice.turn.completed`
read native tools, background processes, reminders and delivery facts by
channel, Turn, call and tool-call coordinates. A notice merged into its source
Turn counts as delivered, not as a new notice Turn.

Actions that have no page request — an external signal to a process, a host
kill — are executed by the runner and announced on the page by a banner.

A scenario that declares `server.sigkill` runs the product host in a
separate child process. Response supply, the consumption ledger and resource
supervision stay in the runner. The runner kills exactly the host, waits for
its exit, reopens the same database and checks the ledger against the
product's own recovery. Other scenarios keep the in-process host.

## Resources

Replay uses a `ReplayResourceScope` for files, processes and their
descendants, ports, environment and the protected worktree, with honest
capability reporting and cleanup. A host that lacks a capability fails closed.
See [sandbox policy](sandbox-policy.md).

## Implementation

- Input and routing: `src/test/tooling/replay/engine/scenarioInput.ts`,
  `modelCallChannelResolver.ts`, `triggerSourceCompat.ts`.
- Execution and provenance: `cli.ts`, `runtime.ts`,
  `captainCommand.ts`, `replayLedger.ts`, `causalValidator.ts` in
  the same directory.
- Viewports, product and application checks:
  `src/test/tooling/replay/commands/scenarioCheck.ts`,
  `scenarioBrowserChecks.ts`, `scenarioApplicationChecks.ts`.
