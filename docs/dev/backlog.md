# Backlog

Known open items. An item stays here until it is fixed or explicitly dropped.
This page does not track tasks in progress or who is working on what.

## Intermittent failures

Handling rules are in [testing](testing.md#an-intermittent-failure). Do not
attribute an occurrence of these to the branch that happened to hit it.

| Item | What is known | Next step |
|---|---|---|
| Occasional timeout in the offline replay of the HTTP scenario | Cause not established. The first `model_completion_fenced` now records the call and Turn state | Read the recorded state at the next occurrence |
| The sidebar occasionally does not show a Graph that Captain has just built | One read of the Session page hung and blocked later refreshes. The page now recovers by itself: reads have a deadline with retries, and a live connection that delivers nothing reconnects. Where the original request stalled — browser, page server forwarding or host — is unknown | Failure evidence now includes the timing of recent reads and the connection timeline; inspect it at the next occurrence |
| Page replay waits are close to the page's reconnect delay | After a dropped live connection the page first retries after about five seconds; replay waits for the page are eight to ten seconds, so one drop can exhaust a wait under load | Decide whether replay should wait on an explicit "connected and refreshed" signal instead of a fixed time |
| A page replay step occasionally finds its target element detached | Seen once in the HTTP scenario at 1200×800: `scrollIntoViewIfNeeded` failed because a re-render replaced the element; the same step passed on rerun | If it recurs, re-resolve the locator after a re-render instead of holding the element handle |
| The test page server sometimes does not close in the Background layout browser test | Reproduced rarely on an unchanged tree; which part of closing hangs was not captured. The fixture scans the whole repository for entry points | The fixture's dependency scan is already limited to its own entry. If it recurs, wrap `close` with a diagnostic that reports what has not finished |

## Product

| Item | Detail |
|---|---|
| Direct guidance stores its text differently from queued guidance | A message guided from the queue reuses the queued item, which is plain text. The direct steer route stores structured content, so the model receives the same text twice in that request. Unifying it changes the offline requests of the two scenarios that contain guidance, so it needs its own verification |
| Several tabs can exhaust the browser's connections to the host | Each tab keeps one live connection open, and browsers allow about six connections per host over HTTP/1.1. With enough tabs, ordinary reads queue behind live connections. Not scheduled; to be discussed |
| A read that is slow for a good reason still fails after its retries | The first attempt waits 8 seconds and retries wait 30. Reads on a very large Session have not been measured |
| Captain cannot confirm that a lost command has ended | Only the user can record that confirmation. Letting Captain do it would need a structured, attributed confirmation action |

## Tests and tooling

| Item | Detail |
|---|---|
| Whole-project coverage aggregation | Not supported; see [testing](testing.md#coverage). Needs exact function identities across runtimes before thresholds can be verified |

## Not planned now

- Sub-Graphs as first-class objects with their own identity and ownership.
- Accessibility work for low vision and small type beyond the two desktop
  viewports that are checked.
- Stronger input contracts per node at compile time (producer, field and
  availability inference).
