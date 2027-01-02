import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, X } from "lucide-react";
import type { WorkspaceStorage, WorkspaceStorageItem } from "../../server";
import { qk } from "../data/queryKeys";
import { workspaceClient } from "../navigation/workspaceClient";
import { notifyStorageChange } from "../files/sessionAttachmentClient";

function bytes(n: number) {
	const unit = Math.min(4, Math.max(0, Math.floor(Math.log2(n || 1) / 10)));
	return Number((n / 1024 ** unit).toFixed(1)) + " " + ["B", "KB", "MB", "GB", "TB"][unit];
}

function Summary({ data }: { data: WorkspaceStorage }) {
	return <div className="storage-summary">
		<span>Total stored <strong>{bytes(data.total_artifact_bytes)}</strong></span>
		<span>Older than {data.age_warning_days} days <strong>{bytes(data.old_artifact_bytes)}</strong> ({data.old_artifact_count})</span>
		<span>Free disk space <strong>{data.free_disk_bytes === null ? "Unknown" : bytes(data.free_disk_bytes)}</strong></span>
	</div>;
}

export function StorageWarning({ data, review }: { data: WorkspaceStorage; review(): void }) {
	return <aside className="storage-warning" role="alert">
		<AlertTriangle size={18} aria-hidden />
		<div><strong>Storage cleanup</strong>
			{data.age_warning && <div>Some files are older than {data.age_warning_days} days.</div>}
			{data.low_disk_warning && <div>Stored artifacts exceed half of available disk space.</div>}
			<Summary data={data} />
		</div>
		<button type="button" className="text-button" onClick={review}>Review &amp; clean up</button>
	</aside>;
}

const labels = { attachment: "Attachments", generated_image: "Generated images", artifact: "Other" };
const key = (item: WorkspaceStorageItem) => item.session_id + "/" + item.artifact_id;

export function WorkspaceStorageModal({ data, error, close, retry }: {
	data?: WorkspaceStorage; error: boolean; close(): void; retry(): void;
}) {
	const ref = useRef<HTMLDialogElement>(null);
	const client = useQueryClient();
	const [filter, setFilter] = useState("All");
	const [oldest, setOldest] = useState(false);
	const [selected, select] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	useEffect(() => { ref.current?.showModal(); }, []);
	const days = data?.age_warning_days ?? 20;
	const oldLabel = "> " + days + " days";
	const visible = (data?.items ?? []).filter(item => filter === "All" ||
		(filter === oldLabel ? item.age_days > days : labels[item.category] === filter))
		.sort((a,b) => oldest ? b.age_days - a.age_days : b.size_bytes - a.size_bytes);
	const chosen = new Set(selected);
	const deletable = visible.filter(item => !item.in_use);
	const selection = deletable.filter(item => chosen.has(key(item)));
	const size = selection.reduce((sum, item) => sum + item.size_bytes, 0);

	async function remove(items: WorkspaceStorageItem[], single = false) {
		const count = items.length;
		if (busy || !count || !window.confirm(`Permanently delete ${count === 1 ? "1 file" : count + " files"}? This removes the file contents and cannot be undone.`)) return;
		setBusy(true);
		let freed = 0, failed = 0;
		try {
			if (single) {
				const item = items[0]!;
				freed = (await workspaceClient.deleteSessionArtifact(item.session_id, item.artifact_id)).freed_bytes;
			} else {
				for (let i = 0; i < count; i += 500) {
					const targets = items.slice(i, i + 500).map(({session_id, artifact_id}) => ({session_id, artifact_id}));
					const result = await workspaceClient.deleteWorkspaceArtifacts(targets);
					freed += result.freed_bytes;
					failed += result.failed.length;
				}
			}
			select([]);
			setNotice(bytes(freed) + " freed." + (failed ? " Could not delete " + failed + " files." : ""));
		} catch (cause) {
			setNotice((freed ? bytes(freed) + " freed. " : "") + (cause instanceof Error ? cause.message : "Deletion failed."));
		} finally {
			notifyStorageChange();
			await client.invalidateQueries({ queryKey: qk.workspaceStorage });
			setBusy(false);
		}
	}

	return <dialog ref={ref} className="storage-dialog" aria-label="Workspace Storage"
		onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
		<header><h2>Workspace Storage</h2>
			<button type="button" className="text-button" aria-label="Close" onClick={close} disabled={busy}><X size={18}/></button>
		</header>
		{error && <p role="alert">Could not refresh storage. <button type="button" onClick={retry}>Retry</button></p>}
		{!data && !error && <p>Checking storage…</p>}
		{data && <>
			<Summary data={data}/>
			<div className="storage-controls">
				{["All", oldLabel, ...Object.values(labels)].map(label =>
					<button key={label} type="button" className="text-button" aria-pressed={filter === label}
						onClick={() => { setFilter(label); select([]); }}>{label}</button>)}
				<select aria-label="Sort files" value={oldest ? "age" : "size"} onChange={e => setOldest(e.target.value === "age")}>
					<option value="size">Largest first</option><option value="age">Oldest first</option>
				</select>
			</div>
			<div className="storage-controls">
				<button type="button" className="text-button" onClick={() => select(deletable.filter(i => i.age_days > days).map(key))}>Select {oldLabel}</button>
				<button type="button" className="text-button" onClick={() => select(deletable.map(key))}>Select all deletable</button>
				<button type="button" className="text-button" onClick={() => select([])}>Clear selection</button>
			</div>
			<div className="storage-items">
				{!visible.length && <p>No files in this view.</p>}
				{visible.map(item => <div className="storage-row" key={key(item)} title={item.in_use_reason}>
					<input type="checkbox" aria-label={item.filename} disabled={busy || item.in_use} checked={chosen.has(key(item)) && !item.in_use}
						onChange={e => select(e.target.checked ? [...selected, key(item)] : selected.filter(id => id !== key(item)))} />
					<div><strong>{item.filename}</strong><small>{item.session_title}</small>
						{item.in_use_reason && <small>{item.in_use_reason}</small>}</div>
					<span className="storage-badge">{labels[item.category]}</span>
					<span>{bytes(item.size_bytes)}<small>{item.age_days < 1 ? "Today" : Math.ceil(item.age_days) + "d ago"}</small></span>
					<button type="button" className="text-button danger" title={item.in_use_reason} disabled={busy || item.in_use}
						onClick={() => remove([item], true)}>Delete</button>
				</div>)}
			</div>
			<footer><span role="status">{busy ? "Deleting…" : notice}</span>
				<button type="button" className="text-button danger" disabled={busy || !selection.length}
					onClick={() => remove(selection)}>Delete selected ({selection.length} {selection.length === 1 ? "item" : "items"} · {bytes(size)})</button>
			</footer>
		</>}
	</dialog>;
}
