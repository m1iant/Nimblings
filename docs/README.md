# Documentation

<img src="../src/webUI/assets/nimblingAvatars/brand/nimblings-128.png" width="72" height="72" alt="Nimblings mascot carrying a lantern" />

Every page here describes the product as it is now. Each behaviour is
explained in full in one page; other pages link to it.

## For users

Ask Captain directly for a quick task. For work that needs review, handoffs
or repeated checks, see [How Nimblings works](user/concepts.md). To try it on
your project, [start your first Session](user/getting-started.md).

| I want to… | Guide |
|---|---|
| Queue a follow-up, reorder messages or guide a busy agent | [Sending while an agent is busy](user/conversations.md#sending-while-an-agent-is-busy) |
| Answer a step that is waiting for me | [Questions from an agent](user/conversations.md#questions-from-an-agent) |
| Build a workflow, inspect a result or retry one step | [Graphs and FlowRuns](user/graphs.md) |
| Hold one queue, pause a whole FlowRun or pause the Session | [Controls compared](user/background-work.md#controls-compared) |
| Find or stop a background command | [Background work](user/background-work.md) |
| Pick up work after closing or restarting Nimblings | [Recover a Session](user/reopen-report.md) |
| Change a model, connect tools or switch theme | [Settings](user/settings.md) |
| Find out why work is waiting or a model is unavailable | [Troubleshooting](user/troubleshooting.md) |
| Look up a name in the sidebar | [Workspace and Session terms](user/concepts.md#workspace-and-session-terms) |
| Watch the product work without a model call | [Recordings](user/recordings.md) |


## For developers

The [developer guide](dev/README.md) maps common changes to their design and verification.

Start with the [development setup](dev/contributing.md#development-setup)
and [source map](dev/architecture.md#source-map). The
[contributing guide](dev/contributing.md) describes how to prepare changes.

| Page | What it answers |
|---|---|
| [Architecture](dev/architecture.md) | Design principles, the source map, how a message and a FlowRun travel through the code |
| [Async runtime](dev/async-runtime.md) | Who owns background work, how notices are produced and delivered, controls, reopening |
| [Tools](dev/tools.md) | Every tool, which actor may list and call it, and why a call is refused |
| [Commands](dev/commands.md) | Every `package.json` script and tool entry, and what it needs |
| [Testing](dev/testing.md) | Test layers, what each proves, what to run when |
| [Contributing](dev/contributing.md) | Branches, commits, review, what must change together, temporary output |
| [Decisions](dev/decisions.md) | Durable product and engineering decisions with their reasons |
| [Backlog](dev/backlog.md) | Known open problems and what is deliberately not planned |
| [Lessons learned](dev/lessons-learned.md) | What went wrong in past work and the practice that came out of it |

### Design contracts

| Page | What it answers |
|---|---|
| [Terminology](terminology.md) | The one meaning of Session, Graph, FlowRun, actor, conversation and the other objects |
| [Runtime design](runtime-design.md) | Graph authoring and compilation, edges and node execution, context, queues, controls, errors and recovery |
| [Prompt context matrix](prompt-context-matrix.md) | Which context segments each kind of actor receives, in what order, and its tool scope |
| [Introspection](introspection.md) | The read tools over Session history: listing, reading, searching, budgets, repeated-read warnings |
| [WebUI](webui-layout-and-interaction.md) | Pages, navigation, input, activity states, the live connection and reads |
| [Graph visualizer](graph-canvas.md) | The canvas data, layout, node and run colours, loops, focus and navigation |
| [Tool display](ui-components/tool-display.md) | How a tool call is shown: compact row, expanded view, details, per-tool rules |
| [Database design](database-design.md) | The current schema, table ownership and invariants |
| [Settings and image APIs](settings-and-image-apis.md) | How configuration is saved and applied, model selection, image and MCP boundaries |

The database diagram ([draw.io source](nimblings-database-design-current.drawio),
[static preview](nimblings-database-design-current-preview.html)) is generated
from the schema with `bun run db:erd:generate`.

### Recording and replay

| Page | What it answers |
|---|---|
| [Architecture](replay/architecture.md) | How a recorded scenario is executed with real tools and verified causally |
| [Watch a recorded scenario](replay/watching.md) | Browser playback, speed controls and cleanup |
| [Scenario recording layout](replay/scenario-recording-layout.md) | The two input files, channels, Graph bindings, authoring a response, provenance |
| [Page action gate](replay/page-action-gate.md) | How page actions and offline actions share one binding to recorded commands |
| [Author checkpoint](replay/author-checkpoint.md) | Saving an authoring run at a quiet point and continuing from it |
| [Request diff](replay/request-diff.md) | Comparing what is sent to the model before and after a change |
| [Request diff normalization](replay/request-diff-normalization.md) | Exactly which run facts are replaced before comparing, and what is kept |
| [Resource supervision](replay/sandbox-policy.md) | File, process and port supervision during recording and replay, and its limits |
| [Open data sources](replay/open-data-sources.md) | Where the public data used by scenarios comes from |

### In the source tree

| Page | What it answers |
|---|---|
| [Prompts](../src/prompts/README.md) | Where each fixed model text lives and what to check after changing one |
| [Response provenance](../src/test/scenario-provenance/README.md) | The manifest that records the origin of every recorded response |
| [Prompt evaluation](../src/test/tooling/promptEvaluation/README.md) | Comparing prompt versions with a real model |
| [Turn request capture](../src/test/tooling/turnRuntime/README.md) | Capturing turn requests for a before/after comparison |
| [Teammate avatars](../src/webUI/assets/teammateAvatars/README.md) | The avatar set and how one is assigned |
