# Send a message or guide an agent

Open **Captain** for a project request. To talk to a helper, select its
name in the sidebar. You can expand a tool row to inspect its input and
output. **Messages** jumps to an earlier input, and **Back to latest**
returns to current work.

## Who you can talk to

### Captain

Captain is always first in the sidebar. It works on your request with its own
tools, hands tasks to Teammates and Nimblings, and builds and runs
[Graphs](graphs.md). Only Captain can change Graphs and Teammates.
Each new Session draws one of sixteen Captain portraits and keeps it
when you return to that Session.
Open **Details → Avatar** to choose a different Captain portrait for that
Session. **Automatic** restores the Session's original choice.

### Teammates

A Teammate is a named helper defined once for the Workspace: a name, a
description, a prompt, the abilities it may use and an avatar. Create and edit
Teammates in the **Teammates** manager (the people icon at the top of the
sidebar), or ask Captain to create one. Unsaved edits in the manager are kept
while you look at another Teammate and are marked `Unsaved`.
When Captain creates a Teammate, it chooses an avatar category for the role.
The program prefers common, unused portraits from that category. Planet
portraits are lower priority. You can select any portrait in the manager.

A Teammate has one conversation per Session. Open it from the **Teammates**
group in the sidebar. Work arrives in it from three sources, and the page marks
each one:

| Source | How it looks |
|---|---|
| You typed a message | A plain message, no label |
| Another agent handed over a task | A thin, continuous warm gradient along the left edge, starting with `Task from <sender>` and ending with `Result returned to <sender> · time · status` |
| A Graph step that runs as this Teammate | A tinted stretch labelled with the step name and `FlowRun N · Attempt A` |

Open **Details** at the top right to read the Teammate's description and
prompt.

### Nimblings

A Nimbling is an unnamed helper for one task. Captain or a Teammate starts one
when a job should be done in a separate conversation. You can also create one
yourself with **New Nimbling** at the top of the sidebar. They are named
`Nimbling 1`, `Nimbling 2`, and so on. A Nimbling can use tools but cannot hand work
to other agents.
Creating one opens its conversation and focuses the message box. Selecting
the same Nimbling in the sidebar returns to that tab.
Each new Nimbling draws a portrait from its own pool and keeps it when
you reopen its conversation.
Open **Details → Avatar** to save a different portrait for that Nimbling.
**Automatic** restores the assigned portrait.

When an agent hands a task to a helper, the row in its conversation shows the
task and has **Open detail**, which opens the helper's own conversation.

## Sending a message

When the agent is idle, your message appears at once and the agent starts
replying.

### Sending while an agent is busy

If the agent is in the middle of a reply, your message waits in a queue shown
above the message box as **Queued inputs**. Each queued message has controls:

| I want the agent to… | Action |
|---|---|
| Finish the current reply and take this next | Leave the message queued. Use **Edit**, the up and down arrows, or **Cancel** before delivery. |
| Use my correction during the current reply | Choose **Guide**. The agent reads it at the next model-request boundary. |
| Stop the current work and take this message next | Choose **Run now** when available. Other queued messages keep their order. |
| Wait before starting queued work | Choose **Hold queue**, then **Release queue** when ready. |
| Remove every queued message | Use **Clear**. |

A message that was delivered as guidance carries a small `Guide` mark in the
history. The mark appears only after the running reply has actually received
the message.

### Sending to a Teammate that is inside a Graph step

When a Teammate is working for a Graph step, a line above the message box
says where it is — `In <step name> · Working`, `Waiting for your answer` or
`Waiting for your reply` — with **Show in graph**. What your message does
depends on that state:

| The step is… | Your message… |
|---|---|
| Working | Guides the step; it is read before the next action. |
| Waiting for you to pick an answer in a questionnaire | Replaces the questionnaire answer and is handed to the step. |
| Waiting for your written reply | Is the reply. |

None of these makes the FlowRun fail.

## Questions from an agent

An agent can ask in plain text; you answer by sending a message.

It can also show a **questionnaire**: a card with one or more questions, each
with options and an **Other** field. Choose an answer for every question and
press **Answer**. Sending an ordinary message instead answers in your own
words. After you answer, the question and your answer stay in the history at
the place where they were asked.

An answer can resume a waiting step while other steps in the same FlowRun are
still working.

Questions from a running Graph also appear at the bottom of the Captain page, so
you do not have to search for the step that is waiting.

## Interrupting a reply

**Interrupt** next to the message box ends the reply that is running in this
conversation, together with anything it is waiting for in the foreground. The
conversation stays open. Background commands, background agents, timers and
the FlowRun continue.

- Captain: an interrupted reply is not continued on its own. **Resume** appears
  beside the message box, with the number of messages queued behind it.
- A Teammate inside a Graph step: the reply ends but the step stays open and
  waits for your next message. The page shows `Interrupting…` and then
  `Interrupted · waiting for your reply`.

Interrupt is one of several controls with different scopes; see
[Controls compared](background-work.md#controls-compared).

## Reading the history

- Each tool call is one row with a short summary, the outcome and the
  duration. Open the row, or press **Open detail**, for the full input and
  output when those details are available. Looking up the avatar catalog
  shows only a brief status.
- Long histories load older replies as you scroll up. If you scroll away from
  the end, **Back to latest** returns to it.
- **Messages** at the top right lists every input in this conversation, oldest
  first, with a filter box. Each line shows who sent it: you, a Graph step, a
  task from another agent, or a runtime notice. Select a line to jump to it.
- When the model is reasoning, the page shows **Thinking** and a short
  summary on one line. Summaries are not kept in the visible history.
- A line reading `Context compacted` marks a point where older history was
  replaced by a summary so the conversation fits the model's limit.
- Each finished reply ends with a small timestamp. Hover to see the full date
  and time.

## State marks

The same marks are used in the sidebar, on tabs and on the Graph canvas.

| Mark | Meaning |
|---|---|
| Green spinner | Working |
| Yellow spinner | Queued, pausing, or Captain waiting for an agent it started |
| Blinking yellow exclamation mark | Waiting for your answer |
| Yellow still ring | Paused |
| Purple still ring | Interrupted or cancelled on purpose |
| Red dot | Failed |
| Green dot | Finished successfully and not yet viewed |
| No mark | Idle, or finished and viewed |

Hover over a mark for its description. "Viewed" is remembered in your browser
only.
