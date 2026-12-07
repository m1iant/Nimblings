# Start your first Session

## Requirements

- macOS or Linux, including WSL. On WSL, run the install and launch commands
  inside your Linux distribution.
- [Bun](https://bun.sh) 1.3.5 or later, built for your machine's native CPU
  architecture.
- `ripgrep` (`rg`) on your `PATH`. File search tools use it. Nimblings prints a
  warning at startup when it is missing.
- On Linux, `trash-cli` for cleaning up Session drafts and discarding Sessions
  and uploads.
- OpenAI access through Codex login or an API key, or an Anthropic API key,
  to send live requests. See [Settings](settings.md#connect-a-model).

## Install

Run this from the cloned repository:

```sh
bun install --frozen-lockfile --ignore-scripts
```

## Start

There are two ways to start. Both run everything locally.

### From the repository

```sh
bun run app -- --workspace /path/to/your/project
```

This starts the local server and the web page, prints the page address and
opens it in your default browser. If the browser does not open, copy the
printed local address. Use an empty or disposable folder as the Workspace
when trying Nimblings for the first time.

| Option | Meaning |
|---|---|
| `--workspace <dir>` | Project folder to work in. Default: the current directory. |
| `--session <name>` | Open an existing Session, or reserve this name for the next new one. |
| `--no-open` | Do not open a browser. |
| `--app-port <port>`, `--web-port <port>` | Use fixed ports instead of free ones. |
| `--help` | Show the options. |

### With the `nimblings` command

`scripts/nimblings` is a launcher you can put on your `PATH`. Run it inside the
project folder; that folder becomes the Workspace.

You can also run the launcher through the shell from your project folder:

```sh
sh /path/to/nimblings/scripts/nimblings --no-playwright
```

| Option | Meaning |
|---|---|
| `-s`, `--session <name>` | Open an existing Session, or reserve this name. |
| `--playwright` | Open a browser window that an AI assistant can also attach to. This is the default. |
| `--no-playwright` | Start without opening a browser. |
| `--no-proxy` | Clear inherited proxy settings for this run and tell the browser to bypass any proxy. |
| `-h`, `--help` | Show the options. |

The `nimblings` command inherits `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY`,
and their lowercase forms (`http_proxy`, `https_proxy`, `all_proxy`), from
the environment. `--no-proxy` clears all six variables for that run.
Connections to the local machine never go through a proxy.

Press Ctrl+C in the terminal to stop. This is a normal close: running work is
ended cleanly and recorded.

## The Workspace and the `.nimblings` folder

Nimblings reads and changes files in the Workspace. It keeps its own files in
`.nimblings/` inside it:

| Path | Contents | In version control? |
|---|---|---|
| `.nimblings/teammates/` | Teammate definitions, one file each | Yes |
| `.nimblings/skills/` | Project skills | Yes |
| `.nimblings/graphTemplates/` | Graph templates saved for this project | Yes |
| `.nimblings/config.json` | Project settings; may contain API keys | No |
| `.nimblings/sessions/` | Session databases | No |
| `.nimblings/artifacts/`, `.nimblings/content_blobs/`, `.nimblings/input-uploads/` | Stored results, large outputs, uploaded images | No |
| `.nimblings/work/` | One-off files that agents write while working | No |

Nimblings writes a `.nimblings/.gitignore` with these rules when the folder has
none. An existing file is left alone.

Settings that apply to every Workspace are stored in `~/.nimblings/config.json`.

## Sessions

Opening the page, or pressing **New conversation**, gives you a draft. The
Session is created when your first message is accepted. Until then nothing is
saved except the draft text on the page.

A new Session is named after the first 80 characters of your first message,
then renamed to a short title a few seconds later. You can rename it yourself
at any time from the Session list at the top of the sidebar. The same list
reopens earlier Sessions.

The page address only contains the Session name. Open tabs, selections, panel
widths and the chosen appearance are kept in your browser.

## Set up a model

Follow [Connect a model](settings.md#connect-a-model) for Codex login,
OpenAI API keys and Anthropic API keys.

## First steps

1. Ask Captain to “Inspect the files in this Workspace and summarize the
   project,” then press **Send**.
2. Captain replies and uses tools. Each tool call is a row; open it for details.
3. For work with several stages, ask Captain to build a Graph and review it
   before you press **Run**. See [Graphs](graphs.md).
4. To give a recurring role its own memory and instructions, create a
   Teammate. See [Conversations](conversations.md#teammates).

For a multi-step job, try “Build a Graph that checks the project and reports
which tests failed. Let me review it before running.” Open the preview under
**Graphs**. [Review and run a Graph](graphs.md)

## Older Session databases

Nimblings opens only Session databases written by the current version of its
storage format. There is no upgrade step. A Session from another version is
shown in the Session list as a greyed-out row with the reason, and cannot be
opened. Start a new Session instead.

## Next

- [Concepts](concepts.md): the ideas behind the product.
- [Conversations](conversations.md): Captain, Teammates, queued messages,
  guiding and interrupting.
- [Recordings](recordings.md): watch a complete Session with recorded model replies.
- [Troubleshooting](troubleshooting.md): what to do when something looks
  stuck.
