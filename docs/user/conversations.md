# Send a message or guide an agent

Open **Captain agent** for a project request. To talk to a helper, select its
name in the sidebar. You can expand a tool row to inspect its input and
output. **Messages** jumps to an earlier input, and **Back to latest**
returns to current work.

## Teammates

Use the **Teammates** manager (the people icon) to create or edit a named
helper, or ask Captain to do it. Open the Teammate's conversation to give it
work directly. Tasks from other agents and Graph steps show their source in
the same history. **Details** shows the Teammate's instructions.

A Nimbling handles a single task. Use **New Nimbling** to start one directly.
For a delegated task, **Open detail** on the delegation row opens its conversation.

## Sending while an agent is busy

In an ordinary conversation, a follow-up sent while the agent is working
appears under **Queued inputs**. Choose an available action according to when
you want the agent to read it.

| I want the agent to… | Action |
|---|---|
| Finish the current reply and take this next | Leave the message queued. You can edit, reorder or cancel it before delivery. |
| Use my correction during the current reply | Choose **Guide**. A Guide mark appears when the running reply receives it. |
| Stop the current work and take this message next | Choose **FlowRun now** when available. |
| Wait before starting queued work | Choose **Hold queue**, then **Release queue** when ready. |

**Interrupt** beside the composer ends the current reply and its foreground
work. Background jobs have [their own controls](background-work.md#controls-compared).
An interrupted Captain reply can offer **Resume**. An interrupted AINode can
remain open for your next message.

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
