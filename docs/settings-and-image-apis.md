# Settings and image APIs

The technical contract of configuration, model selection, skills, MCP servers and image generation. The user-facing description is in [settings](user/settings.md).

## Visual settings

Open **Settings** at the bottom of the workspace sidebar, or from Session history.
The page provides searchable Models & providers, Image generation, Skills,
Runtime and MCP servers sections. Global and Project drafts are separate; switching scopes keeps
unsaved edits. Save writes only the selected scope. Inherit removes a Project
override rather than copying the current Global value. Reset removes a Global value.
Project controls default to **Inherit from Global**, with the resolved inherited
value shown underneath. Choose **Override in Project** to edit an explicit value.
Saved Global changes update inherited displays; unsaved Global drafts remain
separate. Background/refocus reads update inheritance without discarding drafts.

Applicable controls use the compact
**Inherit (resolved value)** label directly in each applicable control, including
Teammate Model/Effort and Settings, for example `Inherit (X High)`.
Teammate values reflect the active Default agent runtime. Settings may preview
saved inheritance before Apply, with the existing saved/not-applied status still
visible. Never copy an inherited value into an override merely to display it.
Secrets show presence/status only. Teammate creation generates its stable ID,
enforces a unique Name within the Workspace registry, and labels role instructions
**Prompt**. Description explains the role and may also help the AI discover it.

- Global: `~/.nimblings/config.json` (or `$NIMBLINGS_HOME/config.json`), non-secret defaults.
- Project shared: `<workspace>/.nimblings/project.json` (team-shareable, non-secret overrides; or the launcher's explicit config path).
- Project local: `<workspace>/.nimblings/project.local.json` (gitignored personal overrides, non-secret).
- Credentials: `~/.nimblings/credentials.json` (or `$NIMBLINGS_HOME/credentials.json`, mode `0600`), storing all global and per-project API keys/secrets; plaintext secrets are rejected in config files.
- `NIMBLINGS_HOME` redirects the entire user-level Nimblings home directory
  (config, credentials, global skills, and workspace storage), reflected in the
  displayed file path. It does not change the project path.
- Authored values merge in order Global → Project shared → Project local; objects merge recursively,
  lists replace. Existing runtime default/validation rules then resolve the result.
- Model defaults are resolved at read/runtime boundaries. Saving one Project
  model field writes only that override, leaving provider/model/effort siblings
  free to inherit later Global changes. Explicit legacy provider configurations
  retain their existing authentication behavior.
- The UI exposes supported fields; other existing file content is preserved.
  API Keys can be entered directly and are saved in `$NIMBLINGS_HOME/credentials.json`
  with owner-only permissions (`0600`), never inside `<workspace>/.nimblings/`. Reads return presence/status, never the saved value.
  Codex login remains available; old environment-variable references still work.
  Optional provider fallback/environment fields are under collapsed Provider defaults.
- Saves validate the result, detect stale file revisions, and atomically replace
  the selected file. Malformed files are retained and must be corrected before saving.
- **Save** writes edits for the selected scope. **Apply** activates saved Global
  and Project settings in this running host; resolve all unsaved scopes first.
  The header distinguishes unsaved, saved/not applied, applying, and applied.
- Apply rebuilds idle runtime contexts on the same listener and databases. Active
  or queued work remains untouched and blocks Apply with an explanatory message.
  Failed or stale Apply keeps the pending state. Host restart also loads saved
  settings; other running project hosts apply their settings separately.

### Model selection and visible agent configuration

Model fields offer presets (listed in `src/core/limits/modelOptions.ts`) and a
**Custom model** input. Presets are shortcuts, not an account availability
check. Unknown IDs remain editable and are saved verbatim after whitespace
trimming. Reasoning effort uses the runtime's choices; Teammate overrides also
offer Inherit. A fresh configuration uses the default model defined in
`src/config/modelRuntimeConfig.ts`.

| Settings role | Applies to | Stored model slot |
|---|---|---|
| Default agent | Captain, ordinary Agents, inherited Teammate settings, the one request that names a new Session (always `low` effort on OpenAI) | `captain_graph_generator` |
| Default AINode | AINodes without an assigned Teammate | `flow_runtime` |
| Nimbling agent | Temporary Nimbling Agents | `nimbling_agent` |

Each role has provider/model/effort controls. Where the launcher reports a
separate model for AINodes, it labels it Default AINode. Teammate model and effort overrides
use the Default agent provider in both delegated and bound AINode execution.
Legacy provider defaults remain fallbacks. Explicit embedding/fake/Replay model
injection continues to cover Nimblings, avoiding an accidental real-provider selection.

The sidebar and agent headings show the server's current resolved model and
effort. These labels describe configuration for future calls, not prior ModelCall
facts. Global/Project saves take effect after Apply or host restart. Teammate overrides apply
through the existing runtime policy. Provider default, unavailable adapter effort,
and unavailable Teammate definitions are kept distinct.

### Default skill folders

Global `~/.nimblings/skills`, Project `<workspace>/.nimblings/skills`, and gitignored personal Project-local `<workspace>/.nimblings/skills.local` are enabled
by default. Settings displays their resolved absolute paths.
Each auto-discovered folder has its own toggle (`project_skills` covers both `.nimblings/skills.local` and `.nimblings/skills`); absent default folders are quiet.
Additional project-relative folders are optional, with explicit roots first,
Project-local `.nimblings/skills.local` before Project `.nimblings/skills`, then optional `.agents/skills`, then Global `~/.nimblings/skills`, and duplicate paths removed.
Legacy `.agents/skills` remains an optional compatibility root, disabled by default.
Global config-file overrides do not relocate skills; embedding/tests may inject
`skillUserHome` independently so fixtures never discover the user's real skills.

## MCP servers

Settings > MCP servers edits named connections as form fields. Use **Add Godot**
for the official stdio command, or **Add server** for another local command or
Streamable HTTP URL. Enter command arguments one per line. Environment variables,
HTTP headers and tool allow/block lists are under the advanced disclosure.
Global/Project use the same Save/Apply controls; the Project server list inherits
Global until explicitly overridden. An explicit empty list disables inherited
servers. Editing Global never overwrites an explicit Project server list.

Configuration stores a `mcp.servers` array. Each server has a unique `server_id`,
optional `display_name`/`enabled`, and a `transport` with either `kind: stdio`
(`command`, `args`, `cwd`, `env`) or `kind: streamable_http` (`url`, `headers`).
Relative working directories resolve against the current Workspace. Environment
and header values are masked on read; saved values remain when an unrelated
field changes. Copying to another scope requires entering credentials again.

The connection panel shows the running host's actual server state and enabled
tool count. Save writes configuration; Apply connects it when all Sessions are
idle. **Reconnect** retries a saved/applied server without requiring a config edit.
One connection per Workspace/server is shared by its Sessions, with per-Session
call ownership and cancellation. Normal shutdown closes those connections.

Godot requires the official addon installed and enabled in the open project.
The Node MCP command is `npx -y @satelliteoflove/godot-mcp`; the editor addon
normally listens on a loopback port. No separate API key is required for that
local bridge. The addon can capture the editor's 2D/3D viewport and a running
game; it does not capture the entire desktop.
[Official installation](https://github.com/satelliteoflove/godot-mcp/blob/main/INSTALL.md).

Godot integration uses the MCP server and the engine's own APIs, not desktop
mouse automation: Nimblings sends MCP over stdio to the local server, which talks
to the Godot addon over a loopback WebSocket. Run, stop and captures use engine
and editor APIs; input tests inject engine input events. A successful capture
call does not by itself prove fresh pixels: an editor viewport that is hidden
or not yet drawn can return a blank or stale image. Nimblings displays the pixels
it actually received.

Valid PNG/JPEG/WebP MCP results are stored as real image artifacts, shown below
their Conversation tool row and in operation details. The next compatible
OpenAI/Anthropic request receives the image under its originating tool result.
The result remains a tool observation; it does not create an extra user message.
Image-incompatible model selections fail explicitly instead of claiming to see
pixels. 

## Are image APIs interchangeable?

**No.** A service compatible with OpenAI text/chat requests need not implement
OpenAI's image endpoints. Authentication, generation/edit routes, reference-image
encoding, optional parameters and result formats must all match.

| Service | Current documented image interface | Direct replacement for this tool? |
|---|---|---|
| OpenAI | Image API `/v1/images/generations`, `/v1/images/edits`; alternatively an image-generation tool inside Responses | The Images protocol is implemented. The Responses tool is a different request/result contract. |
| Google Gemini / Nano Banana | `models.generateContent`, image data returned in content parts | Requires a Gemini adapter. |
| Black Forest Labs / FLUX | Model-specific endpoint, `x-key` authentication, returned `polling_url`, then result URL | Requires asynchronous-job and result-download handling. |
| OpenRouter | Dedicated `/api/v1/images`, prompt/reference fields and base64 results | Requires an adapter; a similar base64 result does not make its endpoint/request identical. |

Official sources checked: [OpenAI image generation](https://developers.openai.com/api/docs/guides/image-generation),
[Gemini image generation](https://ai.google.dev/gemini-api/docs/image-generation),
[BFL generation and polling](https://docs.bfl.ai/quick_start/generating_images),
[OpenRouter Image API](https://openrouter.ai/docs/guides/overview/multimodal/image-generation).
These are representative APIs, not an exhaustive vendor catalog. Google's current
[Imagen page](https://ai.google.dev/gemini-api/docs/imagen) says Imagen has shut
down in the Gemini API and directs new use to Nano Banana; old Imagen examples
should not be treated as current Gemini API support.

## Nimblings implementation boundary

`tool:image.generate` currently uses `createConfiguredOpenAiImageBackend`.
The tool keeps the existing default image model `gpt-image-2`; settings can change
the model identifier, enable/disable the capability, and configure an Images API
base URL. Model availability still depends on the selected endpoint/account.

API-key mode sends Bearer authentication, JSON generation requests, and multipart
edits (`image[]`). The tool requests `background`, `quality` and `size` as `auto`,
accepts up to five explicit Workspace, managed-path (`@scratch/`, `@run/in/`, `@run/out/`), or Session Artifact references, and requires
the first `data[].b64_json` result to contain PNG bytes. An endpoint returning only
a URL, JPEG, a content-part response or a polling job is not compatible. Every
generated image is stored as an immutable Session Artifact; optional `output_path`
also writes a copy of the PNG to a new Workspace path outside `.nimblings/`, or under `@scratch/` or `@run/out/`.

Codex login uses its separate existing backend and JSON edit contract. Custom
image base URLs require API-key mode; Codex credentials are never routed to them.
The current runtime also requires an OpenAI configuration selected by Captain or
AINode or Nimbling. Replay/live-provider-disabled restrictions remain in force.

The settings page provides truthful compatibility guidance. It does not advertise
Google, BFL or OpenRouter adapters as implemented and saving an endpoint is not a
claim that it has passed a live image-generation test.
