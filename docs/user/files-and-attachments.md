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
  cut/copy/paste, download, or move items to Trash from the toolbar, context
  menu or **Select** batch mode.

## Share images and files in chat

In any conversation, paste an image, drag files onto the message box, or click
the paperclip icon to attach files of any type—screenshots, logs, CSVs, PDFs,
archives or binaries.

[![A conversation highlights Open Files tab, an inline image alongside a downloadable file card, Read file and Attachment Export tool calls, and the Upload to project panel.](../images/chat-attachments.png)](../images/chat-attachments.png)

| I want to… | How to do it |
|---|---|
| Show an image to a vision-capable model | Paste, drag or attach the image. It renders inline in the message and is sent to the model with its attachment ID and filename. |
| Share a log, PDF, CSV or archive for this conversation | Drag or attach the file. It appears as a downloadable file card and stays attached to the Session without cluttering your project folder. |
| Put a file straight into the project folder | Choose **Upload to project** in the composer, set the target folder, pick files, then click **Insert path** to mention them in your message. No duplicate Session copy is stored. |
| Have an agent save or process a chat attachment | Ask Captain, a Teammate or a Nimbling to read, export or run commands on it. Agents can read text and image attachments directly, export any attachment into the project, or copy it into temporary turn scratch space for shell and search tools. |

## Large-file cleanup and resilience

Session attachments stay with their Session across restarts. To keep local disk
usage bounded, large Session attachments—by default **50 MiB or larger**—are
cleaned up automatically on startup after **7 days** (files uploaded directly
to your project folder are never touched).

- Change the size threshold or retention period under **Settings → Global →
  Attachments** (see [Settings](settings.md)).
- When expired attachments are removed on startup, a dismissible notice appears
  above the composer showing how many files were cleaned up and how much space
  was freed.
- If an attachment's backing file has expired or been removed from disk, the
  conversation keeps working: the history shows an **Expired or unavailable**
  placeholder card, and agents are informed that the file is no longer on disk.

For architecture and storage details, see
[Workspace Explorer](../workspace-explorer.md),
[Attachments](../attachments.md) and
[Multimodal Input Design](../multimodal-input-design.md).
