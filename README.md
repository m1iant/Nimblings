# Nimblings

<img src="src/webUI/assets/nimblingAvatars/brand/nimblings-128.png" width="96" height="96" alt="Nimblings mascot carrying a lantern" />

Nimblings is a browser-based workbench for AI-assisted project work. Open
a project folder and tell **Captain** what you want done. Captain can work
directly, delegate to **Teammates** or **Nimblings**, or build an executable
**Graph** for you to review and run.

## Why a Graph?

An agent might find a good fix, see the tests pass and call the job done.
Ten turns earlier, though, you agreed that someone else would review the
change. When the whole procedure lives in a conversation, every handoff
depends on the model remembering that agreement.

Put the review in the Graph and the runtime sends the fix to the reviewer.
Approval leads to completion. A request for changes sends the work back to
the author, up to the retry limit you agreed on. The author chooses how to
fix the bug. The reviewer decides whether the fix holds up.

## See the work in your browser

- **Before a FlowRun**, inspect each agent’s assignment, see which steps can run
  in parallel and follow the path a failed check will take. Ask Captain to revise
  the Graph before starting.
- **During a FlowRun**, see who is working and which step needs your answer. Open
  that step to talk to the agent responsible.
- **After a FlowRun**, use the Timeline to see the path taken, how long each
  attempt took and what it produced. If a step needs another try, you can
  start a new FlowRun with **Continue from here**. [Graphs and FlowRuns](docs/user/graphs.md)

## Other approaches to agent workflows

| Tool | How it organizes work |
|---|---|
| Codex subagents | A lead agent delegates tasks to specialized agents and combines their results. [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) |
| Claude Code dynamic workflows | A workflow script coordinates agents and defines branches, review and retries. [Dynamic workflows](https://code.claude.com/docs/en/workflows) |
| LangGraph | Developers define agent workflows as graphs in code. [Workflows and agents](https://docs.langchain.com/oss/python/langgraph/workflows-agents) |
| Coze Studio | A visual platform for building agents, apps and workflows. [Coze Studio](https://github.com/coze-dev/coze-studio) |

In Nimblings, describe the work in your own words and review the executable
Graph Captain builds for your Workspace. Each FlowRun shows the steps taken and
their results.

## Quick start

Use macOS or Linux, including WSL. Install native [Bun](https://bun.sh/) 1.3.5
or later and [ripgrep](https://github.com/BurntSushi/ripgrep#installation)
for file search. On Linux, install `trash-cli` to move discarded Sessions
and uploads to the trash.

Clone this repository and run these commands from the checkout:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run app -- --workspace /path/to/your/project
```

Replace `/path/to/your/project` with the folder you want Captain to work in.
Use a scratch folder for your first run. Nimblings prints a local browser
address and tries to open it. If you are using WSL and the browser does not
open, paste the printed address into your browser.

1. Set up model access. For the default OpenAI model, sign in with
   `codex login` on the machine running Nimblings. With an OpenAI or
   Anthropic API key, open **Settings**, find the model settings, choose
   your provider and model, then **Save** and **Apply**.
2. Ask Captain to “Inspect the files in this Workspace and summarize the
   project.” The first accepted message creates a **Session**. Open a tool
   row to see what Captain read.
3. For a multi-step task, ask Captain to draft a Graph. Review the workflow
   and select **Run** to execute it.

Find exact login and startup options in [Getting started](docs/user/getting-started.md)
and [Settings](docs/user/settings.md#connect-a-model). Use
[Troubleshooting](docs/user/troubleshooting.md) if setup stalls.

## Workspace and model access

Nimblings binds to your machine's loopback interface. Tool calls can read
and modify files or run commands with your account's permissions, subject to
the configured tool policies. Choose a Workspace you trust. The configured
model provider receives the context used for each request, which can include
conversation history, selected files and tool output.

Session data stays under `.nimblings/` in your Workspace. Project settings
can hold credentials. See [Workspace files](docs/user/getting-started.md#the-workspace-and-the-nimblings-folder)
for what to keep out of version control.

## User guides

| I want to… | Guide |
|---|---|
| Install, start and send my first message | [Getting started](docs/user/getting-started.md) |
| Understand the main concepts | [Concepts](docs/user/concepts.md) |
| Work with Captain and Teammates | [Conversations](docs/user/conversations.md) |
| Build, inspect or run a workflow | [Graphs](docs/user/graphs.md) |
| Manage commands, reminders and work that keeps running | [Background work](docs/user/background-work.md) |
| Understand what happened after reopening | [Reopen report](docs/user/reopen-report.md) |
| Configure models, keys, skills, MCP servers and appearance | [Settings](docs/user/settings.md) |
| Watch a recorded Session without calling a model | [Recordings](docs/user/recordings.md) |
| Resolve a startup or runtime problem | [Troubleshooting](docs/user/troubleshooting.md) |

## Development and support

Start with the [contribution guide](CONTRIBUTING.md) and the
[developer guide](docs/dev/README.md). The
[documentation index](docs/README.md) links to user tasks and design contracts.

Report bugs and suggest improvements in the repository's Issues. Include the
platform, Bun version and steps to reproduce.

## License

Nimblings is available under the [MIT License](LICENSE). See
[third-party notices](THIRD_PARTY_NOTICES.md) for the licenses and attribution
of material included from other projects.
