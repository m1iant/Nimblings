# Review and run a Graph

Ask Captain for a Graph when an agreement needs to hold across handoffs.
For example, “Reproduce the parser bug before changing the code. Have a
different agent review the fix. Allow up to three repair attempts, then ask
me what to do. Show me the Graph before running it.”

## Building and changing a Graph

Ask Captain in plain words, for example: "Build a Graph that implements the
parser, tests it, and repeats until the tests pass, at most five times."

Captain writes the Graph. Before it is saved, it is checked: the structure must
be well formed, every piece of data passed along an arrow must be used, and
loops and parallel sections must follow fixed rules. If the check fails, Captain
receives the reasons and fixes the Graph.

The saved Graph appears under **Graphs** in the sidebar, marked as a preview
with a version such as `V1`. A Session can hold several Graphs.

To change it, tell Captain what to change. Each change produces a new version;
earlier versions and their FlowRuns are kept. For one common small change you do
not need Captain: select an agent step, open its **Task** tab and choose **Edit
task or Teammate** to change the task text or the Teammate it runs as. That
also saves a new version.

Captain does not start a Graph it has just built unless you asked it to run.

## What a Graph is made of

| Step | What it does |
|---|---|
| Start, End | Where a FlowRun begins and ends. A Graph can have several named ends. |
| AINode | An agent does a task. It can run as a Teammate, so it shares that Teammate's memory. |
| ShellNode | Runs a command. |
| TypeScriptNode | Runs a small program, for example to combine results or to open and close a parallel section. |
| ToolNode | Makes one tool call with fixed inputs. |
| Decision | Chooses which arrow to follow. |
| InputNode | Asks you a fixed question and waits for the answer. |

Other parts you will see:

- **Variables** hold small values for the whole FlowRun. They are listed under the
  Graph in the sidebar; select one to highlight the steps that read or write
  it.
- **Guards** are checks on a step's output. When a guard rejects an output the
  step is asked to repair it; the page says `Rejected by its output guard · A
  repair attempt follows.` Only when repairs run out does the step fail.
- **Loops** and **parallel sections** are drawn as frames around their steps.
  A step that is visited more than once shows a visit number such as `#2`.

## Review the workflow

Open the Graph under **Graphs** and select a step to read its **Task**.
Follow the arrows from a failed check. For the parser example, check that
author and reviewer have distinct assignments, each path to success passes
through review, and the retry loop has an exit.

### Reading the canvas

- Select a step with one click to open the Inspector on the right; double-click
  or press Enter to open its details.
- The Inspector shows the step's type, name, state and Teammate, then tabs:
  **Result**, **Task** and **Attempts N**. **Open conversation** opens the
  agent's conversation at this step.
- The bar at the bottom has zoom, **Fit all**, **Follow** (keep the running
  step in view), **Playback** (step through a FlowRun) and **More** (reset
  the layout, export an image).
- Step colours show the state: running, waiting for you, succeeded, failed
  (red) or stopped on purpose (purple).

## Running

Press **Run** on the Graph page. For a preview, this one press both confirms
the version and starts it; there is no second confirmation. Each press creates
a new FlowRun, listed under the Graph as `FlowRun 1`, `FlowRun 2`, ….

A Session allows one active FlowRun at a time. If one is already active,
pressing **Run** shows the blocker.

### When **Run** is refused because a Teammate is busy

A FlowRun does not start while a Teammate it uses still has work outstanding: an
unfinished reply, a message waiting in its queue, a background command, a
background agent, an undelivered result, a command that is being stopped or
could not be stopped, or an interrupted reply waiting for **Resume**. The refusal lists each
busy Teammate with the reason and a link to the item. To release it:

- wait for the work to finish, or
- stop the background command or agent from the **Background** group, or
- tell the Teammate directly to wrap up.

Then press **Run** again. Captain gets the same refusal when it tries to run the
Graph, and tells you how to release the Teammate. See
[Background work](background-work.md).

## The FlowRun page

Open a FlowRun from the sidebar. The page has a **Timeline** and, below it, the
details of the selected step.

- The Timeline has one row per step and one bar per attempt. Colours show the
  outcome: success, rejected by a guard, failed, waiting for you, stopped,
  paused, running. Loops are grouped with their round count and parallel
  branches are grouped under their branch name. Hover over a bar for times and
  reasons. Bar length is compressed so short steps stay visible.
- The step details show the sequence the step went through, errors with their
  reasons, live console output for commands, and buttons: **Open
  conversation** or **Open operation**, **Output ›** for the full result,
  **Show in Graph**, and **Continue from here** on finished FlowRuns.
- **Current values** lists the FlowRun's variables.

### When the FlowRun waits or fails

| What you see | What to do |
|---|---|
| A step asks for input | Open the waiting step's conversation. Send a written reply, or choose the questionnaire options and press **Answer**. Other parallel steps can keep working. |
| A paused FlowRun | Press **Continue** on that FlowRun. If the node failure limit was reached, use **Retry once**. Answer any pending question separately. |
| A failed FlowRun you want to repeat in full | Use **Restart** to start a new FlowRun. |
| A finished FlowRun with one step you want to retry | Select the attempt and choose **Continue from here**. Review the starting point and any overrides, then confirm. |
| You want the current FlowRun to end | Use **Stop FlowRun** on its sidebar row. For Session-wide actions, see [Background work and controls](background-work.md#controls-compared). |

### Answering questions

When a step waits for you, its mark blinks yellow, the question is listed at
the bottom of the Captain page, and the step's conversation shows the question.
See [Questions from an agent](conversations.md#questions-from-an-agent).

### Stopping, pausing and continuing

| Action | Where | Effect |
|---|---|---|
| **Stop FlowRun** | The active FlowRun in the sidebar | Cancels this FlowRun. History is kept. Messages queued for Captain are processed afterwards. |
| **Pause Session** / **Continue Session** | Session controls, top left | New work waits until you continue. |
| **Pause** | FlowRun page | Lets active work reach a safe stopping point and prevents new work from starting in this FlowRun. |
| **Continue** / **Retry once** | Paused FlowRun | Continues the same FlowRun. The node failure limit offers **Retry once**. |
| **Restart** | A failed FlowRun | Starts a new FlowRun of the same Graph. A failed FlowRun is not resumed in place. |
| **Continue from here** | Step details of a finished FlowRun | Starts a new FlowRun from this step with the currently selected Graph version. Earlier successful steps are kept, variables take the values they had here, and files in the Workspace are not rolled back. You may supply variable values. |

A FlowRun started by **Continue from here** says which FlowRun and step it continues,
and marks the kept steps `Kept from FlowRun N`.

Stopping a FlowRun is not the same as stopping everything; the scopes are compared
in [Controls compared](background-work.md#controls-compared).

### Captain while a Graph runs

When Captain runs a Graph for you, Captain waits for it. Messages you send to Captain
meanwhile are queued. Press **Move to background** on the running row to let
Captain continue; Captain is told when the FlowRun ends.

## Templates

Common shapes — a counted loop, a loop over a list, do–check–validate with
repairs, a task board, choosing the best of several candidates — exist as
templates. Captain picks one when it fits your request; you do not have to name
it. Captain can also save a shape you like as a template for this project; it is
stored in `.nimblings/graphTemplates/`.
