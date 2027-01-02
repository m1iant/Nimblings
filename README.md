<img src="src/webUI/assets/nimblingAvatars/brand/nimblings-128.png" width="80" height="80" alt="Nimblings logo, a red-capped Nimbling holding a lantern">

# Nimblings

Nimblings is a browser-based workbench for getting AI agents to work together
on a local project. Open your project folder and tell **Captain**, the coordinating
agent, what you want done. Captain can handle a small task directly. For work
that needs several roles, it builds an executable workflow called a **Graph**,
with a clear assignment for each agent.

## Design philosophy

![Captain directs a lantern assembly while the red-capped Nimbling lights the bench and the team fits and tests the parts.](docs/images/nimblings-teamwork.webp)

**Captain** leads the team and coordinates the overall workflow.
**Teammates** are agents with specific expertise.
**Nimblings** are on-demand helpers you can call in for a small, one-off task.
As shown in the illustration, they work together under Captain's direction
to carry a complex workflow from start to finish.

## Find your way around

[![The sidebar highlights the Session picker, Captain, named Teammates, Nimbling 1, the converter Graph and FlowRun, and Settings. Captain's conversation is open in the center.](docs/images/workspace-tour.png)](docs/images/workspace-tour.png)

The sidebar opens a saved **Session** and lists its agents, Graphs and FlowRuns.
Select **Files** in the sidebar header to browse and edit project files in a
new tab. Use **Pause Session** in the sidebar to hold new work across the
Session. **Background** appears while commands, delegated tasks or timers are
active. Open **Settings** at the bottom to configure model access and
manage attachment storage. [Background work and controls](docs/user/background-work.md)

- **Captain agent** is where you give a project-level request, review a proposed
  workflow or ask for changes.
- **Teammates** are named agents with reusable instructions. Click a name such
  as **Converter reviewer** to open its conversation. The people icon at the
  top opens the Teammates manager.
- **Nimblings** handle one-off tasks. Click the robot icon at the top
  (**New Nimbling**) to start one. **Nimbling 1** appears beside the Teammates.

In the center, tabs switch between conversations, Graph canvases and FlowRun
details. The message box is at the bottom of a conversation.

### Find queued messages

Send another message while an agent is replying. **Queued inputs** appears
directly above the message box in that conversation. The numbers show the
delivery order.

[![Three messages are queued directly above Captain's message box.](docs/images/queued-inputs.png)](docs/images/queued-inputs.png)

[Manage queued messages](docs/user/conversations.md#sending-while-an-agent-is-busy)

## Browse and edit workspace files

Select **Files** in the sidebar header to open the built-in Workspace file
server and explorer in a new tab. Browse the project tree, preview syntax-highlighted
code, Markdown, images and PDFs, edit text files in place, search filenames or
contents, and drag files from your computer into any folder with resumable
chunked uploads.

[![Workspace Files highlights Upload and new-item actions, Files/Search/Select controls, the project tree and viewer actions including Edit, Copy path and Download.](docs/images/workspace-files.png)](docs/images/workspace-files.png)

[Workspace Files explorer](docs/user/files-and-attachments.md#workspace-files-explorer)

## Share files and images in chat

Paste screenshots, drag files onto the message box or use the paperclip button
to attach images, logs, PDFs, archives or binaries to a conversation. Images
display inline for vision-capable models; other files appear as downloadable
cards that agents can read directly, export into your project or stage into
temporary turn scratch space for shell commands and grep. To add a file to the project itself, upload it through **Files**.

Session attachments stay available until you delete them or their Session.
Review disk usage under **Settings → Attachments**. Deleting a Session, file,
or attachment is permanent. Run `nimblings manage` to review stored data
across workspaces on this machine.

[Share files and manage attachments](docs/user/files-and-attachments.md#share-images-and-files-in-chat)

## Run the converter Graph

In the recorded JSON and YAML converter example, Captain builds a workflow
that assigns the two conversion directions to separate Teammates. Open the
Graph under **Graphs** in the sidebar. Select a node to read its task, then
follow the arrows to see how the two branches rejoin at review. When the
Graph is ready, press **Run** above the canvas to start a **FlowRun**.

[![The converter preview highlights Run, the two parallel Teammates, the Test both node and the Pass or repair decision.](docs/images/converter-preview.png)](docs/images/converter-preview.png)

[Read the full-size Graph](docs/images/converter-graph.png)

Open the numbered **FlowRun** under the Graph for its **Timeline** and outputs.
Choose **Open in Graph** to see the execution on the canvas. In the bottom-left
toolbar, turn on **Follow** to center the running nodes and select
**Playback** to watch the recorded path. Here, a lost blank line sends only
`json2yml` back for repair before the reviewer tests both converters again.

![FlowRun Playback follows the two converter authors, holds on the targeted json2yml repair, then follows the retests to completion.](docs/images/converter-repair.gif)

[Follow the converter example](docs/user/converter-example.md) ·
[Graph controls and variables](docs/user/graphs.md) ·
[Run the recorded scenario in your browser](docs/replay/watching.md)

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

### Model proxies

Open **Settings → Models & providers → Network Proxies** to add an HTTP,
HTTPS, SOCKS5, or SOCKS5H proxy. Set **Global Default Proxy** for providers
that inherit it, or choose a different proxy for one provider. For example,
select **Direct** for a local model to bypass proxies.

The system default uses the proxy environment inherited at launch.
`nimblings --no-proxy` clears those environment variables for one run.
Proxies saved explicitly in Nimblings still apply.

## Why a Graph?

An agent might see its tests pass and call the job done, even if you agreed
earlier that someone else would review the change. With the review in the
Graph, the runtime sends the fix to the reviewer. Approval leads to
completion. A request for changes sends the fix back to the author, up to
the retry limit you agreed on. The author chooses how to fix the bug. The
reviewer decides whether the fix holds up.

## How Nimblings compares

| Tool | Where the work of coordination falls | What Nimblings changes |
|---|---|---|
| Codex Subagents | A lead agent delegates and collects results. A review agreed on in chat still depends on the lead making that handoff. [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) | Required reviews, return paths and retry limits can be encoded in the Graph and enforced on each FlowRun. |
| Claude Code Dynamic Workflows | A script can enforce precise control flow. Checking its branches, loops and exit conditions means understanding the script. [Dynamic Workflows](https://code.claude.com/docs/en/workflows) | Inspect the executable flow on a canvas, then see the path taken and the time spent on each step. |
| LangGraph | Building a workflow in code requires programming and familiarity with the framework. [Workflows and agents](https://docs.langchain.com/oss/python/langgraph/workflows-agents) | Describe the task in your own words. Captain builds the Graph for you to review. |
| Coze Studio | The builder assembles agents, apps and workflows for publication. A person with a one-off project takes on that builder role. [Coze Studio](https://github.com/coze-dev/coze-studio) | Start with the project and its deliverable. Captain organizes agents to do the work in that folder. |
