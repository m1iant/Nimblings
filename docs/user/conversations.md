# Send a message or guide an agent

Open **Captain agent** for a project request. To talk to a helper, select its
name in the sidebar. Paste screenshots, drag files or folders onto the composer, or upload
files in the **Files** tab to share them with an agent; see
[Browse files and share attachments](files-and-attachments.md). You can expand
a tool row to inspect its input and output. **Messages** jumps to an earlier
input, and **Back to latest** returns to current work.

![Captain, the named Teammates and a one-off Nimbling are highlighted in the sidebar. The selected conversation opens in the center.](../images/workspace-tour.png)

## Teammates

Use the **Teammates** manager (the people icon) to create or edit a named
helper, or ask Captain to do it. Open the Teammate's conversation to give it
work directly. Tasks from other agents and Graph steps show their source in
the same history. **Details** shows the Teammate's instructions.

## Nimblings

A Nimbling handles a single task. Click the robot icon (**New Nimbling**) at
the top of the sidebar to open a one-off conversation. Its row appears beside
the named Teammates. For a task delegated by an agent, **Open detail** on
the delegation row opens its conversation.

## Sending while an agent is busy

Keep sending messages while an agent is replying. The follow-ups appear
above the composer under **Queued inputs**. The numbers show the order
the agent will receive them. In this example, Captain is still checking the
sample files. The leading-zero example has been moved ahead of the array
example, so it will be sent first.

[![Three follow-ups wait in order directly above Captain's message box. Each row has arrows, Edit, Guide, Run now and Cancel.](../images/queued-inputs.png)](../images/queued-inputs.png)

| I want the agent to… | Action |
|---|---|
| Finish the current reply and take this next | Leave the message queued. Use the arrows to change its place, **Edit** to change its text or **Cancel** to remove it. |
| Use my correction during the current task | Choose **Guide** when available. The agent receives it at its next model request in that task, and a **Guide** mark appears in the conversation. |
| Stop the current reply and start a specific follow-up | Choose **Run now** on that message when available. The other queued inputs keep their order. |
| Let the current reply finish and keep all follow-ups waiting | Choose **Hold queue**. Use **Release queue** when you want messages to start going through again. |

### Hold the queue or interrupt the reply

**Hold queue** affects delivery of waiting messages. **Interrupt** beside
the composer ends the current reply and its foreground work. To stop the
reply and keep all follow-ups waiting, hold the queue first, then interrupt.
The screenshot shows **Queue on hold** while the current reply can still be
interrupted.

![The queue is on hold. Release queue restores delivery when the agent is ready, and Interrupt is still available for the active reply.](../images/queue-on-hold.png)

An interrupted Captain reply can offer **Resume**. An interrupted AINode can
remain open for your next message. Use the FlowRun’s **Pause** or the sidebar’s
**Pause Session** when you need to pause work across multiple steps or
conversations. [Compare the controls](background-work.md#controls-compared)

## Questions from an agent

A questionnaire shows choices. Answer every question and press **Answer**.
For a plain-text question, send a reply in the conversation that asked it.

If a Teammate is in a Graph step, the line above its composer names the step
and its state. When it says **Waiting for your reply**, your message resumes
that step, even if another branch is working. During a questionnaire, sending
a message in the step's composer replaces the pending questionnaire. Use
**Show in graph** to return to the step.

Hover over a status mark to read its meaning. A blinking yellow exclamation
mark asks for input. A yellow spinner can also mean queued work or an agent
waiting on a helper.
