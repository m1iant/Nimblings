# Change settings

Open **Settings** at the bottom of the sidebar. Under **Models & providers**,
choose **Global** to set defaults for all Workspaces, or override a value
under **Project** for the current Workspace.

1. Set **Default agent** for Captain and Teammates using the default,
   **Default AINode** for unbound Graph steps, or **Nimbling agent** for Nimblings.
   Choose a model your provider account can use.
2. Set up the account or key under **Provider access** as needed.
3. **Save** writes the selected scope. **Apply** loads saved settings for
   future calls. If Apply is unavailable, check for unsaved edits or active
   work across Sessions. Restarting Nimblings also loads saved settings.

Global values live in `~/.nimblings/config.json`; shared project overrides live in
`.nimblings/project.json` and personal local overrides live in `.nimblings/project.local.json`.
API keys and secrets are stored separately in `~/.nimblings/credentials.json` (`0600`)
and are never written into project config files. Keep `~/.nimblings/credentials.json`
private. To change one Teammate's model or abilities, use the
[Teammates manager](conversations.md#teammates).

## Connect a model

Open **Settings → Setup guide** to review detected proxies and model access.
Choose which local logins and environment keys Nimblings may use, then apply
the changes. You can also configure providers in **Models & providers**.

| Access | Setup |
|---|---|
| OpenAI through Codex | Install the [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login` in the same OS environment and user account that runs Nimblings. Keep **OpenAI access** set to **Codex login**. Nimblings reads the local Codex sign-in file. |
| OpenAI API | Choose **API Key** under **OpenAI access** and enter your OpenAI key. For a key supplied by the shell, choose **API Key (environment)** and set `OPENAI_API_KEY` before starting Nimblings. |
| Anthropic API | Set the **Default provider** to Anthropic, choose a model, and enter an Anthropic key or start Nimblings with `ANTHROPIC_API_KEY` in its environment. |

## Other settings

| To change… | Open |
|---|---|
| Which skills agents can load | **Skills**. Enable global or project skill folders, or add a folder. |
| Tools supplied by another application | **MCP servers**. Add the command or URL, save and apply, then check the connection state and tool count. |
| How generated images are produced | **Image generation**. To send an existing image or file, paste, drag or attach it in a conversation (see [Files and attachments](files-and-attachments.md)). |
| Space used by chat attachments | **Attachments → Open Workspace Storage Manager**. Review files and choose what to delete. |
| Execution limits and model request behaviour | **Runtime**. |
| How the page looks | **Appearance → Theme**. Classic and Notebook take effect immediately in this browser. |

**Refresh Skills** and **Stop MCP** are available when a Session is open.

## Storage reminders

Nimblings keeps Session attachments until you delete them. Startup never removes published attachments. The Workspace start page shows a reminder when any artifact is older than 20 days or when `2 × total artifact size > free disk space`. Review and delete files in **Workspace Storage Manager**, **Files**, or `nimblings manage`.

**Confirmed deletions are permanent and irreversible.** Nimblings has no Trash or Recycle Bin. This applies to Explorer files and folders, Sessions, chat attachments and other artifacts, Graph Templates, and Workspace data deleted with `nimblings manage`.
