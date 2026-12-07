# Troubleshooting

| Symptom | What to check |
|---|---|
| The page says **Reconnecting**, **Reload needed** or **Offline** | Check the connection and the terminal running Nimblings. Let the browser reconnect. Reload the page if the sidebar or FlowRun still looks stale. |
| The model does not answer | Open the retry notice in the conversation. A temporary failure shows a countdown and controls to retry or stop. For an authentication or model error, check the provider and model in [Settings](settings.md). For an oversized message, shorten the input. |
| A step stays yellow after you send a message | Hover over its mark. Check which step asked for input and whether the message is still in **Queued inputs**. Open the waiting step's conversation to [answer it](conversations.md#questions-from-an-agent). |
| Messages stay queued | Check the Session for **Continue Session**, the queue for **Release queue**, and the interrupted conversation for **Resume** or **Abandon**. After a restart, [open the report](reopen-report.md). |
| A Graph will not start | The refusal names the active FlowRun or links to the busy Teammate. [Clear the blocker](graphs.md#when-run-is-refused-because-a-teammate-is-busy), then try **Run** again. |
| A background command will not stop | Open the command and use **Retry stop** if offered. For an unknown outcome, [check the process](reopen-report.md#commands-with-an-unknown-outcome). |
| A Session says “Database objects do not exactly match the Session schema” | The current storage format cannot open it. Start a new Session. |
| File search is unavailable | Install ripgrep so that `rg` is on the launcher’s PATH, then restart Nimblings. |
| Network requests fail behind a proxy | Check the proxy environment of the terminal that started Nimblings. With the installed launcher, `nimblings --no-proxy` clears inherited proxy settings for that run. |
| **Apply** is unavailable | Save pending settings at both scopes and check the reason shown next to **Apply**. Running or queued work can block it. |

## The page shows a connection state at the top right

Nothing is shown while the page is connected and up to date. Otherwise:

| State | Meaning | What to do |
|---|---|---|
| **Refreshing** | The page is reading the current state again. | Wait. |
| **Reconnecting** | The live connection to the local server dropped. The page retries on its own, first after about five seconds and then at growing intervals. | Wait. If it persists, check that the terminal running Nimblings is still alive. |
| **Reload needed** | The page reconnected but missed updates, so it is reading everything again. | Wait a moment; reload the page if it does not clear. |
| **Offline** | The browser reports no network. | Restore the connection. |

If the connection stays open but no data arrives for 45 seconds, the page
treats it as dropped and reconnects by itself.

Reloading the page is always safe. The address keeps the Session, and nothing
that was accepted by the server is lost. Unsent text in a message box is kept
in the same browser tab.

## Something on the page looks out of date

Reads from the page have a deadline: the first try waits 8 seconds, and up to
three retries wait 30 seconds each. A read that hangs is abandoned and tried
again, so a single stuck request delays an update by seconds, not for good.

If the sidebar or a page still does not show something you expect — for
example a Graph that Captain says it has built — reload the page.

## The model does not answer

Model calls are retried by the server, not by the page. Temporary failures are
retried after 5, 10, 20, 40, 80, 160 and then every 300 seconds. One notice in
the conversation shows the number of attempts, the time of the first failure
and a countdown, with buttons to retry now or stop.

Errors that cannot succeed by repeating — a wrong key, an invalid request, a
message too large for the model — are not retried. Fix the cause in
[Settings](settings.md) or shorten the input, then send again.

## "Database objects do not exactly match the Session schema"

Nimblings opens Session databases whose tables, indexes, triggers and views
match the current schema. A Session with a different schema stays listed,
greyed out, with the reason. Start a new Session.

## Requests fail behind a proxy, or a proxy gets in the way

Nimblings does not choose a proxy. Model and web requests inherit proxy settings
from the terminal's `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` variables and
their lowercase forms (`http_proxy`, `https_proxy`, `all_proxy`). Set them
before starting if your network needs a proxy. If an inherited proxy gets in
the way, run `nimblings --no-proxy`: it clears all six variables for that run
and makes the browser bypass any proxy. Connections to the local machine
never go through a proxy.

## File search does not work

Search tools need `ripgrep`. Install it so that `rg` is on your `PATH`, then
restart Nimblings. A warning is printed at startup when it is missing.

## **Run** is refused

The message lists the reason. Two are common:

- Another FlowRun is active in this Session. Wait for it or stop it.
- A Teammate the Graph uses is busy. See
  [When **Run** is refused because a Teammate is busy](graphs.md#when-run-is-refused-because-a-teammate-is-busy).

## A command will not stop

Its page shows **Retry stop**. If Nimblings has lost track of the process — its
state reads `Outcome unknown after reopen` — check it yourself and press
**Confirm it has ended**; see
[Commands with an unknown outcome](reopen-report.md#commands-with-an-unknown-outcome).

## A Kill did not finish

The Session controls show the remaining steps and the reason, with **Retry**.
Stop and Kill are unavailable while the clean-up of a Kill is still running.

## Apply is unavailable in Settings

Apply needs every level saved and no running or queued work. Wait for work to
finish, or stop it, then press Apply. Restarting Nimblings also loads the saved
settings.

## Messages are not being processed

Check **Needs attention** under the Session controls:

- `Session paused` — press **Continue Session**.
- `N queues on hold` — press **Release all**, or **Release queue** in the
  conversation.
- An interrupted reply waiting for **Resume** or **Abandon** beside the
  message box.
