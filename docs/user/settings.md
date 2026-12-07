# Change settings

Open **Settings** at the bottom of the sidebar. Under **Models & providers**,
choose **Global** to set defaults for all Workspaces, or override a value
under **Project** for the current Workspace.

To make your first change, [connect a model](#connect-a-model), choose the
role that will use it and [save and apply](#save-and-apply) your settings.

## Global and Project

Every setting exists at two levels:

- **Global** applies to every Workspace on this machine. It is stored in
  `~/.nimblings/config.json`.
- **Project** applies to the current Workspace only. It is stored in
  `.nimblings/config.json` inside the Workspace.

A Project setting starts as **Inherit from Global** and shows the inherited
value underneath. Choose **Override in Project** to set a different value.
**Inherit** removes a Project override; **Reset** removes a Global value. The
file locations are shown under "Where is this saved?".

## Save and Apply

These are two separate steps.

- **Save** writes your edits for the selected level to its file.
- **Apply** makes the saved settings take effect in the running program, for
  future model calls.

Apply is available only when no level has unsaved edits, and only while no
work is running or queued; the page says why when it is not available.
Restarting Nimblings also loads saved settings. A line beside the buttons states
whether the settings are unsaved, saved but not applied, or applied.

## Connect a model

Use one of these options before sending your first message:

| Access | Setup |
|---|---|
| OpenAI through Codex | Install the [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login` in the same OS environment and user account that runs Nimblings. Keep **OpenAI access** set to **Codex login**. Nimblings reads the local Codex sign-in file. |
| OpenAI API | Choose **API Key** under **OpenAI access** and enter your OpenAI key. For a key supplied by the shell, choose **API Key (environment)** and set `OPENAI_API_KEY` before starting Nimblings. |
| Anthropic API | Set the **Default provider** to Anthropic, choose a model, and enter an Anthropic key or start Nimblings with `ANTHROPIC_API_KEY` in its environment. |

Open **Settings**, select the Global or Project level, and find the model
settings. When you change a setting, select **Save** and then **Apply**.
Choose a model your account can use. The account's provider rates and limits
apply to live requests.

## Models and providers

Three roles each have a provider, a model and a reasoning effort:

| Role | Used by |
|---|---|
| Default agent | Captain, tasks handed to agents, and Teammates that do not override it |
| Default AINode | Graph steps that have no Teammate |
| Nimbling agent | Nimblings |

Model fields offer presets and a **Custom model** field. A preset is a
shortcut, not a check that your account can use that model. The sidebar and
each conversation's **Details** show the model that future calls will use.

New installations default to **GPT-6.2 Sol** through Codex login. The OpenAI
presets also offer GPT-6.2 Astra, GPT-6.1 Terra and GPT-6 Luna. Anthropic API
key users can choose Claude Opus 5.5, Sonnet 5.5, Haiku 5.5 and Fable 5.2.
Saved model IDs continue to work as custom selections when the provider
still offers them.

API keys can be typed in directly. They are saved in the chosen configuration
file with owner-only permissions; the page afterwards shows only whether a key
is present, never the key.

## Teammates

Teammates are edited in the **Teammates** manager, not here; see
[Conversations](conversations.md#teammates). Each Teammate can keep the
default model and effort or override them. A Teammate's abilities — which
tools it may use, which files it may read and write — are part of its
definition and limit every task it does, whether in a Graph step, a handed
task or a direct chat.

## Other settings

| To change… | Open |
|---|---|
| Which skills agents can load | [Skills](#skills) |
| Tools supplied by another application | [MCP servers](#mcp-servers) |
| How generated images are produced or sent | [Web and images](#web-and-images) |
| Execution limits and model request behaviour | **Runtime**. |
| How the page looks | [Appearance → Theme](#appearance) |

## Skills

A skill is a folder of instructions and resources an agent can load when a
task calls for it. Two folders are searched by default: `~/.nimblings/skills`
for all Workspaces and `.nimblings/skills` in the Workspace. Each folder has its
own switch, and you can add more project folders.

## MCP servers

MCP servers give agents additional tools. Add a server as a local command or
as a URL, with arguments, environment variables, headers and allow or block
lists as needed. Save, then Apply; Apply connects the server when all Sessions
are idle. The panel shows each server's actual connection state and tool
count, and **Reconnect** retries a saved server. Secrets are masked after
saving.

## Web and images

- Web search and page fetching are available to agents when the provider and
  settings allow them.
- Image generation has its own section. Generated images, and images returned
  by MCP tools, are stored and shown under the tool row that produced them.
- You can paste images into a message. A model that cannot read images fails
  with a clear message instead of pretending to see them.

## Appearance

**Settings → Appearance → Theme** switches between two looks:

- **Classic**: a compact workbench with a grey sidebar and rounded blocks.
- **Notebook**: a white page with fine rules and warm accents, like a
  notebook document.

Both show the same information, entries, state marks and button names. The
choice takes effect immediately, is stored in your browser only, and applies
to every Session.
