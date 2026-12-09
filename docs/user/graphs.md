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

![The converter Graph in preview. Run is above the canvas, with the author branches and review decision highlighted.](../images/converter-preview.png)

## FlowRun it and inspect the result

Press **Run** on the preview to confirm that version and start it. Open the
numbered FlowRun in the sidebar. The **Timeline** shows each step and its attempts.
Hover over an attempt to see its timing. Select it to inspect its result,
console output or conversation. Open **Outputs** on the FlowRun for published
results.

If Captain is waiting for a FlowRun it started, you can use **Move to background**
on the running tool row to free Captain for other messages.

### Follow the Graph canvas or play back a run

On the FlowRun, choose **Open in Graph**. **Follow** in the bottom-left
toolbar centers the nodes currently running. When branches are running
together, the canvas follows them as a group. **Fit all** shows the whole
Graph again.

Choose **Playback** on the canvas to watch the recorded execution. Step
backward or forward, pause playback to read a node, or change the speed.
**Follow** also works during playback. **Exit** returns to the FlowRun's
current state. Playback reads the recorded steps and leaves execution alone.

![Follow and Playback are beside Fit all in the bottom-left corner of the converter Graph canvas.](../images/converter-playback-controls.png)

### Pause the whole FlowRun

Open the numbered FlowRun and choose **Pause** in its execution controls. This
applies to all branches. The FlowRun can show **Pausing** while a foreground
command finishes. Once it shows **Paused**, choose **Continue** there to
resume the same FlowRun. A step waiting for your answer still needs that input.
To pause work across conversations as well, use **Pause Session** in the sidebar.

![The numbered FlowRun has Pause before pausing and Continue afterward. The sidebar still shows Session active.](../images/flowrun-pause.png)

### Find Graph variables

Expand the Graph in the sidebar. Its variables are listed under its FlowRuns.
Select a variable to open the **Inspector** on the right of the canvas. It
shows the initial value and the steps that read or write the variable. For
the selected FlowRun, it also shows the recorded value. In the converter
example, `fixes` starts at `0` and ends at `1` after one repair.

![The fixes variable is selected under the converter Graph. The Inspector shows a current value of 1, an initial value of 0, and the readers and writers.](../images/graph-variables.png)

For all values in a particular execution, open its numbered FlowRun and
scroll below the Timeline to **Current values**. If you continue from an
earlier step, review the variables at that starting point before confirming.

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

For an illustrated example of editing a preview and following a repair, see
[Build a JSON and YAML converter](converter-example.md).
