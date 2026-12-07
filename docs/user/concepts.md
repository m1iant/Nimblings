# How Nimblings works

Suppose you agree that every parser fix needs an independent review and a
compatibility check. Ask Captain to put those rules in the Graph. Give the
author and reviewer separate Teammates, and put the compatibility test on
the path to completion. The Graph keeps that agreement across attempts.
The author still decides how to fix the parser, and the reviewer decides
whether the change meets the requirement.

- **Choose how much structure you need.** Ask Captain a question or give it a
  small fix directly. When the order matters, ask it to build a Graph, for
  example “Reproduce the bug, fix the parser, then run the compatibility
  checks.” Review the steps and ask for changes before you run them.
- **Talk to the agent doing the work.** A named Teammate keeps its
  conversation as it moves between tasks in the same Session. If a step
  asks which older format to support, open that step and answer there.
  Independent branches can keep working.
- **Decide where to pick up.** Each FlowRun records the steps that actually ran.
  If a check fails, open the attempt to inspect its output. Once the FlowRun
  ends, you can start another from the selected step and keep earlier
  successful results. Workspace files keep their current contents.
  [Review or retry a step](graphs.md#when-the-flowrun-waits-or-fails)

## Workspace and Session terms

| Name on the page | What it means for your work |
|---|---|
| Workspace | The project folder Nimblings works in. Its Sessions and project settings live under `.nimblings/`. |
| Session | One saved history of conversations, Graphs, FlowRuns and background work. Open an existing Session to pick up where you left off. |
| Captain agent | The agent you ask to do a task, coordinate helpers or build a Graph. |
| Teammate | A named helper with instructions you can reuse across the Workspace. Within a Session its direct messages, delegated tasks and Graph work share one conversation. |
| Nimbling | A helper scoped to one Session. Open its conversation to see its work or use **New Nimbling** to start one directly. |
| Graph | A workflow you can review, revise and run. An AINode is a step performed by an agent. |
| FlowRun | One execution of a saved Graph version with its own NodeRuns and results. |

## 1. You outrank the system

The system suggests; you decide. Whether a task needs a Graph, how many
Teammates take part, whether a failed FlowRun is repeated — these are your
decisions. Captain does not rerun a failed Graph on its own, and a Graph that
Captain has just built waits for you to press **Run** unless you asked Captain to
run it.

You can speak to any agent at any time.

*On the page:* type into a Teammate's conversation while it is working inside
a Graph step. The box above the message field shows `In <step name> ·
Working`, and your message reaches the Teammate before its next action. See
[Conversations](conversations.md#sending-while-an-agent-is-busy).

## 2. AI builds the workflow; you approve it

You describe the outcome. Captain writes the Graph and revises it when you ask.
A Graph is checked before it can run: its structure must be well formed, data
passed between steps must actually be used, and parallel sections and loops
must follow fixed rules. A Graph that fails the check is returned to Captain with
the reasons, and Captain repairs it.

*On the page:* after Captain builds a Graph, it appears under **Graphs** in the
sidebar as a preview. Open it to see the steps, select a step to read its
task, and press **Run** when you agree. See [Graphs](graphs.md).

## 3. No shared global state; everything is traceable

Steps do not write to a common blackboard. A step receives exactly what the
arrows into it deliver, plus the Graph's declared variables. An agent that
needs to know what happened earlier reads the recorded history with its
inspection tools instead of trusting a summary someone else could have
changed.

*On the page:* select a step in a finished FlowRun and open its **Result**. The
FlowRun page shows which step produced each result, when, and on which attempt;
**Open conversation** shows every message and tool call behind it.

## 4. Teammates have a name, a memory and a face

A Teammate has exactly one conversation in a Session. Work arrives there from
three places: a task Captain handed over, a step of a Graph that runs as this
Teammate, and messages you type yourself. All three stay in the same history,
so the Teammate remembers what it did in an earlier step or an earlier FlowRun.

*On the page:* open a Teammate from the sidebar. A stretch of work done for a
Graph step has a tinted background and a label with the step name and `FlowRun N ·
Attempt A`. A task handed over by another agent starts with `Task from
<sender>` and ends with `Result returned to <sender>`. Your own messages have
no label.

## 5. Background work has an owner

A command or an agent can be started in the background so the agent that
started it can continue. Each piece of background work records who started
it, who is waiting for it and who receives the result. When it ends, the
result is delivered to its owner as a notice. A Graph will not start on a
Teammate that still has background work or an unfinished reply, so two jobs
never interleave in one conversation.

*On the page:* the **Background** group in the sidebar lists running commands,
agents and timers with `By <owner>` under each name. Pressing **Run** while a
Teammate is busy shows which Teammate is busy, with what, and how to release
it. See [Background work](background-work.md).

## 6. Honest after a crash

If Nimblings is closed normally, work stops cleanly. If the program is killed,
some facts are lost: a command may or may not have finished. After reopening,
Nimblings does not guess and does not rerun anything. It shows a report listing
what was interrupted and what has an unknown outcome. "Unknown" is not
"failed". You decide whether to hand each item back to the agent that owned it
or to let Captain deal with it.

*On the page:* a **Needs attention** area appears under the Session controls
with **Open report**. See [Reopen report](reopen-report.md).

## 7. Controls have a precise scope

Interrupt ends one reply. Stop ends every agent's current reply and cancels
the running Graph, but leaves background commands running. Kill also ends
background commands and removes timers. Pause makes new work wait. Hold keeps
one queue from starting. None of them does more than its description says.

*On the page:* the Stop and Kill dialogs list, with numbers, exactly what will
end before you confirm. The full comparison is in
[Background work](background-work.md#controls-compared).

## 8. The product is checked with recordings

Four recorded scenarios replay real sessions: the model's replies come from
the recording, and every tool, file change and Graph step runs again for
real. You can watch them at reduced speed as a demonstration. See
[Recordings](recordings.md).
