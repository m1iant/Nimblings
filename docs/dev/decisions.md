# Decisions

Durable decisions made by the product owner. Each is a rule with its reason.
They take precedence over convenience in implementation; changing one needs a
new decision. For the code paths that implement them, see the
[architecture map](architecture.md).

## Product

- **The user outranks the system.** One role or several, a Graph or none,
  independent checking or not: the user decides. The system offers suggestions
  and defaults and does not add structure on its own. *Reason:* the right
  amount of structure depends on the task's difficulty, which the user judges
  best.
- **When the user asks for a Graph, build one**, unless the task is trivial.
  When the user says not to, do not. When the user says nothing, Captain judges.
- **Captain does not run a Graph it just built or changed** unless asked. After a
  failure it does not repair and rerun on its own. *Reason:* a FlowRun has side
  effects and cost; the user approves each one.
- **Only Captain builds and runs Graphs and manages Teammates.** Other actors
  describe the change they need in their reply.
- **Captain has the abilities of a Teammate plus Graphs.** Outside a Graph, Captain
  and named Teammates have the same asynchronous abilities.
- **Work is handed only to a Nimbling or a Teammate.** New unnamed general
  agents are not created.
- **A Teammate keeps one conversation per Session.** Tasks handed to it stay
  in that conversation, marked by source on the page.
- **Graph abstraction.** Agents fill the nodes; there is no shared state
  object. Traceability is preferred over convenience. Policies become
  compilation rules, not runtime conventions.
- **Node roles.** ShellNode runs an existing command. Ad-hoc logic goes into
  a TypeScriptNode. A Decision stays simple.
- **Variables hold small state.** Detailed material goes into files.
- **Storage boundaries.**
  - User deliverables belong in the project's normal directories, never under `.nimblings/`.
  - Project `.nimblings/` holds only project-level definitions (`project.json`, `graphTemplates/`, `teammates/`, `skills/`) and gitignored local overrides (`project.local.json`, `graphTemplates.local/`, `teammates.local/`, `skills.local/`). Ordinary file tools do not write `.nimblings/`, ordinary project search skips it, and project files never store plaintext secrets.
  - User runtime state (`config.json`, `0600` `credentials.json`, global `skills/`, `workspaces/index.json`, and `workspaces/<workspace-id>/{sessions,artifacts/<session-id>,input-uploads,playwright.json}`) lives under `NIMBLINGS_HOME` (default `~/.nimblings/`).
  - Disposable scratch (`@scratch/`), pre-truncation shell output (`spill/`), and per-node execution views (`@run/in/`, `@run/out/`) live in host-managed temporary directories; cross-node durable evidence lives only in immutable Artifacts.
- **Queued messages do not change behaviour.** A message waiting in a queue
  does not release, background or interrupt anything.
- **Foreground and background** are the only names for the two modes, in
  tools, parameters and text.
- **Stop ends agents, not background commands.** Agents that were stopped are
  not restarted one by one afterwards.
- **Interrupting a reply does not stop a FlowRun it was waiting for.** The FlowRun
  keeps running, as if it had been started in the background, and its end
  arrives as a notice. Use **Stop FlowRun** to end that execution. Session
  **Stop** and **Kill** also end it.
- **The user can guide a working agent at any time**, including a Teammate
  or a Nimbling inside a Graph node. The agent reads the guidance before its
  next model request.
- **A background item is linked to its owner only while it is selected.** The
  sidebar draws one dashed line from the owner's row to the selected item; it
  does not draw every relation at once.
- **A tool refusal states its specific reason and an alternative.** Roles have
  fixed prompts and tool lists; whether a call is allowed is decided at call
  time from the situation. No single generic refusal sentence, no internal
  policy identifiers in the text.
- **Limits on node agents are enforced by call-time errors**, not by sending
  different tool definitions. *Reason:* identical definitions keep the
  provider cache prefix stable.
- **A check written for the task can be challenged.** Its author rules on the
  objection; an objection does not consume a repair attempt.
- **Honest recovery.** After the host is killed, report what is known and
  unknown and let the user choose. Captain stating that it verified something is
  not a confirmation that a lost process has ended.

## Compatibility

- **No backward compatibility and no upgrades.** No aliases for renamed
  things, no database migration steps, no reconciliation of old data. A
  Session database from another storage version is refused.

## Interface

- **Text is short and plain.** Do not put a pile of information in front of
  the user; fold detail behind a clear summary.
- **Two appearances, one product.** Classic and Notebook differ in style, not
  only in colour, and never in information, entries or names. Tool rows in
  Classic stay as they are.
- **The interface is in English.**
- **User input on a page is exercised through the page**, not through the API,
  when verifying the product.

## Prompts

- State principles briefly; prefer changing the one sentence that caused a
  problem over deleting whole sections.
- Test every prompt change with at least three fitting examples, one change at
  a time, against a real model.
- Name roles after the job they do.
- Real trials exist to find prompt problems: finish the hard task rather than
  replacing it with an easier one.
- Token comparisons use uncached input plus output. Per-call speed differences
  that come from custom context are not investigated.

## Tests and recordings

- **Recordings are the acceptance standard for the product and its pages.**
  Model responses may be authored after seeing the actual exported request,
  must be registered, and existing responses are changed only as far as a
  change requires.
- **Page and offline replay share one correspondence logic.** The page adds
  one step: the browser's request is intercepted and compared with the request
  offline replay would send.
- **Run only what the change needs while developing**; the full set is run at
  merge.
- **An intermittent failure is explained, not silenced.** No loosened
  assertions, added retries or longer timeouts to make it pass.

## Documentation

- Documents describe the present and are written in English. History stays in
  Git. Process records, dated reports and personal or machine-specific
  content are not kept in the repository.
