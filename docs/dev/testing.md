# Testing

What each test layer proves, what to run while developing and before merging,
how timeouts scale, how to handle an intermittent failure, and the state of
coverage. The exact commands are in [commands](commands.md).

A passing test proves the paths and assertions it executed, nothing more. A
deterministic replay does not prove that a model would solve the task under a
different prompt, and a coverage number is not functional completeness.

## Layers

Tests live in `src/test/cases/`; shared fixtures and harnesses in
`src/test/support/`; scenario inputs in `src/test/data/scenarios/`; test
tooling in `src/test/tooling/`.

| Layer | Location | Proves |
|---|---|---|
| Unit, storage, component | `unit/node`, `unit/bun` | Tool schemas and correctable failures, request assembly, permissions and history isolation, budgets and truncation, state derivation, queue identity, storage invariants, page components |
| Structure and policy | `unit/bun/tooling/testing.test.ts`, `unit/node/tooling/coverageGate.test.ts` | Import boundaries, package ownership, file size, test portfolio completeness |
| Integration | `integration/` | Process-level behaviour and the database diagram |
| Comprehensive stories | `comprehensive/` | Complete native flows with a scripted model: write a file, run a failing command, feed the failure to the next request, repair, rerun; listening servers and readiness; parallel Teammates; guard repair loops; input waits and queues; kill and restart of the host with the same database |
| Offline replay | `replay/` | The replay protocol itself: routing, export, terminal states, recovery, checkpoints |
| Browser | `e2e/webUI` | Real pages against real hosts: interaction, interruption, recovery, layout |
| Scenarios | `test:scenarios`, `test:scenarios:extended` | The registered recordings from the page: real requests, real tools, the product UI in two viewports, and the generated applications |

Add a regression at the lowest layer that can express it. Do not grow a large
story to carry every edge case.

## Scenarios

A scenario replays only model responses. The page issues the original
requests; tools, Graph execution, storage and the next model request are real.
A scenario run may not replace browser requests, inject tool results or
events, or write to the database to make a check pass.

| Scenario | Set | Story |
|---|---|---|
| `example-3-parallel-audit` | Default | Three parallel checks join once; one branch asks the user while the other two keep running; one node writes the report |
| `example-4-async-desk` | Default | Background command and reminder, direct Guide and Interrupt of a Teammate, a two-batch loop, pause and restart during review |
| `example-1-http-server` | Extended | Six FlowRuns growing an HTTP service, then background failures, an external kill, a host kill with reopen report, and busy Teammates blocking FlowRuns |
| `example-2-art-gallery` | Extended | Parallel reviews with one failure, handled once inside the FlowRun and once by continuing from the failed step |

Each scenario and viewport runs in its own child process with its own working
directory, database, page server cache, browser and port. The parent records
every exit code and result; a missing result, a killed process or a browser
failure cannot produce an overall pass.

After a strict replay, `scenario-check` also runs generic page checks
(`src/test/tooling/replay/commands/scenarioProductChecks.ts`): every FlowRun's
Graph page matches its Graph version, nodes do not overlap, visited nodes are
numbered, a Decision shows its chosen branch, a Guard opens, the canvas replay
plays through, an AINode conversation and a detail open, and the run has no
console errors or HTTP responses of 400 or above.

The registered identities are `DEFAULT_SCENARIO_IDS` and
`EXTENDED_SCENARIO_IDS` in
`src/test/tooling/replay/engine/scenarioInput.ts`. Adding a scenario
means registering it there.

## What to run when

**While developing**: run the new or changed tests and the ones that failed
last time. Do not run whole suites after every edit. For a prompt-only change,
ordinary tests are not needed; check the pinned hashes described in
`src/prompts/README.md`.

**Before a change is merged**: `typecheck`, the structure test, and the unit
directories touched. A change to replay tooling adds the replay tests and the
strict offline replay of the scenarios it affects. A change to the product or
its pages adds the browser tests for the area and one page cell of an affected
scenario.

**At merge**: the full set — `test:all` and the extended scenarios — is run
once by whoever merges, not by every branch.

**Capacity**: at most eight heavy processes at once on one machine, each with
its own working directory, database, artifact directory and port. At most two
page test runs at once. Check what is already running before starting. Test runs
that snapshot the worktree (comprehensive stories, replay, scenarios) must not
overlap with edits to repository files.

SQL work benchmarks use the native `sqlite3` CLI on PATH. The Java HTTP
evidence fixture uses a native JDK on PATH or in `JAVA_HOME`.

The Bun group runs the Teammate notice-budget and model input sampling suites
serially so their durable writes fit the ordinary test deadline. The unit test
watchdog and Playwright trace stall observer use the native `lsof` on PATH on
Linux and capture process samples on macOS.

On Ubuntu Linux and WSL, keep test copies and their temporary directories on
the Linux filesystem. Install the native test tools and the Chromium build
matched to the locked Playwright version from the repository root:

```sh
sudo apt-get update
sudo apt-get install lsof sqlite3 ripgrep libxml2-utils openjdk-21-jdk-headless trash-cli
bun install --frozen-lockfile
bun node_modules/@playwright/test/cli.js install --with-deps chromium
```

The database diagram verifier uses `xmllint` from `libxml2-utils`. The tests
that exercise retiring upload staging and draft Sessions use `trash-cli`,
just as the product does on Linux. Give each test run its own `XDG_DATA_HOME`
to keep the test's trash entries with its other temporary data.

On WSL, concurrent SQLite fixture commits can contend with other disk writes.
Run ordinary discovery with a private Linux tmpfs directory when the virtual
disk is under load. SQLite still uses files, transactions and database reopen
in this profile. The repository and retained test evidence stay on disk.

```sh
(
  test_tmp=$(mktemp -d /dev/shm/nimblings-test.XXXXXX) || exit
  trap 'rm -rf -- "$test_tmp"' EXIT
  TMPDIR="$test_tmp" bun run test:full-discovery
)
```

Formal scenario recordings are re-recorded only with explicit authorization.

## Time limits

`testTime(ms)` in `src/test/support/common/testTime.ts` multiplies every
"longest time to wait" by `NIMBLINGS_TEST_TIME_SCALE`. Use it for every explicit
timeout in tests so a slow machine can be given more time without editing
tests. The scale lengthens deadlines; it never changes what is asserted.

## An intermittent failure

1. Keep the evidence of the failing run before rerunning.
2. Name the most likely cause with file and line, and say whether it can be
   reproduced on demand.
3. Fix the cause. Do not loosen the assertion, add a retry or enlarge the
   timeout to make it pass.
4. If the cause cannot be found, add diagnostics that will explain the next
   occurrence, and record it in [backlog](backlog.md) as known intermittent
   rather than attributing it to whichever branch hit it.

## Coverage

Only line and function coverage of executable code are tracked. The global
thresholds are 86% of lines and 91% of functions, with per-package thresholds
in `src/test/tooling/coverage/nativeCoveragePolicy.ts`. Thresholds are not
lowered and low-coverage production files are not excluded. Counters are never
injected into product code.

Whole-project aggregation is **not supported yet**: the Node, Bun, child
process and browser runtimes do not export function identities that can be
merged exactly, so `test:coverage` and `test:coverage:report` explain this and
exit 1. `test:coverage:node` produces a Node-only partial report. A partial
report cannot show that a threshold is met.

## Keeping this page true

Changing a test command, a layer's scope or the registered scenarios requires
updating this page and [commands](commands.md) in the same commit.
