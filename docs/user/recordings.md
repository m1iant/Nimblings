# Recordings

Nimblings ships with recorded scenarios. Each one is a complete session —
user messages, Graphs, questions, failures and recoveries — that can be played
again in a real browser while you watch.

## What is recorded and what is real

Only the model's replies come from the recording. Everything else happens for
real each time: the page sends the same requests a user's clicks would send,
tools run, files are written in a fresh temporary workspace, commands start
and stop, Graph steps execute, and the next request to the model is built from
those real results.

This is why the recordings serve two purposes. They are a demonstration you
can watch at reduced speed, and they are the acceptance test for changes to
the product and its pages: a change that breaks a real behaviour makes the
replay fail.

## Scenarios

| Scenario | What it shows |
|---|---|
| `example-1-http-server` | Captain builds a Graph that grows an HTTP service feature by feature over six FlowRuns. Then background work: a server with a wrong entry point that is corrected, a background helper that tests it, a Teammate's background command and a Teammate's background agent each blocking a FlowRun until released, a server killed from outside, and the program itself being killed, followed by the reopen report and recovery from a saved checkpoint. |
| `example-2-art-gallery` | A generative art gallery site. Two reviews run in parallel; one fails. The failure is handled once inside the FlowRun by asking you, and once by continuing a failed FlowRun from the failing step. Includes restarting the program in the middle and a Teammate whose background agent blocks a FlowRun. |
| `example-3-parallel-audit` | Three checks of a product catalogue run in parallel; one of them asks you a question while the other two keep working; the results join into one report page. |
| `example-4-async-desk` | Background commands and a timer, guiding and interrupting a Teammate directly, a loop over two batches, and a FlowRun that is paused, survives a restart and is continued. |
| `json-yaml-converter` | [A JSON and YAML converter](converter-example.md). Captain revises the preview, two Teammates build in parallel, and a lost blank line goes back to the author who can fix it. The reviewed converters become an offline page. |

The parallel audit and async desk are the default set. The HTTP server, art
gallery and converter are in the extended set.

![The completed converter recording in Timeline, with both parallel authors, the repair and the final checks.](../images/converter-timeline.png)

## Watching one

Follow [Watch a recorded scenario](../replay/watching.md) to install Chromium,
pick a scenario and control playback in the browser.
