# Page action gate

Page replay and offline replay use the same source resolution, the same
expected request and the same entry for binding a command's identity. The
page adds one step: the browser's own request is intercepted, compared with
the expected request and, after binding, forwarded unchanged. The receipt
comes from the product. Replay as a whole is described in
[architecture](architecture.md).

## Why

When page replay and offline replay each derive "which request belongs to
which recorded step" in their own way, every new kind of action exposes a
page-only gap. With one resolution and one binder, what passes offline also
passes on the page unless the page itself behaves differently — which is
exactly what page replay is meant to find.

## Interface and life cycle

```ts
openReplayPageActionGate({
  page, action_id, stages, signal?,
  claim?: { matches(request: Request): boolean; reason: string },
}): Promise<ReplayPageActionGate>

session.perform(click): Promise<{ receipts: readonly PageActionReceipt[]; held?: HeldPageRequest }>

type ReplayPageActionStage = {
  name: string;
  expect(priorReceipts: readonly PageActionReceipt[]): ExpectedRequest | Promise<ExpectedRequest>;
  bind(actual: ExpectedRequest): void;
  before_release?(actual: ExpectedRequest): Promise<void>;
} & ({ release: "immediate" } | { release: "hold"; claim_action_id: string });

runPageActionThroughGate({ ...gateOptions, registry?, perform }): Promise<PageActionGateResult>
registry.claim({ source_action_id, action_id, stage, expected }): Promise<HeldPageRequest>
held.release(): Promise<PageActionReceipt>
held.abort(reason): Promise<void>
```

`ExpectedRequest` is a `AppServerRequest`; only method, path and body
take part in the comparison. The gate is in
`src/test/tooling/replay/commands/replayPageActionGate.ts`.

- The route is installed **before** the click and by default claims every
  request that is not GET or HEAD. A narrower `claim` must give a reason that
  says which writes belong to another owner.
- A request entering the window takes the next stage slot at once. If a later
  request arrives early it stays intercepted; its expectation is built only
  after the real receipts of the earlier stages have arrived.
- Per request: full comparison → the shared `bind` → the release barrier →
  forward the original request unchanged → read the real JSON receipt.
- An unplanned write, a failed comparison, a failed bind or barrier, and an
  aborted signal all abort every request not yet forwarded. A request that
  was already forwarded cannot be recalled.
- A stage with `release: "hold"` keeps its request intercepted after
  `perform` returns. The handle names the producing action and the consuming
  action, which was declared before the click. The runner owns the registry.
  The consuming action claims the handle — checking producer, consumer, stage
  and its own full expected request — binds the actual identity with its own
  binder, and only then releases. A hold that is never claimed, or claimed but
  not released, is an error at close. Abort is never replaced by release.

The binder is `bindDispatch` in
`src/test/tooling/replay/engine/runtime.ts`. Offline dispatch
calls it immediately before sending; the page passes it to the gate. A page
command without a binder fails before the route is installed.

## Comparison contract

The complete wire form `{method, path, body}` is compared. Undefined values
are dropped as JSON does, object key order is irrelevant, array order is
kept, path and query must be identical, and missing or extra fields are
errors. `signal`, `presentation_ref`, `page_action_plan` and
`expected_rejection_code` are replay's internal data and are not compared.

| The only field allowed to differ | Constraint |
|---|---|
| `$.body.client_command_id` | Non-empty on both sides. The browser generates its own idempotency key; offline uses a deterministic key. The gate hands the browser's actual key to the binder before the product can create a Turn |

There is no exemption for timestamps or for `requested_by`. The requester is
checked field by field with `actionRequesterMatches`; a missing or
extra field fails. There are no per-action normalizations: the shared builders
produce the page's real wire shape, for example `input_content` for Captain
messages and omitted empty optional fields.

A mismatch aborts first and reports the first differing path with the expected
and received values, for example
`$.body.payload.input_content.parts[1].report_ids[0]: expected 42; received 43`.

## Builders and resolution

The offline executor resolves exact identities by reading, then builds each
request with a pure function: no database reads, no generated identifiers, no
network. The page only navigates, locates and clicks.

| File (under `src/test/tooling/replay/engine/`) | Content |
|---|---|
| `batch1ActionRequest.ts`, `batch2ActionRequest.ts` | Pure request builders |
| `batch2ActionResolution.ts` | Resolution of a Teammate's real receipt, a preview's owner, the public Restart action and the declared confirmation and **Run** actions |
| `extendedActionRequest.ts` | Process, continuation and reopen-report actions |

## Actions

| Action | How it passes the gate |
|---|---|
| Captain message | One stage |
| Message to a Teammate with an existing conversation; Interrupt of Captain or a Teammate | One stage |
| First message to a Teammate | Two stages. Opening the conversation is immediate and is not bound as a user Turn. The message's expectation is built from the real receipt; it is held and claimed by the same action |
| Message queued to a Graph AINode | One stage. The requester is the node's bound actor and conversation |
| Answer to a question (text, a single choice, Other) | One stage. Multi-question answers are refused identically on both sides |
| Confirm an unpublished preview, with its automatic FlowRun | Two stages. Confirm is immediate. The confirmation receipt supplies the FlowRun's version. The required follow-up **Run** action claims that held FlowRun without clicking again. |
| Preview already published | No request. Both sides prove by reading that the version was published from this preview. The following **Run** action starts its own FlowRun |
| Standalone **Run**; FlowRun pause, resume, cancel; **Restart** | One stage. Cancel and Restart locate the control of the exact FlowRun |
| Stop a process; continue from a node | One stage |
| Send a reopen report to Captain | One stage. Resume-or-abandon of a pending Captain Turn must be stated by the action; a stale or ambiguous boundary fails before any page operation |
| Hand back a reopen report | One stage. The actual command identity is bound to its declared source |
| Captain message queued while Captain is busy | One stage; only a declared Captain queue message is bound as a user Turn |
| Guide (Captain or a Teammate) | Two independent one-stage gates: the real Send that queues the message, then Guide on the exact queued item found from the receipt. Guidance is not bound as a new user Turn |
| Waits; an external signal; a host kill; a receipt restored from a checkpoint | No page request; not gated, and no click is invented |
| Creating the Session | Sent by the runner; not counted as page coverage |

A preview that becomes available late is resolved before the page navigates:
the executor refreshes the declared binding's Captain tool results within the
action's time limit and never lets the page pick "the latest preview".

Kinds that no registered scenario uses and that neither side supports — a
direct message to a spawned agent, AINode continue, legacy message modes —
are rejected identically on both sides.

## Reconnect diagnostics

A read-only recorder is installed before the first navigation and survives
reloads. When the wait for the page's connection times out, the error carries
`Replay connection diagnostics`: every connection state change with its time,
navigation and load times, and the requests still pending. It changes no wait
and no retry timing.

## Keeping this page true

A new exempt field needs a written reason, a negative test and review.
Changing an action's stages or its builder requires updating the table above.
