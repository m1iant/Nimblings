# Nimblings

Nimblings is a browser-based workbench for getting AI agents to work together
on a local project. Open your project folder and tell **Captain**, the coordinating
agent, what you want done. Captain can handle a small task directly. For work
that needs several roles, it builds an executable workflow called a **Graph**,
with a clear assignment for each agent.

## Why a Graph?

**Give the workflow to the Graph and the judgment to the agents.**

An agent might find a good fix, see the tests pass and call the job done.
Ten turns earlier, though, you agreed that someone else would review the
change. When the whole procedure lives in a conversation, every handoff
depends on the model remembering that agreement.

Put the review in the Graph and the runtime sends the fix to the reviewer.
Approval leads to completion. A request for changes sends the work back to
the author, up to the retry limit you agreed on. The author chooses how to
fix the bug. The reviewer decides whether the fix holds up.

**The Graph you review is the program the agents execute.**

## See the work in your browser

- **Before a FlowRun**, inspect each agent’s assignment, see which steps can run
  in parallel and follow the path a failed check will take. Ask Captain to revise
  the Graph before starting.
- **During a FlowRun**, see who is working and which step needs your answer. Open
  that step to talk to the agent responsible.
- **After a FlowRun**, use the Timeline to see the path taken, how long each
  attempt took and what it produced. If a step needs another try, you can
  start a new FlowRun from that attempt with **Continue from here**.
  [Graphs and FlowRuns](docs/user/graphs.md)

## How Nimblings compares

| Tool | Where the work of coordination falls | What Nimblings changes |
|---|---|---|
| Codex Subagents | A lead agent delegates and collects results. A review agreed on in chat still depends on the lead making that handoff. [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) | Required reviews, return paths and retry limits can be encoded in the Graph and enforced on each FlowRun. |
| Claude Code Dynamic Workflows | A script can enforce precise control flow. Checking its branches, loops and exit conditions means understanding the script. [Dynamic Workflows](https://code.claude.com/docs/en/workflows) | Inspect the executable flow on a canvas, then see the path taken and the time spent on each step. |
| LangGraph | Building a workflow in code requires programming and familiarity with the framework. [Workflows and agents](https://docs.langchain.com/oss/python/langgraph/workflows-agents) | Describe the task in your own words. Captain builds the Graph for you to review. |
| Coze Studio | The builder assembles agents, apps and workflows for publication. A person with a one-off project takes on that builder role. [Coze Studio](https://github.com/coze-dev/coze-studio) | Start with the project and its deliverable. Captain organizes agents to do the work in that folder. |

**LangGraph uses graphs to build agents. Nimblings uses Graphs to organize agents.**

**Coze is a platform for building agents. Nimblings is a workbench where agents get work done together.**

## Get started

From the Nimblings repository, run these commands with a native build of
[Bun](https://bun.sh) 1.3.5 or later. Replace the example path with your project folder.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run app -- --workspace /path/to/your/project
```

Open the address printed in the terminal if the browser does not open. In
**Settings**, [set up model access](docs/user/settings.md#connect-a-model),
choose your model, save and apply. Then give Captain a first task:

> Help me fix this bug. Reproduce it with a test, fix it, then have a different
> agent review the change. Allow up to three repair attempts. If it still
> fails, stop and ask me. Show me the Graph first.

[Quick start](docs/user/getting-started.md) · [User guide](docs/README.md) · [Developer guide](docs/dev/README.md)
