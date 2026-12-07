# Recover a Session after a restart

Start Nimblings in the same Workspace and open the Session. If work was
interrupted, choose **Needs attention → Open report**. Read the affected
items and follow their links to inspect a conversation or command.

## Choose how to continue

| Situation | Action |
|---|---|
| You want Captain to review the unfinished work | Choose **Send to Captain…**, add instructions and send. Captain receives the report and can decide which items to hand back. |
| You want the original owners to continue now | Choose **Hand everything back**, review the selected items, then confirm. The report shows which actions succeeded and which still need attention. |
| One reply was interrupted | Open its conversation. **Resume** continues the reply using its recorded history. Check any work it already performed. **Abandon** closes that reply permanently and keeps its history. |
| A FlowRun is paused | Open the FlowRun and press **Continue**. Check for any steps still waiting for an answer. |
| A message queue was held | Use **Release queue** in the conversation, or **Release all** under **Needs attention** for queues held by the system. |

Resuming a reply, continuing a FlowRun and releasing queued inputs are separate
decisions. If a conversation has results waiting, sending your next message
or resuming its reply lets the owner receive them.

## Commands with an unknown outcome

After an unexpected shutdown a command may have finished, stopped halfway,
or still be running. Check the process, the port it used, or the files it
was writing. Once you verify the process has ended, open its page and choose
**Confirm it has ended**. This records your observation. Check any partial
output before asking the agent to repeat the work.

Earlier reports are available under **Reopen reports**.
