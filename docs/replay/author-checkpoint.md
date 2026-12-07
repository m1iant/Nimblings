# Author checkpoint

Adding one response near the end of a long scenario would otherwise replay
everything before it. In authoring mode a run can be saved at a chosen point
and continued from there. Checkpoints exist only for authoring: a formal
strict replay refuses checkpoint options and always runs from the beginning,
and correctness is judged by that run.

A checkpoint must be rebuilt after the main branch changes. If the hash of
the product code, the replay tooling, the effective configuration or the
skills has changed, the checkpoint is refused with the category that changed.

## Commands

```sh
bun run replay:author --scenario <id> --run-id save-01 \
  --checkpoint-out /absolute/path/checkpoint \
  --checkpoint-after-response 178 [--checkpoint-after-action <action-id>]

bun run replay:author --scenario <id> --run-id continue-01 \
  --resume-checkpoint /absolute/path/checkpoint
```

`N` is the number of responses actually consumed. The check happens after an
action and its lifecycle controls have completed and before the next action
is dispatched. A point inside an unfinished Turn, a count already passed, or a
missing response is refused. Give the action as well to state the boundary
explicitly. The checkpoint directory must not exist and must be separate from
run and artifact directories; an existing checkpoint is never overwritten.

## Quiet points

By default a checkpoint is taken only where nothing is in flight. The check
reads the durable state of every opened Session: Turns, operations,
background commands and agents, reminders, FlowRuns and NodeRuns, pending
questionnaires, queued commands and holds, owed notices and Stop summaries,
Kill cleanup, Session pause and unresolved reopen items. The replay ledger
must have no unsettled claim or route, and the host must have no live model
stream, request, managed process, preview or author wait. A live server, a
background client, a paused FlowRun or a waiting questionnaire is refused; it is
not closed to manufacture quiet.

Saving uses the product's normal close, confirms that every Session's epoch is
closed, then copies the database with `VACUUM INTO`, the workspace, Session
artifacts and tool state, hashes every file and publishes the directory
atomically. A checkpoint stores no processes, ports, page DOM or credentials.

## Contents

`manifest.json`, `tool-state.json`, `replay-ledger.sqlite`, `input/`,
`workspace/`, `session/`. The manifest records the source run, `N`, the order
of consumed entries, the actions, messages and responses already used,
provenance and runtime references, file digests, and the code and
environment hashes. Appending unused responses to the scenario is allowed;
any change to the used prefix is refused.

## Resuming

The checkpoint is copied to new resource roots and the Session is reopened.
Only the storage location of file artifacts is adjusted; events and prompt
content are not modified. A new ledger imports the real consumption and
routing of the source run; `checkpoint-lineage.json` records the origin.
A quiet reopening produces no reopen report, no attention item, no hold and
no automatic recovery.

## Comparing the next request

To show that a resumed run sends the same next request as a run from the
beginning, the requests at the same coordinate are compared with the shared
rules in [request diff normalization](request-diff-normalization.md). Paths of
the original roots and of the current roots are replaced by the same role
placeholders. Epochs, event sequence numbers, content, order, absence and new
reports are still compared.

For this comparison the source run, the runs from the beginning and the
resumed run must use run ids of the same byte length, with the same parent
directory and naming for their resource roots, so that workspace paths have
equal length. A path is part of a tool result's output budget; a shorter path
lets a truncated file read show a few more bytes, which no later substitution
can undo.

A partial authoring export is never a strict pass.

## Taking over background work

With `--checkpoint-allow-takeover true` on the save command, a checkpoint may
be taken while background commands are running and while background agents or
Captain are between two model calls. Everything else that is not quiet is still
refused. Scenarios that declare `server.sigkill` use an isolated host and
do not support takeover.

- **Saving.** The process groups of the running commands are paused, output
  already read is drained, and a consistent copy of database and files is
  made. The manifest's `takeovers` record each command's real ownership,
  command line, working directory, controlled environment, old process id,
  output buffers and offsets; for agents, the spawn, actor, conversation and
  Turn. The checkpoint is published only after the source host has closed
  normally.
- **Resuming.** Only a test host with the explicit
  `StartNimblingsServerInput.testCheckpointTakeover` capability and
  `liveProviderCalls: false` can resume one. Before ordinary startup recovery
  it verifies every takeover's ownership and the remaining quiet conditions,
  and continues the copied, still-open runtime epoch instead of recording a
  lost host. The original tool ports are probed and reused; a surviving old
  process or port holder is refused. Each command is really started again with
  the same command line and attached to its original process reference; its
  stored output is loaded once and not sent to the page again, and readiness
  is verified on new output. Agents continue their original Turn.
- **While an action was unfinished**, the next model allocation of a taken
  over Turn is held until the action's real wait window has been
  re-established. Only a Captain message keeps its original accepted receipt
  across a checkpoint; other actions must be at a complete boundary.

What differs after a takeover: process id, process group, real start time and
later durations change; the port is reused. A restarted process loses its
in-memory state and its connections, and a one-shot background command that
was halfway through starts again from the beginning and repeats its side
effects — so takeover suits long-lived commands such as servers. The next
request is unaffected if it reads only stored results; later process
inspection, exit results and repeated output can carry the differences into
requests. They are recorded and judged by comparison, never added to the
normalization rules.

Ordinary startup never has this capability: it always opens a new epoch,
handles lost processes and produces the reopen report. Pages and
configuration have no entry to it.
