# Workspace Explorer Design

This document describes the architecture, browsing and preview model, editing and file operations, resumable chunked upload system, known limits, and relationship to chat attachments for Nimblings' built-in standalone Workspace Explorer (`/ui?files=1`).

Related documents:
- Session attachment storage, manual deletion, and tool contracts: [Attachments design](attachments.md).
- Chat multimodal input and model capability boundaries: [Multimodal input design](multimodal-input-design.md).

---

## 1. Purpose and Entry Points

Workspace Explorer is a lightweight browser-based project file manager (a compact file sidebar, preview/editor pane, and upload panel) served at `/ui?files=1` (with direct file links at `/ui?files=1&file=<path>`). Users switch between Explorer and chat (`/ui?session=<sid>`) via the top navigation links.

**Confirmed deletions are permanent and irreversible.** Nimblings has no Trash or Recycle Bin. This applies to Explorer files and folders, Sessions, chat attachments and other artifacts, Graph Templates, and Workspace data deleted with `nimblings manage`.

Single and batch deletion accept an omitted or true `permanent` flag. A legacy request with `permanent: false` returns HTTP 400 (`trash_unsupported`). Successful deletions remove completed uploads for the deleted paths and their descendants.

Core capabilities:
- **Directory tree browsing**: Large-directory pagination, expand-and-reveal navigation, multi-select batch operations, and context menus (new file/folder, rename, copy, cut/paste, download, and permanent deletion).
- **Fast search**: Filename search (`search-files`) and full-text search (`search-text`) with case sensitivity, whole-word matching, RE2 regular expressions, include/exclude globs, `.gitignore`/`.ignore`/`.rgignore` filtering, and jump-to-line preview.
- **Online preview and lightweight editing**: Syntax-highlighted text preview, image preview, UTF-8 text editing, and optimistic-concurrency conflict protection (overwrite save, save as copy, or recreate).
- **Resumable chunked & folder ZIP uploads**: Single-file, multi-file, and directory (`webkitdirectory` / drag-and-drop) uploads, pause/resume, reload-safe prefix-digest resume, slow-network inactivity timeout & adaptive sub-chunking, collision handling (auto-rename or replace), and streaming ZIP archive downloads for folders or multi-select batches.

---

## 2. Backend and Frontend Architecture

### 2.1 Backend Modules (`src/server/http/`)

| File | Responsibility |
|---|---|
| `workspacePathPolicy.ts` | Core path security policy: `realpath` root anchoring, path traversal and control-character rejection, symlink blocking, blocking `$NIMBLINGS_HOME` and `<project>/.nimblings/tmp/file-uploads`, blocking active SQLite files (including `-wal`/`-shm`/`-journal`) and their hard-link aliases, per-directory write serialization (`serializeDirectories`), and optimistic version tokens (`fileVersion`: `dev:ino:size:mtimeMs:ctimeMs`). |
| `workspaceExplorerRoutes.ts` | Explorer HTTP route dispatch and same-origin enforcement (`Host` allowlist, `Sec-Fetch-Site: same-origin`, `X-Nimblings-Explorer: 1`, and `Origin` validation for non-GET requests; downloads use 60-second single-use tickets). |
| `workspaceExplorerOps.ts` | Move, copy, single delete and batch delete (`batch-delete`). |
| `workspaceExplorerEdit.ts` | Safe UTF-8 text saves (temp file + `fsync` + `rename` / `link`) with pre-write and post-write `expected_version` checks, returning current disk content on conflict for frontend diffing. |
| `workspaceExplorerSearch.ts` | Filename and full-text search using `RE2JS` to prevent regex backtracking DoS, with automatic `AbortController` cancellation when clients disconnect. |
| `workspaceUploadManager.ts` | Resumable chunked upload engine (init, `PATCH` offset append, `HEAD` status and prefix SHA-256 verification, `POST .../complete` atomic publish, `DELETE` cancel, and periodic cleanup). |
| `workspaceFileRoutes.ts` | Streaming file downloads and HTTP `Range` responses. |

### 2.2 Frontend Modules (`src/webUI/files/`)

| File | Responsibility |
|---|---|
| `workspaceFilesPage.tsx` | Top-level page layout, resizable sidebar, URL synchronization, and leave guards (`ChatLink`) for unsaved edits or active uploads. |
| `workspaceTree.tsx` | Lazy-loaded paginated directory tree, internal drag-and-drop move, external drag-and-drop upload, multi-select, and Shift-range selection. |
| `filePreview.ts` + `workspaceCodeEditor.tsx` + `workspaceDiffViewer.tsx` | Tiered preview loader (byte-budget truncation and line seeking `seekLine`), lightweight editor, and conflict diff viewer. |
| `workspaceSearch.tsx` | Filename and full-text search panel. |
| `uploadClient.ts` + `uploadQueue.ts` + `workspaceUploadPanel.tsx` | Chunked upload client, queue state machine, `sessionStorage` resume tracking, and floating upload progress panel. |

---

## 3. File Browsing and Preview Design

### 3.1 Large-Directory Pagination (Dual-Mode Cursor)
- For directories with **<= 5,000** entries (`SCAN_LIMIT`), `GET /workspace/explorer/tree` reads and sorts all entries deterministically (folders first, natural sort) before paginating.
- For directories exceeding 5,000 entries, it automatically switches to a **streaming `opendir` cursor** to avoid loading the entire listing into memory at once.
- Per-page `limit` ranges from 1 to 1000 (default 500). Cursors expire after 60 seconds with a global cap of 32 active cursors; if directory `mtimeMs` changes during pagination, `409 directory_changed` prompts a refresh.

### 3.2 Tiered Preview Protection (Preventing Browser Lockups)
`src/webUI/files/filePreview.ts` enforces strict client-side read budgets (canceling the stream reader even if an intermediate proxy ignores `Range`):
- **UTF-8 text**: Preview and online editing cap is **2 MiB**.
  - Normal mode: <= 300 KiB, <= 5,000 lines, and max line length <= 10,000 characters;
  - Lightweight mode (degraded highlighting): > 300 KiB, > 5,000 lines, or max line length > 10,000 characters;
  - Large-text read-only truncated mode: > 2 MiB, > 20,000 lines, or max line length > 20,000 characters; jumping to a full-text search hit beyond 2 MiB streams through `seekLine` to capture a window around the target line.
- **Raster images**: Supports `png / jpg / jpeg / gif / webp / avif / ico / bmp` up to **10 MiB**. **Direct inline SVG DOM injection is forbidden** to prevent XSS (`.svg` files are viewed as text source, rasterized off-DOM through a detached `Image` and `<canvas>` into a PNG `blob:` URL for rendered preview, or downloaded).
- **Binary / media**: Files containing NUL bytes or invalid UTF-8, as well as `audio/*`, `video/*`, `font/*`, `application/pdf`, `application/wasm`, `bun.lockb`, etc., prompt for download or media preview.

---

## 4. Upload System Design

Explorer implements a TUS-like **resumable chunked upload protocol** (`/workspace/explorer/uploads`):

1. **Initialize (`POST /workspace/explorer/uploads`)**: Validates target directory and filename, allocates an `upload_id`, checks active slot and total byte quotas, and creates `0o600` `.part` and `.json` metadata files under `<projectRoot>/.nimblings/tmp/file-uploads/`. Passing `client_upload_id` makes initialization idempotent.
2. **Append chunks (`PATCH /workspace/explorer/uploads/:id`)**: Default chunk size is **4 MiB** with `Upload-Offset`. The server verifies `dev/ino/nlink === 1` before appending sequentially; an offset mismatch returns `409 offset_mismatch` with the authoritative offset so the client resynchronizes. Transient network errors and 5xx responses retry up to 3 times with exponential backoff.
3. **Resume and integrity verification (`HEAD /workspace/explorer/uploads/:id?digest=1`)**:
   - Incomplete uploads are recorded in browser `sessionStorage`. After a page reload, the client queries the server offset, asks the user to re-select the local file, and verifies the already-uploaded prefix using chunk-chained **SHA-256** digests before resuming.
4. **Atomic publish (`POST /workspace/explorer/uploads/:id/complete`)**:
   - Publishes `.part` atomically into the project target path using same-filesystem POSIX `link()` (or version-checked `rename` in `replace` mode);
   - Supports `create` (reports collisions so the user can choose), `auto-rename` (appends `(1)` etc. while staying within 255 UTF-8 bytes), and `replace` (checks `expected_target_version` to avoid clobbering concurrent edits).
5. **Single-instance ownership and cleanup**:
   - `owner.lock` (storing `pid` and `token`) prevents two Nimblings instances from concurrently mutating the same project upload staging directory;
   - Startup recovery sweeps orphan files, and a 60-second background timer expires stale tasks (incomplete TTL **24 hours**, completed receipt TTL **10 minutes**).

---

## 5. Known Limitations and Hard Limits

The table below reflects the actual limits enforced by the current implementation:

| Category | Current limitation / cap | Code location and impact |
|---|---|---|
| **1. Folder upload & archive extraction limits** | Directories upload as streaming STORE ZIP (`kind: "folder-zip"`, ZIP64-capable) and extract into private `0700` staging before atomic directory publish (`create` / `auto-rename` / `cancel`); symlinks and protected paths (`.nimblings/`, active SQLite DBs) are skipped or rejected | `folderSelection.ts`, `workspaceArchiveExtract.ts`, `workspaceDirectoryPublish.ts` |
| **2. Active upload slots and total quota** | Server enforces `maxActiveUploads = 8` and `maxTotalBytes = 2 GiB` (sum of incomplete tasks and quarantined bytes); exceeding either triggers `upload_quota_exceeded` and leaves queued tasks `waiting` | `workspaceUploadManager.ts`, `uploadQueue.ts` |
| **3. Frontend upload concurrency budgets** | Explorer's own `uploadQueue.ts` runs 1 `active` Explorer task at a time; across Explorer and chat attachments in a single browser tab, `chunkedUploadTransfer.ts` caps global concurrent upload requests at **4** (and per scope at **3**) to keep SSE and UI responsive | `uploadQueue.ts`, `chunkedUploadTransfer.ts` |
| **4. Cross-device / cross-mount publish failure** | Publish requires the destination directory and `<projectRoot>/.nimblings/tmp/file-uploads` to reside on the same filesystem (`dev`); mounted sub-partitions fail with `cross_device_upload_unsupported` | `workspaceUploadManager.ts`, `workspaceDirectoryPublish.ts` |
| **5. Launcher reverse-proxy request buffering and size limits** | `appServerForward.ts` caps chunked `PATCH` requests for Explorer and Session attachments at **5 MiB**, `POST /sessions/:id/input-images` at **24 MiB**, and general routes at **16 MiB**; uploads buffer one chunk per request while attachment and ZIP archive downloads stream directly without full buffering | `src/launcher/appServerForward.ts` |
| **6. No live filesystem watch** | External IDE or shell edits do not push updates to the file tree or active preview; users must refresh or revisit the folder | `workspaceFilesPage.tsx` |
| **7. Preview, edit, and operation caps** | Text preview/edit cap: **2 MiB**; image preview cap: **10 MiB**; full-text search per-file cap: **2 MiB** and 20 matches per file; directory copy cap: **2,000 items / 256 MiB** (skipping symlinks); `batch-delete` body cap: **128 KiB** | `filePreview.ts`, `workspaceExplorerEdit.ts`, `workspaceExplorerSearch.ts`, `workspaceExplorerOps.ts` |
| **8. Page navigation interrupts active uploads** | The upload queue lives in the Explorer browser context; navigating away from `/ui?files=1` aborts active requests (`ChatLink` warns and offers opening chat in a new tab) | `workspaceFilesPage.tsx:65-88` |

---

## 6. Comparison and Coordination with Chat Attachments

Project uploads use `/workspace/explorer/uploads` from the Files page. Session file chunked uploads use `/sessions/:sessionId/input-uploads`, and downloads use `/sessions/:sessionId/artifacts/:artifactId/content`. Both endpoints maintain separate target directories, tokens, and quotas; see [Session Upload and Download Protocol](attachments.md#session-upload-and-download-protocol).

| Dimension | Workspace Explorer Upload (Files) | Composer "Session Attachment" |
|---|---|---|
| **Primary goal** | Manage project assets directly | Show screenshots/files/folders to the AI in chat without cluttering the project |
| **Storage location** | `<projectRoot>/...` | `~/.nimblings/workspaces/<ws>/artifacts/<sid>/` |
| **Protocol and size policy** | 4 MiB chunks, resumable, up to 2 GiB quota | Direct small-image upload / streaming chunked upload for generic files and folders |
| **Name collision handling** | Full interactive resolution (Auto-rename / Replace / version lock) | Every attachment gets a unique `artifact_id`; collisions never occur |
| **How AI sees it** | User mentions the path; AI uses `file.read` / `search.grep` / `shell.exec` | Wire layer injects `[Attachment id=...]`; AI uses `attachment.*` / `image.read` / `file.read` |
| **Interaction with queue editing** | Writes directly to project disk, independent of the message queue | Draft attachments enter the pending queue (`queue.item.edit` can retain, add, or remove parts) and stay hidden from running Turns until delivered |

Nimblings keeps Session attachments until you delete them. Startup never removes published attachments. The Workspace start page shows a reminder when any artifact is older than 20 days or when `2 × total artifact size > free disk space`. Review and delete files in **Workspace Storage Manager**, **Files**, or `nimblings manage`.
