# Find and control background work

Open **Background** in the sidebar to see active commands, helpers and
timers. Each row names the agent that started it. Select a command for its
working directory and console output, or a helper for its conversation.
**Ended background** lists finished work.

When a job ends or a timer fires, the owner receives a notice. Open the
notice in that conversation to inspect the result. For a foreground command
you want to leave running, use **Move to background** when the tool row
offers it.

## Controls compared

| What you want to affect | Control and effect |
|---|---|
| Pending messages in one conversation | Under **Queued inputs**, choose **Hold queue**. The current reply can finish. Use **Release queue** when the agent can take the next message. |
| The current reply in one conversation | **Interrupt** ends the reply and its foreground work. |
| One background job | **Stop** on its row ends that command or agent. **Cancel** removes a timer. |
| The whole FlowRun, including parallel branches | On the FlowRun, choose **Pause**. Active work reaches a safe stopping point. **Continue** resumes the same FlowRun. To end it, use **Stop FlowRun** on its sidebar row. |
| Work across the Session | In the sidebar, choose **Pause Session**. An in-flight model request or foreground command can finish, and background commands keep running. Messages sent to Captain wait for **Continue Session**. |
| All current replies and the FlowRun | Session **Stop** ends replies, cancels the FlowRun and holds queues. Background commands and timers remain. |
| Background commands and timers as well | Session **Kill** also stops background commands and removes timers. Check the result for any cleanup that still needs **Retry**. |

Session **Stop** and **Kill** show a preview of affected work before you
confirm. Afterwards, **Needs attention → Release all** releases queues held
by Stop, Kill or reopening. A queue you held yourself needs **Release queue**
in that conversation.

If a command shows an unknown outcome after a restart, [check whether it
ended](reopen-report.md#commands-with-an-unknown-outcome) before running it again.
