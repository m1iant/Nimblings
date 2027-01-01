# Developing Nimblings

Start with the [contributing guide](contributing.md). From the repository root,
install the locked dependencies with `bun install --frozen-lockfile --ignore-scripts`.
The [architecture map](architecture.md) traces an input from the browser to the
model and follows a Graph from source to a FlowRun.

## Core design

Captain turns a user's request into direct work, delegated tasks or a Graph.
A Graph encodes which agent owns a step and which outcomes lead to the next
one. The scheduler follows the compiled plan. Inside an AINode, the agent
chooses how to carry out its assignment. Each FlowRun executes a saved version
and keeps its own attempts and results. A Teammate keeps one conversation per Session,
including work it does inside a Graph. Background work reports back to its
owner. After an interruption, those records let the user inspect what
happened and choose where to continue. [Design decisions](decisions.md)

## Database design

Each Session owns a SQLite database. To trace a waiting step, start with its
FlowRun and NodeRun, then follow the conversation and any open input request.
The WebUI reads this state through the AppServer. The
[database design](../database-design.md) maps facts to their owning tables
and explains command deduplication, event order and recovery after a host
restart. Browse the [schema diagram](../nimblings-database-design-current-preview.html)
or its [editable source](../nimblings-database-design-current.drawio).

## Find the contract for a change

| If you are changing… | Read |
|---|---|
| Graph compilation, scheduling, variables, queues or FlowRun controls | [Runtime design](../runtime-design.md) |
| Background work, notices, Interrupt, Stop or reopening | [Async runtime](async-runtime.md) |
| What an agent sees or can call | [Prompt context](../prompt-context-matrix.md), [prompt sources](../../src/prompts/README.md), [delegation prompt evaluation](delegation-prompt-evaluation.md), [tools](tools.md), [introspection](../introspection.md) |
| Object names and ownership across subsystems | [Terminology](../terminology.md) |
| A page, the canvas or a tool result row | [WebUI](../webui-layout-and-interaction.md), [Graph visualizer](../graph-canvas.md), [tool display](../ui-components/tool-display.md), [avatars](../../src/webUI/assets/teammateAvatars/README.md) |
| Configuration, providers, images or MCP | [Settings and image APIs](../settings-and-image-apis.md) |
| Multimodal input, UI rendering and model capability boundaries | [Multimodal input design](../multimodal-input-design.md) |
| Session attachments, large-file TTL cleanup, robustness and attachment tools | [Attachments design](../attachments.md) |
| Workspace Explorer browsing, preview, editing and chunked uploads | [Workspace Explorer design](../workspace-explorer.md) |

To trace an answer that still appears to be waiting, follow
[user input to node execution](../runtime-design.md#asking-the-user), then
[committed state to page refresh](../webui-layout-and-interaction.md#state-changes-and-page-refresh).
For a missing background result, look up the event and its recipient in the
[notice delivery table](async-runtime.md#notice-source-and-recipient-state).

## Verify and contribute

Run a focused test that exercises the changed path. [Testing](testing.md)
covers test selection and merge checks. [Commands](commands.md) lists the
scripts and their resource requirements. [Contributing](contributing.md)
covers worktrees, review and which documents to update together.

To reproduce a workflow, [watch a recorded scenario](../replay/watching.md).
For recording or diagnosis, start with [replay architecture](../replay/architecture.md).
