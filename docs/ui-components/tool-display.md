# Tool display

How tool calls are shown: the compact row, the inline expansion and the
detail page. Page rules are in [WebUI](../webui-layout-and-interaction.md);
introspection's two presentations are in [introspection](../introspection.md).
Which tools exist is in [tools](../dev/tools.md).

## The compact row and its entries

The left of a row shows the short tool name and its main target, such as a
file path, command, query or Graph name. The right shows, in a fixed order, **state → Open
detail → duration**. Ordinary success is a quiet check mark; failure is a
cross with red text. `Open detail` is styled as a link.

In both themes, Web Search shows the recorded query, and Web Fetch shows the
requested URL. Skill calls show the skill name and, for resource reads, the
relative path. Graph variable reads show the variable name. Graph template
calls show the requested template ID or the submitted title. Graph changes
show the Graph name when the result supplies it.
In Notebook, a Teammate list shows the returned Teammate count.

State and result come from real execution facts. Success with zero matches is
a neutral *Empty*, not a failure; a missing, unloaded or truncated body is
never shown as Empty. A tool the model chose that has no execution yet may
show its recorded input, marked as a request.

A tool gets an expansion or a detail page only when it has something to show:

| Tool | Inline | Detail |
|---|---|---|
| File read | The lines read, `L<start>-<end>` (`of <total>` for a partial read); expands to the text read, numbered from `start_line` | Only the lines that call read, with path, line and byte range, and the requested parameters. If the file has changed since, only the kept preview is shown and the page says so |
| Image read | `Read image` and the path; expands to the stored snapshot with size and format | The original image |
| File write, update | Path and a unified diff | The full kept diff or body |
| Shell | The command and console output | Command, console output, exit code; lifecycle and controls from real state |
| Search glob, grep | `N matches · M files`, or `N paths`, with `truncated` when cut; grep expands grouped by file with matches highlighted | Bounded list with ranges; exact match spans |
| Introspection overview | A short table | None |
| Other introspection | A structured summary or object list | Laid out by object; the exact text sent to the model can be shown |
| Graph create | — | The Graph source submitted by that call, including a rejected one; never replaced by the latest |
| FlowRun | The real state of that FlowRun | Opens the FlowRun |
| Agent spawn | `Nimbling`, `Agent`, or `Teammate` with `name · task` | Opens the delegate's own conversation; for a Teammate, the same tab as the sidebar |
| Skill | The loaded text or a precise "missing" note | Text first; resources folded |
| Teammate avatar lookup | Brief status in the compact row | None |
| Web, MCP, other tools | Text, sources, images or a readable result extracted from the actual content | The matching renderer; never a dump of internal wrapper JSON |

`graph.update`, `graph.restore`, Teammate management and the node framework
tools do not get a detail page just because they are tools. The policy is in
`src/webUI/operations/toolDisplayPolicy.ts`.

## Background and moved calls

- A `shell.exec` started with `mode: "background"` that has a real process
  shows a `Background` link to that process's page. The link stays after the
  process ends. The row's check mark means the start call succeeded, not that
  the process has finished.
- `Moved to background` and `Handed back to background` appear only when that
  really happened to a foreground call.
- **Move to background** appears under a running foreground `shell.exec` or
  `graph.run` row of Captain when the server allows it. It is the only button on
  the row; stopping is not offered there.

## Execution line and parameters

Directly under the title of a detail page, unfolded: `Started … · Ended … ·
Launched by <initiator>`. While running: `Started … · Running for …`, updated
every second. The initiator is projected by the server from the real relation
of that operation (`src/server/operations/operationLaunchedBy.ts`): Captain with its
Turn, a Graph node with FlowRun and attempt, or the delegating agent.

After the body, **Parameters** lists only the call arguments the body does not
already show. Detail pages do not list technical identifiers, event sequence
numbers or references.

## Runtime notices and special rows

- The result of a background spawn is not a tool row. It is a runtime notice
  in the conversation: a title such as `Background task completed · <task>`,
  a link to the agent, and the received text folded under **Notice text**.
- Command-ended and reminder notices use the same card.
- A `captain.reminder_set` row shows `Set reminder · in <time> · <note>` and the
  reminder's current state: pending with the remaining time, fired and waiting
  for delivery, delivered, or cancelled.
- A `graph.run` row shows the real state of its FlowRun, with **Open FlowRun**.
  Events Captain has not been told about are listed under the row.
- A FlowRun that ended without Captain being told by `graph.run` appears as a notice
  card titled `FlowRun <state>`.

## Console output

Every command output — tool row, detail page, background process, ShellNode
in a FlowRun — uses one console component (`src/webUI/operations/consoleOutput.tsx`): dark
background, monospace, whitespace preserved, scrollable and copyable, never
interpreted as Markdown or JSON. stdout and stderr appear merged in arrival
order; stderr is not marked or coloured separately.

Output appears live. The page reads a snapshot and then appends pushed chunks
by sequence number; duplicates are dropped and a gap triggers a new snapshot
read. After the command ends the detail shows the stored output.

## Layout

- Tools, tables, code, formatted results and detail pages use the full
  available width; ordinary assistant text keeps a reading width.
- Tool rows are separated by fine rules. Expanded content does not wrap each
  field in its own box. An error's reason is shown once.
- Code surfaces are light, with syntax colours, copy, wrap, internal
  horizontal scroll and enlarge. A Python heredoc or `-c` body inside a shell
  command is highlighted as Python when it can be recognized reliably.

## Bounds, omission and fidelity

- Inline expansion shares one budget of **5 records, 12 lines, 2,000
  characters**; fields do not each get their own. Omissions are stated once
  and accurately. When something was left out, an entry to the full read is
  offered; an enlarged truncated preview is never called the full detail.
- Tool text on the page — commands, output, arguments, results, errors, FlowRun
  outputs and variables, questions and answers — is shown verbatim, truncated
  only by the display budget. The preview states how many characters, lines,
  or records were omitted. Paths are not
  shortened and values are not replaced by redaction marks.
- A detail page is not bound by the inline budget but by the server's
  authorization and materialization limits. A historical file read shows the
  kept content; when only a preview was kept, the full text is rebuilt only if
  the current file still has the recorded hash. The current file is never
  presented as what an old call saw.
- Inline diffs show the first real change first; `+ / −` counts cover the
  lines shown and say so.
- Grep highlights use the stored match spans; an invalid span falls back to
  plain text. All content is rendered safely, never executed as HTML.
- Complete JSON business values are shown as a read-only tree with expand and
  collapse. The root starts expanded. Code and output views can switch to the
  source. Values for people
  are shown without JSON quotes and escapes (`src/core/util/readableValue.ts`,
  `src/webUI/components/readableValueView.tsx`); empty string, null and unset are three
  different marks.
- Internal DTO and storage wrappers are not business content. The structured
  page layout and the model's stored plain text are two presentations and are
  not substituted for each other.

## Ownership

A tool detail is identified by its operation, so the same detail reuses its
tab. An agent row opens the exact child conversation; a FlowRun or Graph row
opens the exact execution and node, never "the most recent one". The FlowRun page
does not embed a node's tool list or transcript.

Provider-hosted web search in older Sessions uses the same compact row with
query, action and source links.

Main implementation: `src/webUI/conversations/pageConversationTranscript.tsx`,
`src/webUI/conversations/conversationOperationToolRow.tsx`,
`src/webUI/conversations/conversationFallbackToolRow.tsx`,
`src/webUI/graphs/flowRunConversationRow.tsx`.
