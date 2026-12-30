# Start your first Session

You need a project folder, access to a model provider, and a native build of
[Bun](https://bun.sh) 1.3.5 or later. Install ripgrep (`rg`) on your PATH so
agents can search files. On Linux, install `trash-cli` for Session and upload cleanup.

## Install and start

From the **Nimblings repository**, run the following commands. Replace the example
path with your project folder. Nimblings uses that folder as the **Workspace**
and keeps its Session history under `~/.nimblings/workspaces/<workspace-id>/sessions/`.
Set `NIMBLINGS_HOME` to redirect the user directory. Each project path has a separate
workspace ID, so two worktrees keep independent histories. While the launcher runs,
its private `playwright.json` is in that workspace ID directory.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run app -- --workspace /path/to/your/project
```

The terminal prints the page address and opens it in your browser. If the
browser does not open, use the printed address.
Press Ctrl+C in that terminal when you want to close Nimblings.

## Get a reply

1. Open **Settings** in the sidebar. Choose the provider and model for
   **Default agent**, then [set up model access](settings.md#connect-a-model). **Save** your changes, then **Apply**. [Model settings](settings.md)
2. Return to the **New conversation** page, type a request such as “Read this project's README
   and tell me how to run it,” and press **Send**.
3. The first accepted message creates a Session. Watch Captain's reply and
   expand a tool row to see what it read.

![An open Session with Captain selected. The sidebar shows the Session picker and agent rows, and the center shows the conversation and its composer.](../images/workspace-tour.png)

To return later, start Nimblings with the same Workspace and select the Session
with **Choose session** at the top of the sidebar. Choose **New conversation**
to start a fresh history in that Workspace.

For a multi-step job, try “Build a Graph that checks the project and reports
which tests failed. Let me review it before running.” Open the preview under
**Graphs**. [Review and run a Graph](graphs.md)
