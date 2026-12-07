# Reopen report

Start Nimblings in the same Workspace and open the Session. If work was
interrupted, choose **Needs attention → Open report**. Read the affected
items and follow their links to inspect a conversation or command.

## Closing normally and being killed

**Closing normally** — pressing Ctrl+C in the terminal — stops running
commands and helpers in an orderly way and records how each one ended.

**Being killed** — the process is terminated, the machine loses power — leaves
no time to record anything. For some work the outcome cannot be known: a
command may have finished, may still be running outside Nimblings, or may have
died halfway.

In both cases the same rule applies when you start again: **nothing continues
by itself.** Replies that were in progress wait for you, a running FlowRun
is paused, and queued messages are held. The difference is what Nimblings knows.
After a normal close every outcome is recorded; after a kill some are unknown.
If no work was in progress when Nimblings stopped, there is nothing to report
and the Session simply opens.

## What you see after reopening

A **Needs attention** area appears under the Session controls. Each line shows
up only when its count is not zero:

| Line | Meaning |
|---|---|
| `Nimblings reopened with N unfinished items` — **Open report** | Items that need a decision from you |
| `N queues on hold` — **Release all** | Queued messages were held so that nothing starts before you have looked |
| `N results waiting` | Results of background work that will be delivered with your next message in that conversation |

In addition:

- A FlowRun that was in progress is paused. It continues only when you press
  **Continue** on it.
- If Captain, a Teammate or a Nimbling was in the middle of a reply to you,
  **Resume** and **Abandon** appear beside that conversation's message box. Resume continues that reply; Abandon closes it.
  If the model never answered that message, it will not see it in later
  requests; work it already did stays in the history.
- A background command whose outcome is unknown is shown as `Outcome unknown
  after reopen`.

## Reading the report

**Open report** opens the report as a document. It is grouped by conversation.
The heading says how many items need your action, or `No actions required in
this report.` Opening or copying the report does not rerun anything.

Each item states:

- what it is — for example *Command outcome at reopening*, *Undelivered
  notice*, *Interrupted background reply*;
- who started it;
- what was known when the report was generated, and what is known now;
- what it means for you. Items marked **For information** need no action.

Links on the right open the conversation or the command. **Copy as text**
copies the report.

## Deciding what to do

The report offers two ways forward.

| Situation | Action |
|---|---|
| You want Captain to review the unfinished work | Choose **Send to Captain…**, add instructions and send. Captain receives the report and can decide which items to hand back. |
| You want the original owners to continue now | Choose **Hand everything back**, review the selected items, then confirm. The report shows which actions succeeded and which still need attention. |
| One reply was interrupted | Open its conversation. **Resume** continues the reply using its recorded history. Check any work it already performed. **Abandon** ends the reply and keeps its history. |
| A FlowRun is paused | Open the FlowRun and press **Continue**. Check for any steps still waiting for an answer. |
| A message queue was held | Use **Release queue** in the conversation, or **Release all** under **Needs attention** for queues held by the system. |

### Send to Captain…

This attaches the report to a message to Captain. Add a note saying what you
want — for example "check the old server, clean up what is ours, restart it
and carry on" — and send. Captain reads the report as it was when you sent it and
records a decision for each item: hand it back to its owner, or leave it and
say why. Captain's reasons appear in the report next to each item as `Left for
you by Captain: …`.

You can also attach the report from any Captain or Teammate message box with
**Attach report**.

If Captain has an interrupted reply when you send the report, the message box
asks you to choose: abandon that reply and send the report, or resume that
reply with the report as instructions.

### Hand everything back

This returns each item to the agent that owned it. First you see a preview of
what will be handed to whom. Untick anything you want to keep back. If the
conversation title is unavailable, Captain’s section is labeled **Captain**.
After you confirm, each owner receives its part of the report in its own conversation
and decides how to continue. The result lists the steps that were carried out
in order; failures stay visible.

Hand everything back starts work at once. Send to Captain lets Captain decide.

## Commands with an unknown outcome

Nimblings cannot tell whether such a command is still running, and it will not
send signals to a process it no longer controls. Check yourself — look at the
port, the process list, or the files it was writing. When you are sure it has
ended, open the command's page and press **Confirm it has ended**. This
records your statement; it stops nothing.

A command with an unknown outcome does not block anything: the agent that
started it can take new work, and Graphs that use it can run. The command may
still be running outside Nimblings, though, so check what it already did before
asking for the same work again.

## Held queues and waiting results

- **Release all** in **Needs attention** releases every queue that was held by
  the reopening. Queues you put on hold yourself stay held. You can also
  release one queue from its own panel with **Release queue**.
- Results of background work that ended while Nimblings was down are delivered
  when you next send a message in the owner's conversation, or resume its
  interrupted reply, so that an agent does not start acting before you have
  had a look. Releasing a queue or continuing a FlowRun does not deliver them.

Earlier reports stay available through the quiet **Reopen reports** link.
