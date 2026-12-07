# Find and control background work

Open **Background** in the sidebar to see active commands, helpers and
timers. Each row names the agent that started it. Select a command for its
working directory and console output, or a helper for its conversation.
**Ended background** lists finished work.

When a job ends or a timer fires, the owner receives a notice. Open the
notice in that conversation to inspect the result. For a foreground command
you want to leave running, use **Move to background** when the tool row
offers it.

## What can run in the background

| Kind | Example | Started by |
|---|---|---|
| Background command | A development server, a long test run | Captain, or a Teammate outside a Graph |
| Background agent | A Nimbling or Teammate given a task that takes a while | Captain, or a Teammate outside a Graph |
| Timer | "Check again in ten minutes" | Captain, or a Teammate outside a Graph |
| Background FlowRun | A FlowRun that Captain started and stopped waiting for | Captain |

Steps inside a Graph always work in the foreground, and a Nimbling cannot start
background work.

A timer fires once, between 10 seconds and 7 days after it is set, and carries
a short note.

A long foreground command can also become a background command while it runs:
press **Move to background** on its row in Captain's conversation, or the agent
can ask for it to be handed back automatically after a number of seconds. The
command keeps running either way.

## Where results go

Background work reports to the agent that started it. You do not need to poll.

- When a background command ends, or a background agent finishes, fails or is
  stopped, or a timer fires, the owner receives a **notice**.
- If the owner is in the middle of a reply, it reads the notice before its
  next step. If the owner is idle, the notice starts a new reply.
- In the conversation, a notice is a row such as `Background task completed ·
  <task>` with a link to the item. The exact text the agent received is folded
  under **Notice text**.
- A notice is delivered at most three times. If it is never read, the page
  says so and nothing more is sent.

When closing Nimblings confirms that a background command ended, its notice
distinguishes that from completing the task. If no output was captured, it
says so. While the close stop is still unconfirmed, the notice asks the
agent to check the process for final output instead.

After Nimblings has been reopened following a crash, notices are held until you
send your next message in that conversation. The sidebar then shows `N results
waiting`.

## Background sections in the sidebar

**Background** lists what is running now. **Ended background** is a separate
section at the same level and lists what has finished, most recent first.

Each row shows the program or task name, its arguments, its state, and `By
<owner>`. Hover for the full command. Rows have **Stop** or **Cancel**.

Open a row to see its page:

- A command's page shows the full command, working directory, live console
  output, who started it, who stopped it and when. It states when it will be
  stopped on its own: `Stops when its FlowRun ends.` or `Stops when the Session
  closes.`
- A background agent's page is its own conversation.

The tool row in the owner's conversation and the row in the sidebar open the
same page.
Select a background item to draw a dashed line to the agent that started
it. Select the agent to see the lines to the ongoing background items it
started that are visible in the sidebar.

If a command could not be stopped, its page offers **Retry stop**. If its
state cannot be determined — typically after a crash — the page offers
**Confirm it has ended**. That records that you checked; it sends no signal
and kills nothing. See [Reopen report](reopen-report.md).

## Background work blocks FlowRuns on its owner

A Graph will not start on a Teammate that still has a running background
command, a background agent, an unfinished reply, a queued message or an
undelivered result. A command whose outcome became unknown after a crash does
not count. This keeps two
jobs from interleaving in one conversation. The refusal names the Teammate
and the item, and tells you how to release it; see
[Graphs](graphs.md#when-run-is-refused-because-a-teammate-is-busy).

## Controls compared

| Control | Where | What ends | What keeps running |
|---|---|---|---|
| **Interrupt** | Beside the message box | The reply running in this conversation, and whatever it is waiting for in the foreground | Background commands and agents, timers, the FlowRun |
| **Stop** on a Background row or page | Sidebar, item page | That one command or agent | Everything else |
| **Cancel** on a timer | Sidebar | That timer | Everything else |
| **Stop FlowRun** | The active FlowRun in the sidebar | That FlowRun | Conversations, background work; history and queued messages are kept |
| **Stop** | Session controls, top left | Every agent's current reply; the running FlowRun is cancelled; queues are put on hold | Background commands and timers |
| **Kill** | Session controls, top left | Everything Stop ends, plus all background commands; all timers are removed | Nothing |
| **Pause Session** | Session controls, top left | Nothing. Agents and the FlowRun pause, and new work waits until **Continue Session** | Background commands |
| **Hold queue** | Queue panel above a message box | Nothing. Queued messages in this conversation wait until **Release queue** | Everything |

On a FlowRun page, **Pause** applies to every branch of that FlowRun.
**Continue** resumes the same FlowRun. Use **Pause Session** to pause work
across conversations and Graphs.

Stop and Kill first show a dialog with the exact numbers: how many replies
will end (by Captain, Teammate, Nimbling, Graph step), which FlowRun will be
cancelled, how many background commands and timers are affected, and how many
queues will be held. Nothing happens until you confirm.

After Stop or Kill:

- Each affected conversation gets one summary, titled `Stopped by you` or
  `Killed by you`, which the agent reads with your next message. Agents that
  were stopped are not restarted.
- Held queues are listed under **Needs attention** as `N queues on hold` with
  **Release all**.
- If a Kill could not finish — for example a command would not die — the
  Session controls show the remaining steps with **Retry**.

## Three common mistakes

1. **Interrupt does not stop a background command.** It ends only the reply.
   Stop the command from its row in **Background**.
2. **Stop leaves background commands running.** That is intended, so a server
   you still need survives. Use **Kill** to end them all, or stop them one by
   one.
3. **Continue Session does not release held queues.** Continue only undoes
   Pause. Queues held by Stop, Kill or a reopening are released with **Release
   all** or **Release queue**.
