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
