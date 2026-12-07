# Review and run a Graph

Ask Captain for a Graph when an agreement needs to hold across handoffs.
For example, “Reproduce the parser bug before changing the code. Have a
different agent review the fix. Allow up to three repair attempts, then ask
me what to do. Show me the Graph before running it.”

## Review the workflow

Open the Graph under **Graphs** in the sidebar. Select a step to read its
**Task**. Follow the arrows to see what can run next, especially where a
failed check leads. For the parser example, check that the author and reviewer
have distinct assignments, that every path to success passes through review,
and that the retry loop has an exit. Ask Captain to revise the workflow if needed. For an AINode,
**Edit task or Teammate** saves a new version with your edit.

## FlowRun it and inspect the result

Press **Run** on the preview to confirm that version and start it. Open the
numbered FlowRun in the sidebar. The **Timeline** shows each step and its attempts.
Hover over an attempt to see its timing. Select it to inspect its result,
console output or conversation.

If Captain is waiting for a FlowRun it started, you can use **Move to background**
on the running tool row to free Captain for other messages.

### Pause the whole FlowRun

Open the numbered FlowRun and choose **Pause** in its execution controls. This
applies to all branches. The FlowRun can show **Pausing** while a foreground
command finishes. Once it shows **Paused**, choose **Continue** there to
resume the same FlowRun. A step waiting for your answer still needs that input.
To pause work across conversations as well, use **Pause Session** in the sidebar.

### When **Run** is refused because a Teammate is busy

A Session can have one active FlowRun. A Teammate named in the Graph may also
have an unfinished reply, queued input or outstanding background work. The
refusal links to the blocker. Open it, finish or release that work, then
press **Run** again.

## When the FlowRun waits or fails

| What you see | What to do |
|---|---|
| A step asks for input | Open the waiting step's conversation. Send a written reply, or choose the questionnaire options and press **Answer**. Other parallel steps can keep working. |
| A paused FlowRun | Press **Continue** on that FlowRun. If the node failure limit was reached, use **Retry once**. A pending question still needs its own answer. |
| A failed FlowRun you want to repeat in full | Use **Restart** to start a new FlowRun. |
| A finished FlowRun with one step you want to retry | Select the attempt and choose **Continue from here**. Review the starting point and any variable changes, then confirm. |
| You want the current FlowRun to end | Choose **Stop FlowRun** on its sidebar row. For Session-wide actions, see [Background work and controls](background-work.md#controls-compared). |

**Continue from here** starts a new FlowRun of the Graph's current revision. It
keeps earlier successful steps and restores the Graph variables to the selected
point. Files keep their current contents, so check the effects of the previous
attempt before repeating a step that writes files or publishes something.

If the host closed mid-run, see [Recover a Session](reopen-report.md).
