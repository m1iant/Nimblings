# Lessons learned

Conclusions from the code-quality refactor and the asynchronous-runtime
redesign that remain useful. Only conclusions are kept; process records were
discarded.

## What was verified, and how

- **The acceptance surface.** The unit suites with the database diagram test,
  the replay host tests, the browser tests, and the four registered scenarios
  in strict offline replay and in page replay at two widths. The scenarios are
  the acceptance standard for the pages: the product owner watches a slow
  replay and sees the product being operated.
- **Checkpoints make authoring affordable.** Authoring mode can continue from
  a saved checkpoint, including while a background server or agent is running,
  which a test hook takes over. Adding one response drops from about ten
  minutes to one or two. Correctness is still judged by a strict replay from
  the beginning.
- **Page and offline replay must share one correspondence logic.** Page replay
  intercepts the browser's request, compares it in full with the request
  offline replay would send, registers it through the same function, and lets
  replay decide when to release it. Before this, page-only gaps kept surfacing
  one after another, because two code paths each inferred the mapping in their
  own way.
- **Proving that model requests did not change.** Whole requests contain
  run-to-run noise. Two instruments are used: a comparer for user-message
  input items only, and normalization limited to runtime facts with a known
  source (paths, runtime identifiers, database time, native durations, ports).
  Remaining differences are listed, not hidden.
- **Failures must leave evidence.** A page failure attaches the connection
  timeline and recent reads. An unexplained intermittent failure gets
  diagnostics first; widening a wait does not settle it.

## Process

- **Merge product changes one at a time and run the full set immediately.**
  When several are merged before testing, a red result cannot be attributed.
  Every time the main branch went red, the cause was "only the related tests
  were run": a browser test directory, a test registration or a stale
  assertion had been missed.
- **Before handing over, find all affected tests by keyword** — file names,
  entry points, old shapes in assertions, including the browser test
  directory — and run the structure and coverage-policy tests.
- **Limit concurrent page tests to two per machine and wait when the load is
  high.** Under heavy load a batch of timeouts appears that exists only under
  that load, and rerunning them wastes far more time than waiting.
- **Tier the review.** Tool-and-test changes go to a reviewer who traces code
  path by path and finds missed cases. Product and page changes go to a
  reviewer who judges from the picture and from the user's side. Both kinds of
  review sent back real problems.
- **Acceptance by the product owner on the real page is the most effective
  check.** A local before/after comparison page plus a slow replay exposes
  misalignment, repeated information and unclear wording faster than any test.

## Recordings and prompts

- **Change recordings only as far as needed.** Responses may be authored, but
  each one is registered in the provenance manifest and existing responses
  stay byte-identical. When a recording hits a tooling gap, fix the tooling
  instead of changing the story to avoid it: the avoided path is usually the
  boundary the recording was meant to test.
- **Prompt changes.** Changing the one sentence at the origin of a problem
  works better than deleting whole sections. Test each change with at least
  three fitting examples, one change at a time. Short principle sentences,
  such as "a check written for this task can be challenged", change agent
  behaviour considerably.
- **Assigning work to AI agents.** State the cause, the file paths, what to
  do, what not to do and when to stop and ask. Require a failing test first
  and proof that reverting the fix makes it fail again. Ask for a ten-line
  summary at the top of the result.

Open items that came out of this work are in [backlog](backlog.md).
