import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Clock, Pause, Upload, XCircle } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { folderUploads } from "./folderUploadSource";
import type { UploadQueue, UploadTask } from "./uploadQueue";

const labels = {
	queued: "Queued", waiting: "Waiting for slot", checking: "Checking…", choose: "Resume upload", uploading: "Uploading",
	paused: "Paused", saving: "Saving…", conflict: "Conflict", error: "Failed",
	cancelling: "Cancelling…", "cancel-error": "Cancellation failed", completed: "Completed",
};

const priority: Record<UploadTask["state"], number> = {
	conflict: 0, error: 0, "cancel-error": 0, choose: 0,
	uploading: 1, saving: 1, checking: 1, cancelling: 1,
	paused: 2, waiting: 2, queued: 2,
	completed: 3,
};

function statusTone(state: UploadTask["state"]) {
	if (state === "completed") return "success";
	if (state === "conflict" || state === "waiting" || state === "choose") return "warning";
	if (state === "error" || state === "cancel-error") return "danger";
	if (state === "uploading" || state === "saving" || state === "checking") return "info";
	return "neutral";
}

function StatusIcon({ state }: { state: UploadTask["state"] }) {
	const tone = statusTone(state);
	if (tone === "success") return <CheckCircle2 size={14} aria-hidden="true" />;
	if (tone === "warning") return <AlertTriangle size={14} aria-hidden="true" />;
	if (tone === "danger") return <XCircle size={14} aria-hidden="true" />;
	if (state === "paused") return <Pause size={14} aria-hidden="true" />;
	if (tone === "info") return <Upload size={14} aria-hidden="true" />;
	return <Clock size={14} aria-hidden="true" />;
}

function formatBytes(bytes: number) {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
	return `${value.toFixed(1)} ${units[unit]}`;
}

function UploadRow({ task, queue, open }: { task: UploadTask; queue: UploadQueue; open(path: string, directory?: boolean): void }) {
	const [pickerError,setPickerError] = useState("");
	const [copy, setCopy] = useState("Copy path");
	const resumePicker = useRef<HTMLInputElement>(null);
	const copyTimer = useRef<number | undefined>(undefined);
	useEffect(() => () => { if (copyTimer.current) window.clearTimeout(copyTimer.current); }, []);
	const { state, targetVersion, totalBytes, uploadedBytes, result } = task;
	const tone = statusTone(state);
	const path = result?.path ?? [task.targetDirectory, task.name].filter(Boolean).join("/");
	const percent = totalBytes ? Math.floor(uploadedBytes * 100 / totalBytes) : result ? 100 : 0;
	const showProgress = state === "uploading" || state === "paused" || state === "saving";
	const alertMessage = state === "error" || state === "cancel-error";
	return <li className={`upload-row upload-tone-${tone}`} data-state={state}>
		<div className="upload-row-head">
			<span className={`upload-icon upload-tone-${tone}`}><StatusIcon state={state} /></span>
			<strong title={path}>{path}</strong>
		</div>
		<div className="upload-row-meta" role="status">
			<span className={`upload-badge upload-tone-${tone}`}>{labels[state]}</span>
			{task.kind === "folder-zip" && <span>Folder{task.skippedCount ? ` · ${task.skippedCount} skipped` : ""}</span>}
			<span className="upload-bytes">{percent}% · {formatBytes(uploadedBytes)} / {formatBytes(totalBytes)}</span>
		</div>
		{showProgress && <progress className={state === "paused" ? "is-paused" : undefined} max={100} value={percent} />}
		{task.message && <p className={`upload-note upload-tone-${tone}`} role={alertMessage ? "alert" : "status"}>{task.message}</p>}
		<div className="upload-actions">
			{result ? <>
				<button type="button" className="upload-btn-primary" onClick={() => open(path, result.kind === "directory")}>Open</button>
				<button type="button" className="upload-btn-secondary" onClick={async () => {
					try {
						await navigator.clipboard.writeText(path);
						setCopy("Copied");
					} catch { setCopy("Copy failed"); }
					if (copyTimer.current) window.clearTimeout(copyTimer.current);
					copyTimer.current = window.setTimeout(() => setCopy("Copy path"), 1500);
				}}>{copy}</button>
				<button type="button" className="upload-btn-ghost" onClick={() => queue.cancel(task)}>Dismiss</button>
			</> : <>
				{state === "uploading" && <button type="button" className="upload-btn-secondary" onClick={() => queue.pause(task)}>Pause</button>}
				{(state === "paused" || state === "error" || state === "waiting") && <button type="button" className="upload-btn-primary" onClick={() => queue.resume(task)}>
					{state === "paused" ? "Resume" : "Retry"}
				</button>}
				{state === "choose" && <>
					{pickerError && <span role="alert">{pickerError}</span>}
					<input ref={resumePicker} {...(task.kind === "folder-zip" && { webkitdirectory: "" })} hidden type="file" onChange={event => {
						try {
							const file = task.kind === "folder-zip" ? folderUploads(event.currentTarget.files ?? []).files[0] : event.currentTarget.files?.[0];
							if (file) queue.resume(task, file);
							else setPickerError("No eligible files in the selected folder.");
						} catch (error) { setPickerError(String(error)); }
						event.currentTarget.value = "";
					}} />
					<button type="button" className="upload-btn-primary" onClick={() => resumePicker.current?.click()}>Choose {task.kind === "folder-zip" ? "folder" : "file"} to resume</button>
				</>}
				{state === "conflict" && <>
					{!task.targetKind && targetVersion === null && <button type="button" className="upload-btn-primary" onClick={() => queue.save(task, { mode: "create" })}>Retry save</button>}
					<button type="button" className="upload-btn-primary" onClick={() => queue.save(task, { mode: "auto-rename" })}>Auto-rename</button>
					{task.kind !== "folder-zip" && <button type="button" className="upload-btn-danger" disabled={task.targetKind !== "file" || !targetVersion}
						onClick={() => targetVersion && queue.save(task, { mode: "replace", expected_target_version: targetVersion })}>Replace</button>}
				</>}
				{state !== "cancelling" && <button type="button" className={state === "choose" || state === "cancel-error" ? "upload-btn-danger" : "upload-btn-ghost"} onClick={() => queue.cancel(task)}>
					{state === "choose" ? "Cancel & delete" : state === "cancel-error" ? "Retry cancellation" : "Cancel"}
				</button>}
			</>}
		</div>
	</li>;
}

export function WorkspaceUploadPanel({ queue, open }: { queue: UploadQueue; open(path: string, directory?: boolean): void }) {
	const tasks = useSyncExternalStore(queue.subscribe, queue.snapshot, queue.snapshot);
	const [collapsed, setCollapsed] = useState(false);
	if (!tasks.length) return null;
	const ordered = tasks
		.map((task, index) => ({ task, index }))
		.sort((a, b) => priority[a.task.state] - priority[b.task.state] || a.index - b.index)
		.map(item => item.task);
	const attentionCount = tasks.filter(t => priority[t.state] === 0).length;
	const activeCount = tasks.filter(t => priority[t.state] === 1).length;
	const completedCount = tasks.filter(t => t.state === "completed").length;
	const summary = attentionCount ? `${attentionCount} needs attention`
		: activeCount ? `${activeCount} uploading`
		: completedCount === tasks.length ? `${completedCount} completed`
		: `${tasks.length} queued`;
	return <section className={`files-uploads${collapsed ? " is-collapsed" : ""}`} aria-label="Uploads">
		<header className="files-uploads-header">
			<div className="files-uploads-title">
				<Upload size={14} aria-hidden="true" />
				<span>Uploads</span>
				<span className={`upload-summary-pill${attentionCount ? " upload-tone-warning" : completedCount === tasks.length ? " upload-tone-success" : ""}`}>
					{summary}
				</span>
			</div>
			<div className="files-uploads-controls">
				{completedCount > 0 && <button type="button" className="files-uploads-clear" onClick={() => queue.clearCompleted()}>
					Clear done
				</button>}
				<button type="button" className="files-uploads-toggle" aria-expanded={!collapsed}
					aria-label={collapsed ? "Expand uploads panel" : "Collapse uploads panel"}
					onClick={() => setCollapsed(value => !value)}>
					{collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
				</button>
			</div>
		</header>
		{!collapsed && <ul className="files-uploads-list">
			{ordered.map(task => <UploadRow key={task.clientUploadId} task={task} queue={queue} open={open} />)}
		</ul>}
	</section>;
}
