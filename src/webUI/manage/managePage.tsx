import { useCallback, useEffect, useRef, useState } from "react";
import { Folder, RefreshCw, Trash2 } from "lucide-react";
import type { GlobalWorkspaceReport, ArtifactTarget, WorkspaceStorage, WorkspaceStorageItem } from "./manageTypes";
import "./managePage.css";

type Workspace = GlobalWorkspaceReport["workspaces"][number];
const base = "/api/manage/workspaces";
const path = (workspace: Workspace) => base + "/" + workspace.workspace_id;
const key = (item: ArtifactTarget) => item.session_id + "/" + item.artifact_id;

function bytes(size: number | null) {
	if (size === null) return "Unknown";
	const unit = Math.min(4, Math.floor(Math.log2(size || 1) / 10));
	return Number((size / 1024 ** unit).toFixed(1)) + " " + ["B", "KB", "MB", "GB", "TB"][unit];
}

async function request<T>(url: string, method = "GET", body?: unknown): Promise<T> {
	const response = await fetch(url, { method, ...(body ? {
		headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
	} : {}) });
	const data = await response.json();
	if (!response.ok) throw new Error(data.reason ?? data.error ?? (response.status === 409
		? "Close the active session and refresh." : "Data changed. Refresh and try again."));
	return data;
}

const filters = {
	"All": () => true,
	"Missing Projects": (w: Workspace) => w.indexed && !w.project_exists,
	"Has Credentials": (w: Workspace) => w.has_credentials,
};

export default function ManagePage() {
	const [report, setReport] = useState<GlobalWorkspaceReport>();
	const [filter, setFilter] = useState<keyof typeof filters>("All");
	const [expanded, expand] = useState<string>();
	const [storage, setStorage] = useState<WorkspaceStorage>();
	const [confirming, confirmWorkspace] = useState<Workspace>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");

	const run = useCallback(async (action?: () => Promise<string>, id = expanded) => {
		setBusy(true);
		setError("");
		setNotice("");
		try {
			if (action) setNotice(await action());
			setStorage(undefined);
			const next = await request<GlobalWorkspaceReport>(base);
			setReport(next);
			if (id && next.workspaces.some(w => w.workspace_id === id && w.has_data_dir))
				setStorage(await request<WorkspaceStorage>(base + "/" + id + "/storage"));
			else expand(undefined);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally { setBusy(false); }
	}, [expanded]);
	const initialLoadRef = useRef(false);
	useEffect(() => {
		if (initialLoadRef.current) return;
		initialLoadRef.current = true;
		void run();
	}, [run]);

	function remove(url: string, description: string, body?: unknown) {
		return run(async () => {
			await request(url, "DELETE", body);
			return description + " removed.";
		});
	}

	function clean() {
		return run(async () => {
			const result = await request<{ removedNamespaces: string[]; freedBytes: number; errors: string[] }>("/api/manage/scratch/cleanup", "POST");
			const count = result.removedNamespaces.length;
			return "Removed " + count + (count === 1 ? " temp directory. Freed " : " temp directories. Freed ") + bytes(result.freedBytes)
				+ (result.errors.length ? ". Could not clean " + result.errors.length + " entries." : ".");
		});
	}

	const list = report?.workspaces.filter(filters[filter]);
	return <main className="management">
		<header className="mg-row">
			<div><h1>Nimblings Data Management</h1><code>{report?.nimblings_home}</code></div>
			<button type="button" disabled={busy} onClick={() => run()}><RefreshCw size={15} aria-hidden /> Refresh</button>
		</header>
		{report && <section aria-label="Disk usage" className="mg-stats">
			<div>Total usage<strong>{bytes(report.total_bytes)}</strong></div>
			<div>Free disk space<strong>{bytes(report.free_disk_bytes)}</strong></div>
			<div title={report.scratch_dir.path}>Temp directories<strong>{bytes(report.scratch_dir.total_bytes)}</strong></div>
			<button type="button" disabled={busy} onClick={clean}>Clean Dead Temp Dirs</button>
		</section>}
		<div role="status">{busy ? "Updating…" : notice}</div>
		{error && <p role="alert">{error}</p>}
		<fieldset className="mg-filters" aria-label="Filter workspaces">
			{(Object.keys(filters) as (keyof typeof filters)[]).map(name =>
				<button key={name} type="button" aria-pressed={name === filter} onClick={() => setFilter(name)}>{name}</button>)}
		</fieldset>
		{list?.length === 0 && <p>No workspaces found.</p>}
		{list?.map(w => {
			const id = w.workspace_id;
			const open = expanded === id;
			return <article key={id}>
				<div className="mg-row">
					<div><h2><Folder size={18} aria-hidden /> {w.project_root ?? "Unindexed workspace"}</h2><code>{id}</code></div>
					<strong>{bytes(w.total_bytes)}</strong>
				</div>
				<div className="mg-row mg-meta">
					<span>{w.session_count} sessions · {w.unopenable_session_count} unopenable · {bytes(w.artifact_bytes)} artifacts</span>
					{w.indexed && !w.project_exists && <mark>Missing directory</mark>}
					{w.active_lock && <mark>Active in another window</mark>}
					{w.has_credentials && <mark>Saved credentials</mark>}
				</div>
				{w.active_lock && <p id={"lock-" + id}>Close active sessions and refresh before deleting workspace data.</p>}
				<div className="mg-row">
					{w.has_data_dir && <button type="button" disabled={busy} aria-expanded={open} onClick={() => {
						expand(open ? undefined : id);
						if (!open) return run(undefined, id);
					}}>{open ? "Hide details" : "Sessions & files"}</button>}
					{w.has_credentials && <button type="button" disabled={busy} onClick={() => {
						if (window.confirm("Remove saved credentials for " + id + "?")) return remove(path(w) + "/credentials", "Credentials");
					}}>Remove Credentials</button>}
					{(w.indexed || w.has_data_dir) && <button type="button" className="mg-danger" disabled={busy || w.active_lock}
						aria-describedby={w.active_lock ? "lock-" + id : undefined} onClick={() => confirmWorkspace(w)}>
						<Trash2 size={15} aria-hidden /> Delete Workspace Data</button>}
				</div>
				{open && <section className="mg-details">
					<h3>Sessions</h3>
					{!w.sessions.length && <p>No saved sessions.</p>}
					{w.sessions.map(s => <div key={s.session_id} className="mg-row">
						<div><strong>{s.title}</strong> · {bytes(s.total_bytes)} <code>{s.session_id}</code>
							{!s.openable && <div>Unopenable · {s.schema_error}</div>}
							{s.active_lock && <div>Active in another window</div>}</div>
						<button type="button" disabled={busy || s.active_lock} onClick={() => {
							if (window.confirm("Permanently delete session " + s.session_id + " and its files?"))
								return remove(path(w) + "/sessions/" + encodeURIComponent(s.session_id), "Session");
						}}>Delete session</button>
					</div>)}
					{storage && <Files key={id} items={storage.items} sessions={w.sessions} busy={busy} erase={items => run(async () => {
						const result = await request<{ failed: unknown[]; freed_bytes: number }>(path(w) + "/storage/delete", "POST", { items });
						return "Freed " + bytes(result.freed_bytes) + (result.failed.length ? ". Files skipped: " + result.failed.length : ".");
					})} />}
				</section>}
			</article>;
		})}
		{confirming && <DeleteDialog workspace={confirming} cancel={() => confirmWorkspace(undefined)} submit={delete_credentials => {
			confirmWorkspace(undefined);
			return remove(path(confirming), "Workspace data", { delete_credentials });
		}} />}
	</main>;
}

export function DeleteDialog({ workspace, cancel, submit }: {
	workspace: Workspace; cancel(): void; submit(credentials: boolean): void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	useEffect(() => { dialog.current?.showModal(); }, []);
	return <dialog ref={dialog} onCancel={cancel} aria-labelledby="mg-confirm">
		<form onSubmit={event => {
			event.preventDefault();
			submit(new FormData(event.currentTarget).has("credentials"));
		}}>
			<h2 id="mg-confirm">Delete workspace data?</h2>
			<p>This permanently removes all sessions, files and the index entry for <strong>{workspace.project_root ?? workspace.workspace_id}</strong>. Your project files stay in place.</p>
			{workspace.has_credentials && <label><input type="checkbox" name="credentials" /> Also remove saved credentials</label>}
			<div className="mg-row"><button type="button" onClick={cancel}>Cancel</button>
				<button className="mg-danger" type="submit">Delete Workspace Data</button></div>
		</form>
	</dialog>;
}

function Files({ items, sessions, busy, erase }: { sessions: Workspace["sessions"]; items: WorkspaceStorageItem[]; busy: boolean; erase(items: ArtifactTarget[]): void }) {
	const active = new Set(sessions.filter(s => s.active_lock).map(s => s.session_id));
	const [selected, select] = useState<string[]>([]);
	function remove(targets: WorkspaceStorageItem[]) {
		if (window.confirm("Permanently delete " + targets.length + " selected file(s)?"))
			erase(targets.map(({ session_id, artifact_id }) => ({ session_id, artifact_id })));
	}
	return <>
		<div className="mg-row"><h3>Artifacts &amp; Attachments</h3>
			<button type="button" disabled={busy || !selected.length} onClick={() => remove(items.filter(item => selected.includes(key(item))))}>
				Delete selected ({selected.length})</button></div>
		{!items.length && <p>No stored files.</p>}
		{items.map(item => {
			const locked = active.has(item.session_id);
			const title = locked ? "Active in another window" : item.in_use_reason;
			return <div className="mg-row" key={key(item)}>
				<label><input type="checkbox" title={title} disabled={busy || locked || item.in_use} checked={selected.includes(key(item))}
					onChange={event => select(event.target.checked ? [...selected, key(item)] : selected.filter(id => id !== key(item)))} />
					{item.filename} · {bytes(item.size_bytes)} · {item.session_title} {item.in_use_reason}</label>
				<button type="button" title={title} disabled={busy || locked || item.in_use} onClick={() => remove([item])}>Delete file</button>
			</div>;
		})}
	</>;
}
