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
| Workspace | The project folder Nimblings works in. Project settings live under `.nimblings/`. Sessions live in the user directory under `workspaces/<workspace-id>/sessions/`. |
| Session | One saved history of conversations, Graphs, FlowRuns and background work. Open an existing Session to pick up where you left off. |
| Captain agent | The agent you ask to do a task, coordinate helpers or build a Graph. |
| Teammate | A named helper with instructions you can reuse across the Workspace. Within a Session its direct messages, delegated tasks and Graph work share one conversation. |
| Nimbling | A helper for a single task. Open its conversation to see its work. |
| Graph | A workflow you can review, revise and run. An AINode is a step performed by an agent. |
| FlowRun | One execution of a Graph version. Each FlowRun keeps its own step attempts and results. |

To send work to a particular agent, see [Conversations](conversations.md).
To follow a step and inspect its result, see [Graphs and FlowRuns](graphs.md).
