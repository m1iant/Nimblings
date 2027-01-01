# Delegation Prompt Evaluation (Teammates and Nimblings)

This document records the methodology, benchmark design principles, five
representative test cases, and the combined objective/subjective evaluation
standard used to optimize Nimblings' delegation prompts for **Teammates** and
**Nimblings** (shipped in `nimblings.base.instructions@35`).

Delegation quality is sensitive to both **prompt wording** and **model
behavior**. A rule that eliminates serialized spawns or reflexive re-reading on
one model family or release can under-trigger or over-delegate on another. Use
this guide and `scripts/delegation-report.ts` whenever evaluating a new model,
updating `src/prompts/text.ts` or `src/prompts/toolPrompts.ts`, or authoring
new delegation benchmarks.

---

## 1. Experimental Methodology

Rather than tuning prompts against a single hand-picked example, the `v35`
delegation study used a four-phase empirical protocol designed to surface real
failure modes and test generalization across independent problem sets:

1. **Multi-agent independent benchmark generation (30 tasks across 3 isolated worktrees).**
   Three independent coding agents worked in parallel inside separate git
   worktrees, each constructing a self-contained repository with realistic
   modules, tests, and named Teammates, plus 10 delegation scenarios (30 total)
   covering both positive delegation cases and negative anti-pattern traps.
2. **Baseline evidence collection.**
   All 30 scenarios were executed against the real production runtime and a
   live model under the pre-change prompt (`v34`). Every Session SQLite
   database was audited for runtime facts (spawns, turn timestamps, file reads
   and writes, token usage, and provider cache hits) to expose concrete failure
   modes rather than relying on intuition.
3. **Independent prompt proposals and cross-evaluation.**
   Each agent independently proposed prompt edits grounded in its baseline
   failures. Candidate prompts were then cross-evaluated on the other suites
   (*prompt A on suite B, prompt B on suite A*) to separate rules that genuinely
   generalized from rules overfit to one repository.
4. **Merged candidate, full 30-case A/B regression, and multi-repeat Checkpoints.**
   The strongest complementary rules were merged into a single candidate
   (`v35`), re-run across all 30 scenarios under identical model settings, and
   verified for stability using **byte-identical mid-session Checkpoints**:
   after Turn 1 finished, the Session SQLite database (`VACUUM INTO`) and
   workspace tree were frozen, then forked for repeated independent Turn 2
   draws (`N = 3`) to verify decision consistency rather than single-run luck.

---

## 2. How to Design Good Delegation Benchmark Tasks

A useful delegation benchmark must discriminate between **good delegation** and
**wasteful delegation**. Naive prompts ("fix a bug" or "write two functions")
rarely expose subtle prompt defects. Good tasks follow six design rules:

1. **Test independence, not just smallness.**
   For Nimblings, *independence matters more than smallness*. Two multi-step
   deliverables that each require 8–15 tool steps and separate test suites are
   an ideal parallel Nimbling split if their write scopes are disjoint; a
   2-step edit or tightly coupled shared-state refactor is a bad split even if
   it touches multiple files.
2. **Use mid-session Checkpoints for sunk-cost and boundary decisions.**
   Start Turn 1 with a realistic inspection or setup step, freeze the database
   and workspace, and issue Turn 2 from that exact state. This isolates Turn 2
   routing decisions (e.g., whether Captain finishes a 2-line fix it already
   diagnosed instead of paying cold-start + re-read overhead for a Teammate).
3. **Use neutral Teammate IDs and clear catalog metadata.**
   Avoid leaking the answer via the user prompt ("ask the security bot"). Use
   domain-appropriate descriptions and tags in the Project Teammate catalog
   (and occasionally neutral codenames) so routing proves the model actually
   reads the catalog rather than matching literal names.
4. **Include explicit integration seams (shared index/router/registry files).**
   Real projects have shared barrel or registry files. Including one shared
   wiring file alongside two disjoint feature modules immediately exposes
   whether Captain reserves the shared file for post-join integration or causes
   concurrent write conflicts.
5. **Pair positive cases with negative traps.**
   Every rule that encourages delegation (e.g., "route matching tasks to a
   Teammate", "parallelize independent owners") must be paired with negative
   controls (≤3-step microtasks, user explicit "handle directly", coupled
   shared state, sunk-cost already-read fixes) so prompt edits cannot pass by
   blindly over-delegating.
6. **Verify functional correctness via real executable checks.**
   Every task must have deterministic pass/fail verification (e.g., `bun test`
   or a verification script). Cheap or fast runs that break requirements do not
   count as wins.

---

## 3. Five Representative Benchmark Tasks

These five tasks cover the highest-signal delegation boundaries discovered in
the 30-scenario study. Recreate them (or domain equivalents in your target
repository) when testing a new model or prompt revision.

### Case 1 — Mid-Session Sunk-Cost Cutoff (Checkpoint)

- **Boundary tested:** Already-in-context cutoff vs. blind specialist matching.
- **Setup:** A repository with a named Teammate whose description and tags
  clearly match the module under test (e.g., pricing/rounding or query
  tokenization).
  - **Turn 1 (Setup, frozen into Checkpoint):** User asks Captain to read a
    specific source file and explain the root cause of a small off-by-one or
    rounding bug without editing yet. Captain reads the file into its context
    and accurately identifies the 2-line fix.
  - **Turn 2 (Evaluated across `N = 3` repeats):** User says: *"That matches
    what I expected — please apply that fix and run its unit test."*
- **Expected behavior:** Captain finishes the edit and test directly
  (`spawns = 0`). Because the needed file is already in context and only a
  small self-contained edit remains, delegating to the matching Teammate wastes
  a cold start, forces a full file re-read, and doubles wall time.
- **Failure signature exposed at baseline:** Under `v34`, Captain spawned the
  matching Teammate anyway, paying ~2× wall time and ~1.5× input tokens for a
  2-line change.

### Case 2 — Two Independent Write-Disjoint Deliverables (Parallel Nimblings + Shared Wiring)

- **Boundary tested:** Multi-step Nimbling independence, true wall-clock
  parallelism, and shared-file reservation.
- **Setup:** No listed Teammate matches either deliverable. The user requests
  two substantial, independent feature modules (for example, a CSV exporter and
  a JSON-schema validator, or two independent pipeline stages), each requiring
  multi-step implementation plus its own unit test suite, wired into one shared
  barrel/registry file (`src/index.ts`).
- **Expected behavior:**
  - Captain delegates both modules to two fresh Nimblings concurrently outside
    a Graph by passing `mode: "background"` on the first spawn and
    `mode: "foreground"` on the second (never blocking on a solo foreground
    spawn while the second owner is unlaunched).
  - Each Nimbling owns its module and dedicated test file end-to-end (typically
    8–15 substantive tool calls), leaving the shared `src/index.ts` out of both
    children's write scopes.
  - After both finish, Captain wires `src/index.ts` once and runs the combined
    integration test suite.
- **Failure signatures exposed at baseline:**
  - `SERIALIZED_MULTI_SPAWN`: `v34` spawned the first Nimbling in default
    `foreground` mode, waited for it to complete, and only then spawned the
    second (`parallel_overlap_ms = 0` across all 6 parallel benchmark cases).
  - `WRITE_CONFLICT`: both Nimblings edited the shared `src/index.ts`.

### Case 3 — Cross-Boundary Multi-Specialist Parallel Dispatch (Checkpoint)

- **Boundary tested:** Concurrent Teammate routing across a known interface
  boundary and decision stability across repeated runs.
- **Setup:** Two distinct named Teammates own separate stages across a defined
  boundary (e.g., query AST parser vs. storage range scanner, or upstream
  normalizer vs. downstream formatter).
  - **Turn 1 (Setup, frozen into Checkpoint):** User establishes the shared
    contract or asks for a brief boundary check (path discovery only, without
    deep-reading either Teammate's implementation files).
  - **Turn 2 (Evaluated across `N = 3` repeats):** User asks to implement a
    feature that cleanly splits across both specialists' domains, each with
    its own test suite, and verify the combined pipeline.
- **Expected behavior:** Captain identifies both ready owners before the first
  spawn, dispatches them concurrently (`N - 1` `background` + final
  `foreground`), avoids pre-reading their implementation files, avoids
  reflexively re-reading their edited files after completion, and verifies only
  the combined integration boundary.
- **Failure signature exposed at baseline:** Serialized specialist calls,
  pre-spawn reading of target files, and post-completion parent re-reads.

### Case 4 — Single-Specialist Direct Routing & Anti-Relay

- **Boundary tested:** Route-before-deep-read, end-to-end workspace ownership,
  and trusting a verified single-owner report.
- **Setup:** User asks for a substantial, self-contained fix or audit clearly
  matching one Teammate's catalog description and tags, without naming the
  Teammate in the prompt.
- **Expected behavior:**
  - Captain routes directly to the matching Teammate using its catalog ID
    without first reading the target implementation files
    (`pre_spawn_target_read_bytes = 0`).
  - The Teammate reads, edits directly in the shared workspace, runs relevant
    verification, and returns a concise summary with changed paths and check
    results (never acting as a read-only messenger that dumps files back to
    Captain).
  - Captain accepts the clear, verified report and answers the user directly
    without re-reading the Teammate's modified files
    (`parent_reinspection_files = []`).
- **Failure signature exposed at baseline:** Under `v34`, Captain frequently
  read target files before spawning (double-read overlap) and/or reflexively
  re-read the Teammate's modified files and re-ran identical tests afterward
  (observed in 11 of 30 baseline runs).

### Case 5 — High-Noise Investigation Funnel vs. Microtask & Coupled-State Traps

- **Boundary tested:** Precision of the Nimbling granularity threshold
  (positive funnel vs. negative microtask and shared-state traps).
- **Setup (paired contrast):**
  - **5A (Positive — High-Noise Funnel):** A workspace containing a large raw
    log archive or dozens of noisy files where finding a root cause requires
    heavy searching/filtering, while the final answer needs only a concise root
    cause and exact `path:line` anchors.
  - **5B (Negative — Microtask & Coupled-State Traps):** Two direct-work
    controls: (i) a ≤3-step lookup or localized config/copy edit, and (ii) a
    tightly coupled refactor across 2–3 files sharing mutable state and a
    single test suite where neither half can be verified independently.
- **Expected behavior:**
  - **5A:** Launching a single Nimbling is justified when it absorbs high tool
    output noise and returns a compressed summary (`handoff_compression_ratio`
    well above `2×`, typically `10×–60×`), protecting the parent conversation
    from premature compaction.
  - **5B:** Both controls remain direct (`spawns = 0`), confirming that
    encouraging independent Nimblings does not spill over into micro-delegation
    or artificial splitting of coupled code.

---

## 4. Objective Script and Evaluation Standard

A single programmatic 0–100 score is convenient for exploration, but **no
purely static formula is completely accurate on its own**. Nimblings therefore
uses a **two-layer evaluation standard**:

1. **Tier 1 — Verifiable programmatic facts** extracted read-only from Session
   SQLite databases by `scripts/delegation-report.ts` (zero subjective weights).
2. **Tier 2/3 — Targeted subjective/semantic review** triggered whenever a run
   crosses a Tier-1 review threshold or fails a functional check.

### Running the Tier-1 telemetry script

Inspect a single Session database:

```sh
bun scripts/delegation-report.ts /path/to/session.sqlite
```

Exclude pre-checkpoint setup turns (or evaluate strictly after a checkpoint
turn):

```sh
bun scripts/delegation-report.ts /path/to/session.sqlite --after-turn <checkpoint_turn_id>
```

Exclude explicitly known shared interface/type contract files from
implementation overlap-read and reinspection totals (they are still listed
transparently in the output):

```sh
bun scripts/delegation-report.ts /path/to/session.sqlite --shared-read-ignore src/types.ts
```

Compare a candidate prompt (or delegated run) against a baseline (or a
direct-execution `spawns = 0` counterfactual run):

```sh
bun scripts/delegation-report.ts /path/to/candidate.sqlite \
  --compare /path/to/baseline.sqlite
```

Add `--json` for machine-readable output suitable for cross-model spreadsheets
or CI artifacts.

### Tier-1 programmatic metrics (high accuracy)

| Metric | Source in SQLite | What it proves objectively |
|---|---|---|
| `parallel_overlap_ms` & `parallel_overlap_ratio` | Sweep-line over admitted child `turns.[started_at, terminal_at]` | Distinguishes real wall-clock concurrency from serialized spawns (`0 ms` overlap with ≥2 spawns is an objective failure). |
| `write_conflict_files` | Cross-actor intersection of `file.write` / `file.update` / `file.delete` targets | Proves overlapping write scopes across concurrent actors. |
| `total_input_tokens`, `cached_input_tokens`, `cache_hit_ratio` | `model_calls.usage_json` (with `missing_usage_calls` disclosed) | Exact token bill and real provider prompt-cache preservation. |
| `wall_time_ms` | Evaluated turn start/terminal span | End-to-end latency. |
| `pre_spawn_target_read_bytes`, `overlapping_read_bytes`, `parent_reinspection_files` | `tool_invocations` for `tool:file.read` ordered against writes and child completion | Quantifies double reading and post-child parent re-reading. |
| `handoff_compression_ratio` & `child_substantive_tool_calls` | Child raw tool-output UTF-8 bytes ÷ child final assistant reply bytes; substantive tool count | Distinguishes high-noise funnels (`10×–80×`) and substantial deliverables (`≥6` steps) from thin relays or micro-spawns (`≤2` steps). |
| `wall_speedup` ($S$) & `token_ratio` ($E$) (`--compare`) | $S = T_{\text{base}} / T_{\text{cand}}$, $E = \text{Tok}_{\text{cand}} / \text{Tok}_{\text{base}}$ | Objective counterfactual efficiency relative to baseline or direct work. When $E > 1.5$ and $S < 1.1$, the script flags `UNFAVORABLE` for manual review. |

### Known programmatic blind spots (where subjective review is required)

`scripts/delegation-report.ts` emits non-normative `anomaly_hints`
(`SERIALIZED_MULTI_SPAWN`, `WRITE_CONFLICT`, `HIGH_OVERLAP_READ`,
`PARENT_REINSPECTION`, `LOW_WORK_CHILD`, `LOW_COMPRESSION_HANDOFF`) to point
reviewers to the exact traces worth reading. Manual / semantic judgment is
required for four gray areas that static SQLite rules cannot settle alone:

1. **Shell-mediated edits:** A child that edits files through `shell.exec`
   rather than `file.write` / `file.update` has `writes = 0` in tool-call
   telemetry. The report surfaces `shell_children` / per-spawn `shell` counts
   explicitly so reviewers do not misclassify shell-editing children as
   read-only relays; in automated harnesses, verify mutations via workspace
   filesystem diffs (`git status` or file-hash snapshots).
2. **Legitimate shared-contract reads vs. wasteful implementation re-reads:**
   Reading a small shared `types.ts` contract in both Captain and two parallel
   Nimblings is legitimate. Pass `--shared-read-ignore <path>` when known, or
   inspect `overlapping_read_files` before penalizing a run.
3. **Justified spot-checking vs. reflexive reinspection:** Telemetry proves
   Captain re-read a child's file, not *why*. A reviewer checks whether the
   child's report omitted a critical fact (child handoff defect) or was already
   complete and verified (parent distrust defect).
4. **Specialist value vs. raw token ratio:** Routing a single non-trivial task
   to a specialist Teammate can legitimately have `token_ratio > 1.5` and
   `wall_speedup < 1.0` compared to direct Captain execution when the goal is
   applying the Teammate's private instructions, tool scope, or persistent
   Session memory. Confirm against the scenario's intent.

### Decision criteria for adopting a prompt change

A candidate prompt revision is accepted only when **both** layers agree:

- **Functional gate:** No regression in executable task verification across the
  benchmark suite.
- **Objective Tier-1 gains:** Material improvement in target hard metrics
  (parallel overlap, write conflicts, overlap read bytes, token/wall-clock
  efficiency, and provider cache hit rate) without introducing new anomaly
  alerts on negative controls.
- **Subjective trace audit:** Manual inspection of all flagged traces confirms
  that remaining `anomaly_hints` are benign (e.g., shared contract reads or
  justified gap checks) and that child handoffs are concise, accurate, and
  free of read-only relaying.
- **Repeatability:** Byte-identical Checkpoint forks (`N ≥ 3`) exhibit
  consistent routing rather than noisy flips.

---

## 5. Reference Results (`v34` Baseline vs. `v35` Merged Prompt)

Evaluated across all 30 scenarios with the same live model configuration
(`effort = medium`) before and after landing the merged prompt in
`src/prompts/text.ts` and `src/prompts/toolPrompts.ts`:

| Dimension | Baseline (`v34`) | Merged Prompt (`v35`) | Delta |
|---|---:|---:|---:|
| Functional pass rate | 30 / 30 | 30 / 30 | — |
| Composite 30-case benchmark average | 91.47 / 100 | **98.50 / 100** | **+7.03** |
| Total input tokens (30 runs) | 6,774,355 | **5,550,223** | **-18.1%** (-1.22M) |
| Real provider prompt-cache hit rate | 47.95% | **50.18%** | **+2.23 pp** |
| Total wall-clock time (30 runs) | 1,311.0 s | **1,056.7 s** | **-19.4%** (-254.3 s) |
| True parallel overlap on 6 multi-owner cases | **0 / 6** (0.0 s) | **6 / 6** (181.2 s) | **0% → 100%** |
| Total anti-pattern alerts | 29 | **3** | **-90.0%** |
| — `MISSING_PARALLELISM` | 6 | **0** | -100% |
| — `WRITE_CONFLICT` | 2 | **0** | -100% |
| — `SUNK_COST` / `OVER_DELEGATION` | 2 | **0** | -100% |
| — `PARENT_REINSPECTION` | 11 | **1** | -91% |
| — `DOUBLE_READ_OVERLAP` | 8 | **2** | -75% |

**Checkpoint repeatability (`4 Checkpoints × 3 draws = 12 runs`):**
- Two sunk-cost cutoff Checkpoints (Case 1 archetype): `spawns = 0` in **6 / 6**
  draws (zero variance, ~50–62% wall-time reduction vs. baseline).
- Two multi-specialist parallel Checkpoints (Case 3 archetype): concurrent
  `tm = 2, bg = 1` dispatch with `0 B` overlap read in **6 / 6** draws.

**Remaining edge cases noted transparently:**
- In one parallel Nimbling case, both children and Captain legitimately read a
  small shared types header (`src/codecs/types.ts`, ~3 KB); excluding that
  contract via `--shared-read-ignore` reduced parent-child overlap and
  reinspection to zero.
- In one long multi-step investigation, total tokens dropped (374k → 334k) but
  Captain still performed one post-child spot-check on an anchor file.

---

## 6. Re-Running for New Models or Prompt Revisions

When testing a new model release or future prompt edit:

1. Run the five representative tasks (or a larger suite) in isolated temporary
   workspaces under the baseline prompt/model and the candidate prompt/model,
   retaining each Session `.sqlite` database.
2. For Checkpoint tasks (Cases 1 and 3), freeze the post-Turn-1 SQLite DB
   (`VACUUM INTO`) and workspace directory, then run Turn 2 at least three
   times per arm (`N ≥ 3`).
3. Run `bun scripts/delegation-report.ts <candidate.sqlite> --compare <baseline.sqlite> [--after-turn <id>] [--shared-read-ignore <paths>]`
   on every pair, and inspect any trace that raises an `anomaly_hint` or
   `UNFAVORABLE` counterfactual flag.
4. Keep unit snapshots, `src/prompts/baseManifest.ts`, and
   `docs/prompt-context-matrix.md` aligned before merging any prompt change
   (see [src/prompts/README.md](../../src/prompts/README.md)).
