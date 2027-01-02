# AI Multimodal Input Design

This document explains how Nimblings handles multimodal content in user input and tool outputs (images today, with planned expansion to arbitrary files, video, and audio). It covers input classification, WebUI rendering boundaries, model and execution-mode capability matrices, backward compatibility, and the future roadmap.

Related documents:
- Session attachment storage, cleanup policy, resilience, and tool contracts: [Attachments design](attachments.md).
- In-project file browsing, preview, and chunked upload mechanics: [Workspace Explorer design](workspace-explorer.md).
- Model configuration, MCP screenshots, and image-generation backend contracts: [Settings and image APIs](settings-and-image-apis.md).

---

## 1. Core Design Principle: Separate Native Modalities from Non-Native Files

Nimblings intentionally **does not** build an inline workspace `@` file-mention editor, nor does it force binary payloads like PDFs, archives, or logs into model API request bodies. Instead, all non-plain-text inputs fall into two clear categories:

| Category | Representative formats | Conversational mental model | Sent to the AI model as |
|---|---|---|---|
| **Natively supported modalities** | Today: `image/png`, `image/jpeg`, `image/webp`<br>Future: video, audio | First-class message content embedded inline alongside text (Ordered Parts) | **Native multimodal block** (e.g., `input_image` / Anthropic base64 `image`) + **adjacent deterministic short label** (`artifact_id`, filename, MIME, size, dimensions) |
| **Non-native files** | PDF, logs, CSV, Markdown, source code, Office docs, ZIP, large binaries, and currently non-native audio/video | **File objects** handed to the AI for processing (either uploaded directly into the project directory or stored as Session attachments) | **Plain-text identity label only** (`[Attachment id=... name=... mime=... size=...]` or project-relative path); raw binary bytes are **never** stuffed into model API request bodies |

### Why Separate Them?
1. **Consistent behavior across providers**: OpenAI Responses API, Anthropic Messages API, and compatible gateways all handle images maturely, whereas wire formats and size limits for PDF, audio, and video vary widely (for example, Anthropic's 32 MB / 32,000,000-byte per-request limit). Representing non-native files as identity labels and letting tools read or materialize them to `@scratch/` works reliably across every model and gateway.
2. **Prevent context and payload blowups**: Encoding a 20 MB log or 80 MB video into a request body immediately hits `413` or exhausts the token budget. An identity label costs ~24 tokens and lets the AI read only the slices it needs.
3. **Keep the composer simple**: Images (and future video) stay inline as ordered blocks; generic files appear as compact attachment cards or upload directly to the project without pulling a file tree or complex `@`-mention rich text editor into chat.

---

## 2. WebUI Display Boundaries: What Renders Inline and What Does Not

| Content type | Composer (before sending) | Conversation history (after sending) | Deleted or missing content |
|---|---|---|---|
| **Natively supported images** (PNG / JPEG / WebP) | Inline thumbnail previews in insertion order with filename, remove/retry controls, and retention notice if large | Inline image display with click-to-zoom full preview and original download | User deletion shows **Deleted**. Otherwise missing content shows **Expired or unavailable**. |
| **Non-native file attachments** (PDF / TXT / LOG / CSV / ZIP / video / binary, etc.) | Compact file card (filename, MIME, size) plus manual deletion notice when at or above threshold | Read-only file card (filename, MIME, size, download link; messages with multiple attachments offer `Download all (.zip)`) | The card keeps the filename and shows **Deleted** or **Expired or unavailable**. |
| **Tool-produced images** (`image.read` / `image.generate` / MCP screenshots) | N/A | Attached under the corresponding tool row as a thumbnail with full-size preview | Uses the same degraded placeholder without blocking history inspection |
| **Future native video / audio** | Same as images: inline player thumbnail card embedded in the ordered text stream | Inline `<video>` / `<audio>` player with playback and fullscreen support | Same degraded placeholder card as images |

Security constraint (same-origin XSS prevention):
- When serving `/sessions/:sessionId/artifacts/:artifactId/content`, any file that is not a safe raster image (such as `.html`, `.svg`, `.xml`, `.js`, `.pdf`, or anything other than PNG/JPEG/WebP) must be served with `Content-Disposition: attachment` and `x-content-type-options: nosniff` — **inline rendering is strictly forbidden** (see `src/server/http/artifactContentResponse.ts`).

---

## 3. Model, Provider, and Execution-Mode Capability Matrix

Multimodal support depends simultaneously on the **underlying model definition**, the **provider wire adapter**, and **Nimblings' internal execution mode** — being able to attach an image in the UI does not mean every model or agent mode receives pixels.

### 3.1 Model and Provider Capabilities

Nimblings determines vision-input support uniformly via `resolveModelLimits(selection).image_input` (defined in `src/core/limits/modelLimits.ts`):

| Model / provider source | Default `image_input` | Override | Payload and image budgets |
|---|---|---|---|
| **Built-in OpenAI reasoning series** (`gpt-5*`, `gpt-5.5*`, `gpt-5.6*`, `gpt-6*`) | `true` | `models.limits.<model_id>.image_input` | OpenAI wire limit 512 MB (512,000,000 bytes); up to 5 images per user message, 128 images per historical request (`MAX_REQUEST_IMAGES`), plus decoded pixel/byte budget |
| **Built-in Anthropic series** (`claude-sonnet-4-6`, `claude-opus-5*`, `claude-sonnet-5*`, `claude-haiku-5-5`, `claude-fable-5-2`) | `true` | `models.limits.<model_id>.image_input` | Anthropic wire limit 32 MB (32,000,000 bytes); merges adjacent same-role messages for strict gateway compatibility |
| **Codex account dynamic catalog** (`codexModelCatalog.ts`) | Derived from `input_modalities.includes("image")` | `models.limits.<model_id>.image_input` | Follows OpenAI adapter budgets |
| **Dynamic discovery endpoints** (`providerModelDiscovery.ts`) | Anthropic `capabilities.image_input.supported` or compatible endpoint `supports_vision` | `models.limits.<model_id>.image_input` | Follows the corresponding adapter budgets |
| **Unknown / custom model IDs** (`UNKNOWN_MODEL_LIMITS`) | **Conservative default `false`** | Explicitly set `models.limits.<model_id>.image_input = true` in Settings | Native image pixels are not sent until enabled |

### 3.2 Behavior When a Model Does Not Support Images (`image_input = false`)

- **Native image pixels**:
  - `input_image` pixel blocks cannot be sent to the model; calling `image.read` returns an explicit `image_input_unsupported` error so the model can inform the user or suggest switching to a vision-capable model.
  - **Important distinction**: For **non-native file attachments** (PDFs, logs, CSVs, archives) and **export/script workflows**, because the wire layer sends plain-text `[Attachment ...]` labels, **text-only models can still use `attachment.list`, `attachment.export`, `file.read({ artifact_id })`, and `shell.exec` on all attachments (including exporting image attachments into the project or processing them with Python/OCR scripts)**.
- **Per-message input validation limits** (`src/core/contracts/conversationInput.ts`):
  - Native images: <= 20 MiB per image, up to 5 images and <= 50 MiB total per message, max dimension <= 8192 px, total pixels <= 32,000,000;
  - Generic files use the separate `/sessions/:sessionId/input-uploads` chunked protocol.

Nimblings keeps Session attachments until you delete them. Startup never removes published attachments. The Workspace start page shows a reminder when any artifact is older than 20 days or when `2 × total artifact size > free disk space`. Review and delete files in **Workspace Storage Manager**, **Files**, or `nimblings manage`.

**Confirmed deletions are permanent and irreversible.** Nimblings has no Trash or Recycle Bin. This applies to Explorer files and folders, Sessions, chat attachments and other artifacts, Graph Templates, and Workspace data deleted with `nimblings manage`.

### 3.3 Multimodal Capabilities Across Agent and Execution Modes

| Execution mode | Receives user message native images directly? | Can read/export/process Session attachments via tools? | Key mechanism |
|---|---|---|---|
| **Captain (main conversation)** | Yes (raw user message is in Captain's conversation) | Yes (`attachment.list`, `attachment.export`, `image.read`, `file.read`) | Captain directly receives user attachments and can recover historical IDs after compaction via `attachment.list` |
| **Teammate (named persistent assistant)** | Yes in its own direct chat; no when delegated from Captain (delegated task receives text only) | **Yes** (via Session-level content allowlist) | Direct Teammate chat supports attachments; on delegation Captain passes `artifact_id` or the Teammate discovers it via `attachment.list`, then uses `image.read` / `file.read` / `attachment.export` |
| **Nimbling / child agent (`agent.spawn`)** | No (direct attachment submission to Nimbling conversations is blocked on both frontend and backend) | **Yes** (via Session-level content allowlist) | Same tool access as above; because `@scratch/` is strictly isolated per `turn:<id>`, parent and child pass `artifact_id` rather than sharing `@scratch/` paths |
| **Graph `AINode` (including `fork_captain` mode)** | No (node uses an independent conversation; forked context is text summary) | **Yes** (via Session-level content allowlist) | Captain passes `artifact_id` through `graph.run` `initial_variables`; nodes can export to `@scratch/` or `@run/out/` for downstream nodes |
| **Restricted agent with Shell but no workspace write** (`files.write: []` + `shell.enabled: true`) | Depends on role | **Yes** (can export to `@scratch/`, blocked from writing project paths) | `attachment.export` is not hidden statically when `files.write` is empty; project-path writes remain strictly blocked |
| **Read-only agent** (`tools.mutating: "deny"`) | Depends on role | Read-only inspection (`attachment.list`, `image.read`, `file.read`) | Cannot invoke `attachment.export` or `shell.exec` |

---

## 4. Wire-Layer Label Injection and Replay Normalization

To give the AI reliable attachment identity without breaking Nimblings' strict record/replay hashing, label injection is strictly layered:

1. **Storage and `ModelRequest` stay purely structured**:
   - `conversation_items.json_body` stores structured `StoredImageInputPart` (with optional `filename?: string`) and `StoredFileInputPart`.
   - `ModelRequest` produced by `buildCaptainModelRequest` **does not** splice dynamic `artifact_<32hex>` IDs into plain text. `RecordedProviderAdapter` normalizes only `artifact_id` / `source_item_id` on structured parts to `<generated>` (preserving `markModelRequestForRecordingNormalization` immutability checks).
2. **Labels are expanded only at the final provider wire-serialization layer (`src/model/providers/http/inputItemPayloads.ts`)**:
   - User image part -> emits deterministic text block `[Attachment id=... name="..." mime=... size=... dimensions=WxH]` immediately before the native image block;
   - User non-image file part -> emits only deterministic text block `[Attachment id=... name="..." mime=... size=...]` (with `status=missing` when swept or absent);
   - Tool result images (`tool_result.images`, including MCP screenshots and `image.read`) -> also attach `[Attachment id=... mime=... size=... dimensions=WxH]`, ensuring tool screenshots never lose their `artifact_id`.
3. **Prompt-injection-safe filename escaping**:
   - Before persistence, filenames are reduced to `basename`, stripped of control and bidi-override characters, and truncated cleanly to 255 UTF-8 bytes (preserving extensions). Wire labels always escape filenames with `JSON.stringify(filename)` so filenames cannot forge `]` label delimiters.
4. **Token budget alignment**:
   - `requestContextBudget.ts` accounts for a fixed label token overhead per attachment (~24 tokens); non-image attachments never estimate tokens from raw file bytes.

---

## 5. Backward Compatibility and Graceful Degradation

1. **100% compatible with existing Session DBs**:
   - `StoredImageInputPart.filename` is optional; historical items without `filename` deserialize cleanly without raising `CONVERSATION_INPUT_INVALID`.
   - Neither the SQLite `artifacts` schema nor the fixed key set of `artifact.published` event payloads (`"artifact_kind,size_bytes"`) is changed.
2. **Missing disk files never break a Session**:
   - When `prepareModelInputImages` encounters an image whose `.artifact` file is missing or swept, it degrades to `[Attachment id=... name="..." mime=... size=... status=missing]`, skips binary encoding and pixel budget, counts only label overhead, and lets the rest of the conversation proceed normally.
3. **Recoverable after Context Compaction**:
   - Even after compaction summarizes earlier raw messages, historical attachment metadata remains in the Session DB, and the AI can always call `attachment.list` to recover IDs and use `image.read` / `file.read` / `attachment.export`.

---

## 6. Future Roadmap (Video, Audio, and Additional Native Modalities)

When models and providers natively support video or audio inputs, this design extends incrementally without architectural rewrites:

1. **Promote modality parts in `conversationInput.ts`**: Elevate `video/*` or `audio/*` from `file` to native `video` / `audio` parts (retaining `artifact_id`, `filename`, `mime`, `size_bytes`, and duration/resolution metadata).
2. **WebUI rendering**: Support inline `<video>` / `<audio>` playback and expand controls in `orderedInputContent.tsx` and `orderedInputEditor.tsx`, just like images.
3. **Capability gating**: Add `video_input?: boolean` / `audio_input?: boolean` flags in `modelLimits.ts` so native media blocks are sent only to supporting models, while other models fall back automatically to plain-text `[Attachment ...]` labels and can still process files via `attachment.export` to `@scratch/` + `ffmpeg`.
4. **Zero changes to storage, cleanup, or tools**: The Session Artifact Store, manual attachment deletion, `attachment.export`, and `attachment.list` require no changes.
