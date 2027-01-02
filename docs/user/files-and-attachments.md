# Browse files and share attachments

Nimblings lets you inspect, edit and upload files in your local Workspace from
the browser, and share images or arbitrary files directly inside a conversation.

## Workspace Files explorer

Select **Files** in the top-left sidebar header to open the Workspace file
browser in a separate tab. You can switch back to your Session at any time
through **Chat** in the explorer toolbar.

[![Workspace Files highlights Upload and new-item actions, Files/Search/Select controls, the project tree and viewer actions including Edit, Copy path and Download.](../images/workspace-files.png)](../images/workspace-files.png)

- **Browse and preview.** Expand folders in the **Project tree** to open files.
  Source code and text files render with syntax highlighting; Markdown, images,
  audio, video and PDFs preview directly in the viewer.
- **Edit with conflict protection.** Select **Edit** on a text file to modify
  it in the browser, review changes, or resolve concurrent disk edits before
  saving.
- **Search filenames and content.** Switch to **Search** to locate files by
  name or search text across the Workspace with case, whole-word and regex
  options.
- **Drag-and-drop chunked upload.** Drag files from your computer into the file
  tree (or click **Upload**) to place them into the selected target directory.
  Large files upload in 4 MiB chunks with pause, resume, cancel and conflict
  handling (**Replace** or **Auto-rename**).
- **Manage files and folders.** Create new files or folders, rename, duplicate,
  cut/copy/paste, download, or permanently delete items from the toolbar, context
  menu or **Select** batch mode.

## Share images and files in chat

In a Captain or Teammate conversation, paste an image, drag files onto the message box, or click
the paperclip icon to attach files of any type—screenshots, logs, CSVs, PDFs,
archives or binaries.

[![A conversation highlights Open Files tab, an inline image alongside a downloadable file card, Read file and Attachment Export tool calls, and the Upload to project panel.](../images/chat-attachments.png)](../images/chat-attachments.png)

| I want to… | How to do it |
|---|---|
| Show an image to a vision-capable model | Paste, drag or attach the image. It renders inline in the message and is sent to the model with its attachment ID and filename. |
| Share a log, PDF, CSV or archive for this conversation | Drag or attach the file. It appears as a downloadable file card and stays attached to the Session without cluttering your project folder. |
| Put a file or folder straight into the project directory | Open the **Files** tab and drag or upload files/folders into the target directory. No duplicate Session copy is stored. |
| Have an agent save or process a chat attachment | Ask Captain, a Teammate or a Nimbling to read, export or run commands on it. Agents can read text and image attachments directly, export any attachment into the project, or copy it into temporary turn scratch space for shell and search tools. |

## Review storage and delete files

**Confirmed deletions are permanent and irreversible.** Nimblings has no Trash or Recycle Bin. This applies to Explorer files and folders, Sessions, chat attachments and other artifacts, Graph Templates, and Workspace data deleted with `nimblings manage`.

Nimblings keeps Session attachments until you delete them. Startup never removes published attachments. The Workspace start page shows a reminder when any artifact is older than 20 days or when `2 × total artifact size > free disk space`. Review and delete files in **Workspace Storage Manager**, **Files**, or `nimblings manage`.

Open **Settings → Attachments → Open Workspace Storage Manager** to review files by Session. For all Workspaces on this machine, run `nimblings manage`. This management server listens only on loopback. Deleting Workspace data there leaves the project directory intact.

Deleting an attachment preserves the message and marks its card **Deleted**. If the file disappears without a deletion record, Chat shows **Expired or unavailable**.

For architecture and storage details, see
[Workspace Explorer](../workspace-explorer.md),
[Attachments](../attachments.md) and
[Multimodal Input Design](../multimodal-input-design.md).
