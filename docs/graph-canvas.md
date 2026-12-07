# Graph visualizer

The contract of the Graph canvas. The Graph definition, scheduling and storage
belong to their own owners; the canvas only shows the structure, layout and
run projection the AppServer provides. Page interaction around the canvas is
in [WebUI](webui-layout-and-interaction.md#graph-and-inspector). Exact sizes
and colours are in `src/webUI/graph-canvas.css` and `src/graphCanvas/`.

## Identity, versions and runs

- One stable `graph_id` is one Graph and one tab. A Session can have several.
- A preview projects a saved authoring source and survives restarts. A version
  is an immutable snapshot. Neither is an extra product object.
- The default view follows the latest source. An explicitly chosen snapshot
  fixes the structure; an explicitly chosen FlowRun or NodeRun fixes the
  execution. FlowRun state is overlaid only on the same snapshot; results of
  another version are never borrowed.
- The **Run** button creates a new FlowRun. Earlier executions stay independent history.
- A rejected authoring candidate never reaches the canvas.
- The canvas supports selection, dragging nodes, zoom and inspection. It does
  not support drawing edges, deleting nodes or writing coordinates into the
  Graph.
- On the latest version the Inspector can change an AINode's task and
  Teammate (`src/webUI/graphs/graphAINodeEditor.tsx`). The server verifies the
  snapshot the user saw, changes only that node, recompiles the whole Graph
  and stores a new immutable version.

## Rendering and layout

`src/graphCanvas/` turns structure and run facts into view DTOs and
computes the layout. The page draws nodes and edges with XYFlow at positions
and routes given by the server.

- **Engine** (`src/graphCanvas/dotLayout.ts`): Graphviz dot compiled to
  WebAssembly and run inside the host, with a pinned version. No system
  Graphviz is needed.
- Layers run from Start down to End. Edges are fitted curves that go around
  nodes. An edge returning to a loop head does not constrain layering and is
  routed around the side. Every forward execution edge takes part in layering.
- Each loop and each parallel section is a cluster, so its nodes stay
  together; inner loops nest inside outer ones.
- Node sizes are fixed per kind, so the same structure always yields the same
  layout. A node bound to a Teammate is wider by the avatar's space; its
  title width is unchanged.
- A Decision with two or more forward branches gets exit corners according to
  where its targets lie.
- When dot is unavailable, a deterministic layered fallback is used.
- The host caches layouts in memory by engine, direction and Graph structure hash.
  Coordinates and viewport are presentation state and are never written back.
  **Reset layout** restores the server layout. Switching tabs and opening the
  Inspector keep the user's viewport and dragged positions.
- After a node is dragged, its edges become direct curves between the two
  nodes; region frames re-wrap their nodes.
- **Export SVG** (`src/webUI/graphs/graphSvgExport.ts`) writes the viewed version as
  a standalone file that looks the same as the canvas, with avatars embedded.

### Regions

`src/graphCanvas/regions.ts`, `src/webUI/graphs/graphRegions.tsx`. Regions nest
or are disjoint. Frames are drawn beneath nodes and edges.

| Region | Label at the top left |
|---|---|
| Loop | `↻` and the loop head's `loop_label`, or the head's title when no label was written |
| Parallel section | `∥ Parallel · N branches` |
| Branch | The branch name: the `input_name` of the edge into the join, or the exit node's id |

A branch that consists of exactly one loop is drawn as one frame with a
combined label. Frame lines are neutral; colour is reserved for state. Loop
and parallel fills are distinguishable and translucent.

## DTO boundary

| Content | Responsibility |
|---|---|
| Nodes and edges | Stable business ids, names, kinds, shape and style roles, relation references |
| Layout | Engine, version, direction, cache key, node positions, edge routes, regions |
| Runtime overlay | The exact FlowRun and NodeRun, real state, current attempt, waiting, error and output marks |
| Focus index | Known relations between nodes, variables, guards, operations, actors, conversations and executions |
| Navigation references | The exact objects and pages that may be opened; identity is never guessed from a name |

The DTO is a read model for the page. It does not carry database rows,
transcripts, prompts, tool arguments or results, console output, diffs or
provider payloads; long definitions and bodies are read on demand in the
Inspector. The TypeScript contract is
`src/server/graphs/graphVisualizerDtos.ts`.

## Nodes and guards

| Kind | Shape |
|---|---|
| Start, End | Rounded terminators. With several Ends each shows its label, and the FlowRun header reads `Ended: <label>` |
| AINode, TypeScriptNode, ShellNode, ToolNode | A card with a kind icon, the Teammate's avatar when bound, the kind name and the node name |
| Decision | A flat diamond |
| Input, Output | Their own shapes |

- The canvas, nodes, regions and edges are the same in both appearances.
- Three channels stay separate and none may hide another: the icon colour is
  the kind; border, fill and state mark are the run state; opacity is the
  focus relation.
- A node bound to a Teammate shows the avatar, not a name pill; the identity
  is readable in the Inspector. A historical AINode shows the binding of its
  own FlowRun.
- Guard markers sit at the ends of the kind strip (input and output).

## Edges

- **Execution edge**: one solid neutral style for execution and result
  hand-over; the arrowhead takes the target's kind colour. The DTO `kind` is
  `execution`; the input name is `input_name`, by default the source node id.
- **Back edge** (returns to a loop head): dashed and blue, with its arrow and
  label. Only back edges are dashed.
- A node shows the "waits for all" join mark only for a parallel join the
  compiler derived. A conditional join or a loop entry with several incoming
  edges does not.
- Conditions, loop and repair labels, selection and progress may change width,
  glow or opacity. There are no extra edge colours for success, failure or
  repair. Edges store no content.
- A parallel branch that has delivered to the join, or ended in failure, shows
  a small stopped marker before the join's arrowhead until the join starts.
- Small triangles move slowly along each edge to show its direction. They
  indicate direction, not that the edge is executing.

## FlowRun state and loops

The run projection comes only from stored facts. It never parses assistant
text or guesses from browser timers. A paused FlowRun does not rewrite terminal
NodeRuns; Stop is terminal and is not drawn as Pause. Waiting for the user and
paused are shown differently; using a tool, waiting for an agent and waiting
for a Graph are shown as working.

Canvas progress has four display states
(`src/graphCanvas/executionState.ts`):

| State | Meaning |
|---|---|
| `not_run` | No execution in this FlowRun yet |
| `ran` | Executed, but it may execute again: earlier successful attempts, and successes inside a loop that has not been left |
| `completed` | The latest execution succeeded and the node will not execute again in this FlowRun |
| `failed` | Failed, cancelled or interrupted; the exact state is stated in text |

A real running state takes precedence over these. A loop round is closed only
when the FlowRun succeeded or a successful Decision chose an edge that leaves the
loop.

### Visit numbers, Follow and Playback

- **Visit number.** A node the FlowRun reached more than once shows `#N`, the N-th
  visit. Guard repairs and retries do not increase it.
- **Follow** appears on a canvas with a FlowRun and is remembered in the browser.
  When the running nodes change, it centres them, keeping a readable zoom.
- **Playback** re-enacts the FlowRun on the canvas from the data the FlowRun page
  already has. It sends no command and changes nothing. Each attempt is one
  "edge" step, drawn along the route with how long the source ran, followed by
  one "node" step. Parallel branches light up together. Speeds from 0.5× to
  5×. Selecting a node during playback shows that attempt as it was at that
  step. A finished FlowRun stops at the end; a running one leaves playback when it
  reaches the present. Keyboard: space, arrows, R, Escape. Code:
  `src/webUI/graphs/graphPlayback.ts`, `src/webUI/graphs/graphPlaybackPlayer.tsx`.

## Selection, relation and opening

| Action | Result |
|---|---|
| Click a node | Selects it, highlights related objects and dims the rest; no automatic zoom |
| Double-click or Enter | Opens the exact node detail or execution conversation |
| Click a guard or an edge | Selects it and shows the check or relation |
| Click a variable in the sidebar | Highlights the nodes that really read or write it |
| Double-click a variable | Opens the variable's tab |
| Click empty canvas | Clears selection and Inspector; keeps tab, viewport and positions |

- Relations come from the focus index, never from scanning code or
  transcripts.
- Selecting a variable reads its full current value for the selected snapshot
  and FlowRun; when this FlowRun has no value the Inspector says so and does not
  borrow one from another version or FlowRun.
- Truncated previews of results and outputs offer a read of the full value for
  the exact FlowRun. Only complete valid JSON is shown as a tree.
- An AINode execution opens by its exact Graph, FlowRun and NodeRun. The
  same execution reuses its tab; another FlowRun or visit does not overwrite it.
- A failed FlowRun offers only Restart in the Inspector, and explains the failure
  with the reason the server gives.

## FlowRun page boundary

The FlowRun page shows node visits, execution sequences, outputs and current
values, and **no execution event log**. Immutable events still serve causality
and recovery by `event_seq`. Tool, model and command details are read in the
node's conversation or operation.
