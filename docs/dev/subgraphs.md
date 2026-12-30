# Subgraphs

A GraphCall reuses a saved graph inside another graph. The caller pins a
specific revision with `graph_preview_id`. Editing the source graph leaves
existing calls on their pinned revision until the caller updates the reference.

## Execution

Compilation expands each call into an entry, a private copy of the child
nodes, and an exit. All nodes share the root FlowRun. A graph can appear in
sibling branches, but a call cannot refer back to an ancestor. Compilation
limits nesting to four levels and the expanded graph to 200 nodes.

Use `prepare` to initialize child variables. Choose visit scope to reset
local state on each entry or run scope to retain it across visits to the same
call site. A nested call with run scope keeps its own state when an outer
visit starts again. If a decision targets several distinct ends, compilation
preserves each branch before it reaches the common exit.

Use `receive` to process the result in the caller. Keep both
functions short. Use a ShellNode or AINode for longer work.

The snapshot records the source revision and call path. Use those identifiers
to distinguish two calls to the same source node. When an edit invalidates
a continuation point, inspect the recommended SubgraphEnter before resuming.
Check for external side effects before repeating any step.

## Revisions and parallel branches

Compiling a new caller requires access to each pinned preview. If a preview
is missing, compilation reports `GRAPH_SUBGRAPH_NOT_FOUND`. A compiled
caller already contains the child nodes in its own snapshot.

Parallel calls must write to separate parent variables in their `receive`
hooks. To combine their results, return one result from each branch and
merge them at the join.

Continuation inherits successful attempts that finished before the selected
node became ready. To rerun all branches of a round, select that round's
fork. Earlier rounds stay intact.
