import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { FileText, FolderUp, X } from "lucide-react";
import { DEFAULT_ATTACHMENT_RETENTION, isLargeAttachment, type AttachmentRetentionPolicy } from "../../../core";
import type { SettingsReadDTO } from "../../../server";
import { readSettings, settingsQueryKey } from "../../settings/settingsClient";
import { type Decision } from "../../files/uploadClient";
import { folderUploads, type UploadSource } from "../../files/folderUploadSource";
import { type ProjectConflict, uploadProjectFile } from "./conversationInputFileClient";
import type { DraftFilePart, InputDraft } from "./orderedInputDraft";

function size(bytes: number) {
	const unit = bytes >= 1048576 ? 2 : bytes >= 1024 ? 1 : 0;
	return Number((bytes / 1024 ** unit).toFixed(2)) + " " + ["B","KiB","MiB"][unit];
}

export function FileCard({ name, mime, bytes, missing, href, onDownload, children }: {
	name: string; mime: string; bytes?: number; missing?: boolean; href?: string; onDownload?: React.MouseEventHandler<HTMLAnchorElement>; children?: React.ReactNode;
}) {
	return <span className="attachment-card" data-testid={missing ? "missing-attachment" : "file-card"} aria-disabled={missing}>
		<FileText size={16} aria-hidden />
		<span>{href && !missing ? <a download={name} href={href} onClick={onDownload}>{name}</a> : name}
			<small>{mime}{bytes !== undefined && " · " + size(bytes)}{missing && " · Expired or unavailable"}</small>
		</span>{children}
	</span>;
}

function Progress({ part }: { part: Extract<DraftFilePart, { status: "uploading" }> }) {
	const bytes = useSyncExternalStore(listener => {
		part.progress.addEventListener("progress", listener);
		return () => part.progress.removeEventListener("progress", listener);
	}, part.bytes, part.bytes);
	if (bytes<0) return <span role="status">Queued</span>;
	const percent = Math.floor(100 * bytes / Math.max(1, part.file.size));
	return <span role="status"><progress aria-label="File upload" value={percent} max={100} /> {percent}%</span>;
}

export function DraftFileCard({ part, remove }: { part: DraftFilePart; remove?: () => void }) {
	const meta = part.source === "retained" ? part.file : part.status === "ready" ? part.uploaded :
		{ filename: part.file.name, mime: part.file.type || "application/octet-stream", size_bytes: part.file.size };
	const uploading = part.source === "upload" && part.status === "uploading";
	return <FileCard name={meta.filename} mime={meta.mime} bytes={meta.size_bytes}
		href={part.source === "retained" ? part.file.content_url : undefined}>
		{part.source === "upload" && "kind" in part.file && <small>{part.file.fileCount} files · {part.file.skippedCount} skipped</small>}
		{uploading && <Progress part={part} />}
		{remove && <button type="button" className="text-button" onClick={remove}
			aria-label={uploading ? "Cancel file upload" : "Remove file"}><X size={14}/></button>}
	</FileCard>;
}

const dismissalKey = "nimblings:attachment-sweep:dismissed";
export function dismissedSweep() {
	try { return localStorage.getItem(dismissalKey); } catch { return null; }
}
export function dismissSweep(at: string) {
	try { localStorage.setItem(dismissalKey, at); } catch { /* private browsing */ }
}
export function AttachmentNotices({ draft, policy = DEFAULT_ATTACHMENT_RETENTION, sweep }: {
	draft: InputDraft; policy?: AttachmentRetentionPolicy; sweep?: SettingsReadDTO["attachment_sweep"];
}) {
	const [closed, setClosed] = useState(dismissedSweep);
	const large = draft.parts.some(p => (p.type === "file" || p.type === "image") && p.source !== "retained"
		&& isLargeAttachment(p.source === "upload" ? p.file.size : p.uploaded.size_bytes, policy));
	const seconds = policy.large_file_ttl_ms / 1000;
	const duration = seconds % 86400 ? seconds + " seconds" : seconds / 86400 + (seconds === 86400 ? " day" : " days");
	return <>
		{sweep && sweep.deleted_count > 0 && closed !== sweep.swept_at &&
			<div className="attachment-note" role="status" data-testid="attachment-sweep-banner">
				Removed {sweep.deleted_count} expired {sweep.deleted_count === 1 ? "attachment" : "attachments"} · {size(sweep.freed_bytes)} freed
				<button type="button" className="text-button" aria-label="Dismiss cleanup notification"
					onClick={() => { dismissSweep(sweep.swept_at); setClosed(sweep.swept_at); }}><X size={14}/></button>
			</div>}
		{large && <div className="attachment-note" role="status" data-testid="attachment-retention">
			Attachments of {size(policy.large_file_threshold_bytes)} or more are cleaned up on startup after {duration}.
			Use Upload to project to keep them long term.
		</div>}
	</>;
}

function ConnectedNotices(props: { draft: InputDraft; showSweep: boolean }) {
	const { data } = useQuery({ queryKey: settingsQueryKey, queryFn: ({signal}) => readSettings(signal), staleTime: 30000, retry: false });
	return <AttachmentNotices draft={props.draft} policy={data?.attachment_retention} sweep={props.showSweep ? data?.attachment_sweep : undefined}/>;
}
export function EditorNotices(props: { draft: InputDraft; showSweep: boolean }) {
	const [mounted, setMounted] = useState(false);
	useEffect(() => setMounted(true), []);
	return useContext(QueryClientContext) && mounted ? <ConnectedNotices {...props}/> : <AttachmentNotices draft={props.draft}/>;
}

type PendingConflict = ProjectConflict & { choose: (decision: Decision|"cancel")=>void };
export function ProjectConflictActions({ conflict }: { conflict: PendingConflict }) {
	return <fieldset aria-label="Upload conflict">
		{conflict.filename} {conflict.changed ? "changed on disk. Confirm again." : "already exists."}
		<button type="button" onClick={() => conflict.choose({mode:"auto-rename"})}>Auto-rename</button>
		{!conflict.folder && <button type="button" disabled={!conflict.version || (!!conflict.kind && conflict.kind!=="file")}
			onClick={() => conflict.choose({mode:"replace",expected_target_version:conflict.version!})}>Replace</button>}
	</fieldset>;
}

export function ProjectUpload({ insert, draftId }: { draftId: () => string; insert: (path: string) => void }) {
	const [open, toggle] = useState(false);
	const [parent, setParent] = useState("");
	const [paths, setPaths] = useState<string[]>([]);
	const [notice, setNotice] = useState("");
	const [conflict,setConflict] = useState<PendingConflict>();
	const [busy, setBusy] = useState(false);
	const active = useRef<AbortController | null>(null);
	useEffect(() => () => active.current?.abort(), []);
	async function upload(files: UploadSource[], skippedCount = 0) {
		const skipped = skippedCount ? `Skipped ${skippedCount} protected or invalid entries.` : "";
		if (!files.length) return setNotice(skipped);
		if (active.current) return;
		const originalDraft = draftId();
		const controller = new AbortController();
		active.current = controller;
		setBusy(true);
		try {
			for (const file of files) {
				setNotice("Uploading " + file.name);
				const result = await uploadProjectFile({ file, parent: parent.trim().replace(/\/+$/, ""), signal: controller.signal,
					onConflict: (info,signal) => new Promise(resolve => {
						const cancel = () => choose("cancel");
						function choose(next:Decision|"cancel") {
							signal.removeEventListener("abort",cancel);
							setConflict(undefined);
							resolve(next);
						}
						if (signal.aborted) return cancel();
						signal.addEventListener("abort",cancel,{once:true});
						setConflict({...info,choose});
					}),
					onProgress: n => setNotice(file.name + " · " + size(n) + " / " + size(file.size)) });
				controller.signal.throwIfAborted();
				if (result.kind === "directory" && draftId() === originalDraft) insert(result.path);
				else setPaths(old => [...old, result.path]);
			}
			setNotice(["Uploaded to project", skipped].filter(Boolean).join(". "));
		} catch (error) {
			setNotice(controller.signal.aborted ? "Cancelled" : error instanceof Error ? error.message : "Upload failed.");
		} finally { active.current = null; setBusy(false); }
	}
	return <>
		<button type="button" className="text-button" aria-label="Upload to project" title="Upload to project"
			disabled={busy} aria-expanded={open} onClick={() => toggle(!open)}><FolderUp size={16} /> Upload to project</button>
		{open && <div className="project-upload">
			<strong>Upload to project</strong>
			<input aria-label="Project directory" data-testid="project-directory" placeholder="Project root" value={parent}
				disabled={busy} onChange={e => setParent(e.target.value)} onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}/>
			<input type="file" multiple aria-label="Choose project files" data-testid="project-file-input" disabled={busy}
				onChange={e => { void upload(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
			<label>Upload folder<input type="file" {...{ webkitdirectory: "" }} aria-label="Choose project folder" disabled={busy}
				onChange={e => {
					try {
						const {files,skippedCount} = folderUploads(e.target.files ?? []);
						void upload(files,skippedCount);
					}
					catch (error) { setNotice(String(error)); }
					e.target.value = "";
				}} /></label>
			{conflict && <ProjectConflictActions conflict={conflict} />}
			{busy && <button type="button" onClick={() => active.current?.abort()}>Cancel</button>}
			<span role="status">{notice}</span>
			{paths.map(path => <button className="text-button" type="button" key={path} onClick={() => insert(path)}>Insert path · {path}</button>)}
		</div>}
	</>;
}
