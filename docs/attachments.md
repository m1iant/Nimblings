# Session Attachments Design

This document describes the complete lifecycle of **Session attachments** in the Nimblings chat composer: when files are uploaded, where they are stored, why they are stored that way, how large files are cleaned up automatically while keeping the system resilient, how AI-side tools collaborate on them, and how Session attachments relate to Workspace Explorer uploads.

Related documents:
- Multimodal input classification, WebUI display boundaries, and model capability matrix: [Multimodal input design](multimodal-input-design.md).
- In-project file browsing, editing, and chunked upload mechanics: [Workspace Explorer design](workspace-explorer.md).

---

## 1. When Are Files Uploaded, Where Are They Stored, and Why?

When a user drags, pastes, or selects files via the paperclip button in the chat composer, there are two destinations:

1. **Send as a Session attachment (default)**: The file is sent to the AI along with the chat message. It is **not written to the project directory and does not clutter the Git repository**.
2. **Upload directly to the project directory**: The user explicitly selects a target project directory; the file is written directly to `<projectRoot>/...` (without storing a duplicate copy under `.nimblings/`). After upload completes, clicking `Insert path` inserts the project-relative path into the draft, and the AI sees the path once the message is sent.

For **Session attachments**, physical storage is strictly divided into 3 stages:

| Stage | Trigger | Physical storage path | Stored format | Lifecycle and cleanup |
|---|---|---|---|---|
| **1. Draft Staging** | File selected, dragged, or pasted **before clicking Send** | `~/.nimblings/workspaces/<ws_id>/input-uploads/<session_scope>/upload_<hex>.stage` (and `.stage.json`) | **Raw binary bytes** (never base64-encoded) | **Temporary**: deleted immediately after clicking Send and atomic promotion; unsent drafts expire automatically (default TTL 2 hours, bounded by per-Session staging quotas) |
| **2. Session Artifact** | User clicks Send; message is accepted and persisted by the server | `~/.nimblings/workspaces/<ws_id>/artifacts/<session_id>/<shard>/<artifact_id>.artifact` | **Raw binary bytes** (`storage_kind = "file"` enforced; never stored as a SQLite blob) | Small files persist with the Session (reclaimed when the Session is deleted); **large files (default >= 50 MiB) expire automatically after a configurable TTL (default 7 days)** |
| **3. Execution Scratch Copy** | AI needs to process an attachment with `shell.exec` / `search.grep` / Python / `ffmpeg` and exports it to `@scratch/` | Dedicated temporary directory for the current Turn or NodeRun (`$NIMBLINGS_SCRATCH_DIR`) | Independent verbatim copy with its real file extension | **Temporary**: automatically deleted by `ScratchDirectoryManager` after the Turn or NodeRun finishes (and background processes exit) |

### Why Store Files This Way?
- **Keep the user's project repository clean**: Dropping error screenshots or temporary log files into chat should not pollute the Git working tree.
- **Reliable across devices and `--remote` access**: The server cannot assume the user's local client paths remain readable; it must hold the complete bytes itself.
- **Immutable originals with zero re-encoding**: Raw binary bytes are preserved end to end (a PNG stays the exact PNG, a PDF stays the exact PDF). Images are base64-encoded in memory only at the moment a model API request is sent; exporting to the project copies bytes verbatim with an identical SHA-256 hash.
- **Keep large files out of SQLite**: Avoids database bloat and transaction lock contention, and lets large files be cleaned up independently by policy without compromising SQLite record integrity.
- **Read boundary for file tools**: Path-based `file.read` and `image.read` calls check both the requested path and symlink targets, blocking reads under `$NIMBLINGS_HOME`'s `workspaces/`, `locks/`, `credentials.json`, and `attachment-sweep-status.json`. Global and project skill files remain readable under normal file permissions. Models access published content in the current Session by attachment ID. Host trust boundaries for Full Auto Shell are governed by execution policy and OS permissions; file-tool checks do not constitute a shell sandbox.

### Session Upload and Download Protocol

All paths below are relative to `/sessions/:sessionId`. Draft and open Sessions share the same upload protocol, and upload tokens are valid only for submitting conversation input.

| Method | Path | Behavior |
|---|---|---|
| POST | `/input-images` | Uploads PNG, JPEG, or WebP. Optional URI-encoded `X-Input-Filename` preserves the original filename; invalid encoding returns `400` |
| POST | `/input-uploads` | Idempotently initializes an upload with `client_upload_id`, `filename`, `size_bytes`, and optional `mime`; returns `upload_id`, `offset`, and `chunk_bytes` |
| HEAD / GET | `/input-uploads/:uploadId` | Returns `Upload-Offset`, `Upload-Length`, and `Upload-State`; with `?digest=1`, returns the chunk-chained prefix SHA-256 (`Upload-Digest`) shared with Explorer for cross-reload resume verification |
| PATCH | `/input-uploads/:uploadId` | Appends up to 4 MiB at `Upload-Offset`; offset mismatch returns `409` and can be resynchronized via `HEAD` |
| POST | `/input-uploads/:uploadId/complete` | Verifies length and computes SHA-256, promotes `.part` to `.stage`, and returns the submission receipt; safe to retry idempotently |
| DELETE | `/input-uploads/:uploadId` | Cancels an incomplete upload or releases an unconsumed generic file stage; returns `409` while held by an in-flight submission |
| GET / HEAD | `/artifacts/:artifactId/content` | Supports `Range`. `HEAD` probes metadata and file presence only; full `GET` verifies SHA-256 asynchronously in chunks outside short SQLite transactions before streaming (up to 4 concurrent verifications). Published artifacts with missing bytes return `410`; attachments and images use `private, no-store` |
| GET | `/messages/:itemId/attachments.zip` | Streams all linked files and images on a message as a single STORE ZIP archive (O(1) open file descriptors; returns `404`/`410` for missing/expired artifacts and `500` on content mismatch) |

For generic files (including folders streamed client-side as `<folder>.zip` archives), the server allows up to 8 concurrent uploads per Session, while the browser schedules up to 3 concurrent uploads per scope and 4 concurrent uploads across all pools in a single tab (sharing transient-error retry, inactivity timeout, and adaptive sub-chunking with Explorer), with a combined cap of 64 items and 2 GiB across in-progress and staged files. Direct user attachment submission is allowed in Captain and Teammate conversations and rejected in Nimbling conversations (`nimbling_attachments_unsupported`), while Nimblings can still inspect published Session attachments via allowed tools. Both `.part` and `.stage` files are cleaned up automatically by a shared directory-level TTL timer. Cross-reload resume uses a random `client_upload_id`, a head/middle/tail 64 KiB fast-fingerprint candidate match, and parallel client/server verification of chunk-chained prefix digests, sharing the underlying transfer and digest modules with Explorer. Clicking to download a historical file card performs a lightweight `HEAD` probe first and degrades the card in place if the file has expired (`404`/`410`). When composer **Upload to project** encounters a name collision (`409`), it reuses the Explorer conflict protocol (**Auto-rename** / **Replace** / **Cancel** for files, **Auto-rename** / **Cancel** for folders). Images are budgeted separately at up to 20 staged images and 100 MiB.

---

## 2. Disk Space Governance and Large-File Automatic Cleanup

To prevent large files (videos, large PDFs, archives, binaries, etc.) from filling the user's disk over time, Nimblings combines **no duplicate copies for direct project uploads** with **configurable expiration for large Session attachments**:

### 2.1 Global Settings (`Settings -> Attachments`)

- `attachments.large_file_threshold_mb`: integer in `1-10240`, unit MiB, default `50`.
- `attachments.large_file_retention_days`: integer in `1-365`, unit days, default `7`.
- Tests can override the byte threshold and retention duration with positive-integer environment variables `NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES` and `NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS` (for example, 70 seconds). `GET /settings` returns the effective values. Invalid configuration or unknown keys cause cleanup to be skipped with diagnostics recorded.

### 2.2 Automatic Cleanup Trigger

After Launcher or AppServer starts, an asynchronous sweep scans `$NIMBLINGS_HOME/workspaces/<ws_id>/artifacts/` under the cross-process directory lock `locks/attachment-sweep.lock`. A summary is written to `attachment-sweep-status.json`; an empty sweep preserves the previous non-empty summary.

A file is eligible only when both `size >= threshold` (default `>= 50 MiB`) and `now - mtime >= ttl` hold, where `mtime` is measured from publication. The sweeper inspects each Session SQLite database read-only to verify the publication event, path, and size, and reclaims only user attachments, generated images, MCP images, and image-read snapshots. Files referenced by queued commands, unstarted Turns, or unapplied Steers are preserved. Symlinks, staging directories, internal recovery artifacts, and project files are never deleted, and conversation history and metadata remain intact.

### 2.3 UI Notices
- **Before sending**: When an attached Session file meets or exceeds the threshold, the composer shows an explicit notice (for example: `Attachments of 50 MiB or more are cleaned up on startup after 7 days. Use Upload to project to keep them long term.`).
- **In conversation history**:
  - Available generic attachments show filename, MIME type, size, and a download link;
  - Cleaned-up or missing attachments render in a muted degraded state (`Expired or unavailable`), disabling download without throwing frontend errors.

---

## 3. Resilience by Design: Missing Files Are Normal and Must Never Crash the System

In real-world use, `.artifact` files may disappear from disk at any time due to **large-file TTL cleanup**, **manual disk cleanup**, or **partial backup/migration**, while SQLite still holds the conversation record. Nimblings treats this as a **normal boundary condition**, never a fatal error:

| Flow | Expected behavior when backing bytes are missing |
|---|---|
| **Opening or refreshing a historical Session** | Loads all text and attachment metadata normally; when `/content` returns a structured `404`/`410`, the card renders a degraded placeholder UI |
| **Sending new messages in the same Session** | `prepareModelInputImages` catches missing image files instead of aborting the request; the wire layer skips binary encoding and injects `[Attachment id=... name="..." status=missing]`, allowing the new message to proceed |
| **AI calling `attachment.list`** | Lists all historical attachments normally, with real-time disk checks reported as `available: true \| false`, so the AI immediately sees which files are gone |
| **AI calling `attachment.export` / `image.read` / `file.read`** | Returns a structured, non-retryable `attachment_content_missing` error explaining that the file expired or is missing on disk, allowing the AI to ask the user to re-upload |
| **Replay and restart recovery** | Reopen and restart scans do not refuse to open a Session because non-critical attachment bytes are missing |

---

## 4. AI-Side Attachment Tool Contracts and Collaboration

The attachment tool surface adds only **2 new tools** and extends **2 existing read tools**, avoiding per-format specialized tools (no `pdf.read`, `video.read`, or `zip.read`).

### 4.1 Shared Security Gateway (Session-Level Content Allowlist)

All attachment tools (including `image.generate`) validate access through `resolveAccessibleArtifactSync(db, artifactId)`. An `artifact_id` is only an identifier, **never an unconditional read capability**:

- **Why Session-level rather than Conversation-level?**
  When Captain delegates to a **Teammate**, a **Nimbling / child agent (`agent.spawn`)**, or a **Graph `AINode`**, each runs in its own `conversation_id` without copying `artifact_links`, and `@scratch/` is strictly isolated per `turn:<id>` or `node_run:<id>`. A Session-level content allowlist lets collaborating agents read, inspect, and export attachments the user sent to Captain by `artifact_id`.
- **Exactly 3 classes of published content artifacts (having a unique `artifact.published` event) are permitted**:
  1. **Active user attachments** (`user_input_image`, `user_input_file`): bound to a `conversation_item` whose Turn has started (`started_at IS NOT NULL`) or whose Steer has been applied (has a `steer.applied` event). **Queued drafts not yet delivered are strictly blocked** so a running Turn cannot peek at future messages.
  2. **Completed tool/MCP content artifacts** (`tool.image.generated`, `mcp.tool.result.image`, `tool.image.read.snapshot`): belonging to an operation with `operation_status IN ('finished', 'crashed')`.
  3. **Published Graph node outputs** (`artifact_kind GLOB 'run.output/*'`): bound to a published `node_result_id`.
- **Strictly forbidden internal artifacts**: `model.provider.request`, `model.provider.response`, `model.provider.error`, `tool.result.normalized`, `tool.file.write.diff`, `tool.file.update.diff`, `ai_node_selected_captain_context`, `scenario_run`, and all other runtime or debug bundles.

### 4.2 Tool Reference

| Tool | Kind | Core arguments | Behavior and security boundaries |
|---|---|---|---|
| **`tool:attachment.export`** | New | `{ artifact_id, path, cwd?, create_dirs?: true, overwrite?: false }` | Atomically writes verbatim bytes to the destination (writes a `0600` temp file in the destination directory, verifies length and SHA-256, sets permissions, and `fsync`s; default non-overwrite uses `link(temp, dest)` and unlinks temp, while overwrite uses `rename`; destination is independent from the source with final `nlink === 1`; new project files get `0644`, overwrites preserve existing mode, managed files get `0600`).<br>• Project-relative `path`: goes through full `filePathPolicyFailure(write)` checks, blocks `.nimblings/` and path traversal, and does not overwrite existing files by default;<br>• `@scratch/...` or in-node `@run/out/...`: uses managed-directory write permissions (allowed to write `@scratch/` even when `files.write: []`), returning `@scratch/<rel>` and `"$NIMBLINGS_SCRATCH_DIR/<rel>"` for follow-up shell commands. |
| **`tool:attachment.list`** | New (read-only) | `{ query?, mime_prefix?, source?: "user" \| "generated" \| "all", conversation_id?, limit?, cursor? }` | Lists accessible published attachments in the current Session in reverse chronological order (excluding `tool.image.read.snapshot` noise by default), with fuzzy filename substring filtering and MIME prefix filtering. Returns `artifact_id`, `filename`, `artifact_kind`, `mime`, `size_bytes`, `sha256`, optional `conversation_id`, `created_at`, and `available` (disk presence). |
| **`tool:image.read`** | Extended (read-only) | `{ path?, cwd?, artifact_id? }` (`path` and `artifact_id` are strictly mutually exclusive) | With `artifact_id`, reads the image directly through the Session content gateway and supplies it to the vision model (bypassing workspace `files.read` path restrictions while still enforcing model `image_input` capability and image integrity). Enables re-inspecting images after context compaction, viewing `image.generate` outputs, and child-agent image review. |
| **`tool:file.read`** | Extended (read-only) | `{ path?, cwd?, artifact_id?, start_line?, start_byte?, ... }` (`path` and `artifact_id` are mutually exclusive) | With `artifact_id`, reads text attachments (`.log`, `.csv`, `.json`, `.md`, source code, etc.) using existing line/byte pagination and UTF-8 validation. For binary attachments, returns a clear error instructing the agent to export to `@scratch/` with `attachment.export` and process via shell tools. |

### 4.3 Working with `shell.exec`, `search.grep`, `search.glob`, and Finding Attachments

- **Processing attachments in Shell**: Call `attachment.export({ artifact_id, path: "@scratch/input.pdf" })`, then run Python / `pdftotext` / `ffmpeg` / `unzip` / OCR against `"$NIMBLINGS_SCRATCH_DIR/input.pdf"` via `shell.exec`, writing final outputs into the project directory. `@scratch/` is cleaned up automatically when the Turn ends.
- **Searching attachments with `search.grep` / `search.glob`**: Both tools natively support `cwd: "@scratch"` (see `src/tools/builtins/filesystemSearchTools.ts`). Export logs or extracted files to `@scratch/` and search them directly.
- **Three standard ways for an AI to locate an attachment**:
  1. Recently sent attachment -> read `artifact_id` directly from the wire label `[Attachment id=... name=...]`;
  2. After compaction, across conversations, or by partial filename -> call `attachment.list({ query: "...", mime_prefix: "..." })`;
  3. By text inside attachments -> call `file.read({ artifact_id })` for small text files, or export to `@scratch/` with `attachment.export` and search with `search.grep(cwd: "@scratch")` for large or multi-file sets.

---

## 5. Relationship to Workspace Explorer Uploads

Nimblings offers two complementary upload channels tailored to different user intents while sharing the same workspace security boundaries:

| Dimension | Chat Session Attachments | Workspace Explorer Upload | Composer "Upload to project" |
|---|---|---|---|
| **User intent** | "Show or send this to the AI for analysis or temporary processing without cluttering my project" | "Put files into the project directory for long-term editing and Git tracking" | "Drop a file into the project right from chat and ask the AI to use it immediately" |
| **Physical location** | `~/.nimblings/workspaces/<ws>/artifacts/<sid>/` | `<projectRoot>/<targetDir>/<name>` | `<projectRoot>/<targetDir>/<name>` (no copy under `.nimblings/`) |
| **Staging location** | `~/.nimblings/workspaces/<ws>/input-uploads/` (same filesystem as artifacts) | `<projectRoot>/.nimblings/tmp/file-uploads/` (same filesystem as project) | Reuses Explorer chunked upload pipeline (`/workspace/explorer/uploads`) |
| **Lifecycle** | Small files persist with the Session; large files (>= 50 MiB) expire after 7 days by default | Permanent project files managed by the user and Git | Permanent project files managed by the user and Git |
| **How AI accesses it** | By `artifact_id` via attachment tools (or exported to `@scratch/`) | Directly via project-relative path using file, search, and shell tools | Directly via project-relative path using file, search, and shell tools |
| **Cross-device / external drives** | `attachment.export` streams a copy into the target directory and publishes atomically, supporting cross-device targets | Explorer currently relies on same-filesystem `link()`; cross-mount subdirectories are not supported | Follows Explorer upload rules |
