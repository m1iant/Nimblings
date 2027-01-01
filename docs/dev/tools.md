# Agent tools

This page lists the tools a model can call, which actor may use each one, and
where the rules are enforced. Tool descriptions sent to the model are in
`src/prompts/toolPrompts.ts`; how tool calls are shown on the page is in
[tool display](../ui-components/tool-display.md).

## Three layers: registered, listed, callable

A tool passes three separate gates.

1. **Registered.** `src/tools/runtimeCapabilities.ts` assembles the handlers
   that are enabled in this host and rejects duplicate registrations;
   `src/tools/registry.ts` holds them.
2. **Listed.** `src/abilityPolicy/policy.ts` decides which registered tools
   appear in an actor's model request: the Session policy, narrowed by the
   Teammate's own abilities. A Teammate gets the same list in a Graph node,
   in a delegated task and in direct chat, so its request prefix stays
   cacheable.
3. **Callable.** At call time the role, the place of execution and the
   delegating task are checked again. A listed tool can still be refused, for
   example `ai_node.complete` outside a node visit.

Listed does not mean callable. Limits that depend on where the actor is
working are enforced at call time with an explanatory result, not by sending
different tool definitions.

## Tools by actor

The table assumes the capability is configured and allowed by policy. Names
omit the internal `tool:` prefix. "Listed, refused" means the tool is in the
list but a call from that place returns a refusal. A Teammate column means a
named Teammate; an AINode without a Teammate behaves as the AINode column.

| Tool | Captain | Teammate outside a Graph node | AINode visit | Nimbling |
|---|---|---|---|---|
| `file.read`, `file.write`, `file.update`, `image.read` | Yes | Yes | Yes | Yes |
| `search.glob`, `search.grep` | Yes | Yes | Yes | Yes |
| `shell.exec` | Foreground and background | Foreground and background; limited while bound to a FlowRun | Foreground only | Foreground only |
| `shell.stop`, `agent.stop` | Yes | Yes | Listed, refused | Listed, refused |
| `agent.spawn` | Foreground and background | Foreground and background when no FlowRun is running | Foreground only. Bound nodes can start Nimblings. Unbound nodes can also delegate to bound Teammates | No |
| `captain.reminder_set`, `captain.reminder_cancel` | Yes | Yes; setting is refused while bound to a non-terminal FlowRun | No | No |
| `restart.resolve` | With an attached reopen report | With an attached report, for items it owns | Named Teammate only, same restrictions | No |
| `introspection.overview`, `.graph`, `.flow`, `.query` | Yes; full `graph` schema | Yes; reduced schema | Yes | Yes |
| `user.input_request` | Yes | Yes | Yes | Yes |
| `graph.create`, `graph.update`, `graph.restore`, `graph.run` | Yes | No | No | No |
| `graph.list`, `graph.inspect` | Yes | No | No | No |
| `graph.template.list`, `.get`, `.save` | Yes | No | No | No |
| `teammate.list`, `.create`, `.update`, `.delete`, `.refresh` | Yes | No | No | No |
| `ai_node.complete`, `ai_node.fail` | No | Listed, refused | Yes | No |
| `flow.variables.list`, `flow.variables.get` | No | Listed, refused | Yes | No |
| `skill.load`, `skill.resource.read` | When configured and allowed, for all four | | | |
| `web.search`, `web.fetch`, `image.generate` | When configured and allowed, for all four | | | |
| `mcp:<server>.<tool>` | When connected and allowed, for all four | | | |

Notes:

- An unbound AINode can delegate in the foreground to a Teammate bound
  to the same Graph, for example to resolve a dispute between parallel checks.
  Once a named Teammate appears in the node's Turn chain, neither it nor its
  descendants can delegate to another Teammate, even through an existing
  Agent ID. The Teammate can do the work itself or omit `target` to start
  a foreground Nimbling when allowed.
- `teammate.list` returns IDs, names and saved UI icons, plus description and tags when present. The model receives a single-line description of up to 200 characters.
- Captain and a Teammate outside a Graph have the same asynchronous abilities:
  background commands, background agents, reminders, `handback_seconds` on a
  foreground command, `agent.stop` and `shell.stop`. Graph nodes always work
  in the foreground. A Nimbling has no background work and cannot spawn.
- A delegated task can narrow abilities further. A caller cannot grant an
  ability it does not have.
- There is no sleep tool. A command may sleep as part of real work; an agent
  that needs to come back later sets a reminder.
- TypeScriptNode is a Graph node, not a model-callable tool.

## Where each family is defined and checked

| Family | Specification | Call-time checks |
|---|---|---|
| Files, search, images | `src/tools/builtins/filesystemTools.ts`, `src/tools/builtins/imageRead.ts` | Path and file abilities; symlink targets must also be allowed |
| Shell | `src/tools/builtins/shellTools.ts`, `src/tools/builtins/shellStopTool.ts` | `src/server/operations/shellNotifyCaller.ts`: background admission, FlowRun binding, process ownership |
| Spawn and stop | `src/tools/builtins/agentSpawn.ts`, `src/tools/builtins/agentStopTool.ts` | Parent role, depth and fan-out; foreground or background authority; recorded spawn lineage |
| Reminders | `src/tools/builtins/reminderSetTool.ts`, `src/tools/builtins/reminderCancelTool.ts` | `src/server/runtime/reminderCapabilities.ts`; a caller cancels only reminders of its own conversation |
| Restart resolution | `src/tools/builtins/restartResolveTool.ts` | Storage checks the attached report, its epoch and the caller's authority over each item |
| Node framework | `src/tools/builtins/frameworkTools.ts`, `src/tools/builtins/flowVariables.ts` | The actual node visit and FlowRun binding; a questionnaire must be the only call in its response |
| Graph | `src/turnLoop/captainGraphToolSpecs.ts` | `src/server/captain/captainGraphToolRegistration.ts`; compilation and FlowRun admission |
| Teammate | `src/tools/builtins/teammateTools.ts` | `src/server/operations/teammateCapability.ts` checks the real actor record |
| Introspection | `src/tools/builtins/introspectionTools.ts` | Argument validation; see [introspection](../introspection.md) |
| Skills, web, image generation, MCP | `src/tools/builtins/skills/`, `src/tools/web/`, `src/tools/image/`, `src/tools/builtins/mcpTools.ts` | Configuration, runtime availability, effective abilities |

Role boundaries are fixed in `src/tools/toolVisibility.ts`: only Captain uses
`graph.*` and `teammate.*`, and a Nimbling cannot spawn.

## Writing a refusal

A refusal is read by a model that must decide what to do next. Each one states
what was refused, why, and what to do instead. One generic sentence for every
case is not acceptable.

| Situation | Code | The message tells the model |
|---|---|---|
| The role may never use this tool | `graph_tools_captain_only`, `teammate_tool_forbidden`, `agent_spawn_nimbling_parent_denied` | Who can do it, and to do the work itself or describe the needed change in its reply |
| A node Turn chain with a named Teammate targets another Teammate | `teammate_spawn_forbidden_in_graph` | No child starts in the batch. Do the work directly or omit `target` for a foreground Nimbling. An unbound AINode can still delegate directly to a same-Graph Teammate |
| The tool is not in this request | `tool_not_visible` | The nearest tool names from this request only |
| Listed, but the place of execution forbids it | `tool_not_allowed_outside_node` | That it applies only inside a node visit |
| Listed, but the delegating task or settings narrowed it | `tool_not_allowed_in_task` | Who handed over the task with fewer abilities; to finish with what is allowed or say what could not be done |

Expected argument and authority errors are stored as tool results, so the
model can correct itself in the same Turn. Internal failures keep their real
failure path and are not relabelled as permission errors.

## Keeping this page true

Changing which actor may list or call a tool requires updating this table and
the [prompt context matrix](../prompt-context-matrix.md) in the same commit.
