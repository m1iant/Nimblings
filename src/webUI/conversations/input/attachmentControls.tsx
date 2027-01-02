import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { Download, FileText, X } from "lucide-react";
import { DEFAULT_ATTACHMENT_RETENTION, isLargeAttachment, type AttachmentRetentionPolicy } from "../../../core";
import type { SettingsReadDTO } from "../../../server";
import { readSettings, settingsQueryKey } from "../../settings/settingsClient";
import type { DraftFilePart, InputDraft } from "./orderedInputDraft";

function size(bytes: number) {
	const unit = bytes >= 1048576 ? 2 : bytes >= 1024 ? 1 : 0;
	return Number((bytes / 1024 ** unit).toFixed(2)) + " " + ["B","KiB","MiB"][unit];
}

export function FileCard({ name, mime, bytes, missing, href, openInFilesHref, onDownload, children }: {
	name: string; mime: string; bytes?: number; missing?: boolean; href?: string; openInFilesHref?: string; onDownload?: React.MouseEventHandler<HTMLAnchorElement>; children?: React.ReactNode;
}) {
	const primaryLink = !missing && openInFilesHref
		? <a className="attachment-card-open" href={openInFilesHref} title={`Open ${name} in Files`}>{name}</a>
		: href && !missing
			? <a download={name} href={href} onClick={onDownload}>{name}</a>
			: name;
	return <span className="attachment-card" data-testid={missing ? "missing-attachment" : "file-card"} aria-disabled={missing}>
		<FileText size={16} aria-hidden />
		<span>{primaryLink}
			<small>{mime}{bytes !== undefined && " · " + size(bytes)}{missing && " · Expired or unavailable"}</small>
		</span>
		{!missing && openInFilesHref && href && (
			<a
				className="attachment-card-download"
				download={name}
				href={href}
				onClick={onDownload}
				title={`Download ${name}`}
				aria-label={`Download ${name}`}
			>
				<Download size={14} aria-hidden />
			</a>
		)}
		{children}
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
			Upload via Files to keep them long term.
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
