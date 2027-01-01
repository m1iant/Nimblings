import { lazy, Suspense, type MutableRefObject, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { headFileVersion, saveExplorerFile, type FileConflict, type SaveMode } from "./explorerClient";
import { hasLongLine, loadPreview, textLimit, type Preview } from "./filePreview";
import { decodeEditableText, encodeEditableText, readDraft, writeDraft, type Draft } from "./textFormat";

const Editor = lazy(() => import("./workspaceCodeEditor"));
const Diff = lazy(() => import("./workspaceDiffViewer"));

export type EditProps = {
	workspaceRoot?: string;
	onDirtyChange?: (dirty: boolean) => void;
	onSaved?: (path: string) => void;
	discardRef?: MutableRefObject<(() => void) | null>;
	refresh?: number;
};

export function editable(state: Preview) {
	return state.status === "text" && !state.truncated && !state.firstLine && state.sizeBytes <= textLimit
		&& !(state.longLine ?? hasLongLine(state.content));
}

export function useWorkspaceEdit(path: string, enabled: boolean, state: Preview, setState: (state: Preview) => void,
	reload: () => void, { workspaceRoot, onDirtyChange, onSaved, discardRef, refresh }: EditProps) {
	const [buffer, setBuffer] = useState<string>();
	const [conflict, setConflict] = useState<FileConflict>();
	const [compare, setCompare] = useState(false);
	const [saving, setSaving] = useState(false);
	const [notice, setNotice] = useState("");
	const [draftWarning, setDraftWarning] = useState("");
	const [error, setError] = useState("");
	const [, setDraftRevision] = useState(0);
	const editing = buffer !== undefined;
	const base = state.status === "text" ? state.content : "";
	const dirty = editing && (state.status !== "text" || buffer !== base);
	const original = useRef(decodeEditableText(""));
	const format = useMemo(() => decodeEditableText(buffer ?? ""), [buffer]);
	const key = enabled && workspaceRoot ? `nimblings.files.draft:${workspaceRoot}:${path}` : "";
	const canEdit = useMemo(() => enabled && Boolean(workspaceRoot) && editable(state), [enabled, workspaceRoot, state]);
	const notFound = state.status === "error" && state.title === "File not found";
	const storedDraft = !editing && key && (canEdit || notFound) ? readDraft(key) : undefined;
	const draft = storedDraft && (notFound || storedDraft.content !== base) ? storedDraft : undefined;
	const disk = conflict?.code === "target_changed" ? conflict : undefined;
	const deleted = conflict?.code === "target_deleted";
	const version = disk?.current_version ?? state.version;
	const baseVersion = useRef("");
	const discarded = useRef(false);
	const hadDirtyEdit = useRef(false);

	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(""), 2400);
		return () => clearTimeout(timer);
	}, [notice]);
	useEffect(() => {
		if (!key || !canEdit || notFound || editing) return;
		const saved = readDraft(key);
		if (saved?.content === base) writeDraft(key);
	}, [key, base, canEdit, editing, notFound]);
	const active = useRef<{ path: string; buffer?: string } | null>(null);
	useLayoutEffect(() => {
		active.current = { path, buffer };
		setSaving(false);
		onDirtyChange?.(dirty);
		return () => { active.current = null; };
	}, [path, buffer, dirty, onDirtyChange]);
	useLayoutEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
	const persistDraft = useEffectEvent((targetKey: string, content: string, versionTag: string) => {
		const payload: Draft = { content, baseVersion: versionTag, savedAt: Date.now() };
		const res = writeDraft(targetKey, payload);
		setDraftWarning(res.ok ? "" : "Draft kept in memory only (browser storage full or size limit exceeded). Save before closing this tab.");
	});
	const flush = useEffectEvent(() => {
		if (!discarded.current && key && dirty && buffer !== undefined) {
			persistDraft(key, buffer, baseVersion.current);
		}
	});
	useEffect(() => {
		if (!key || !editing) return;
		if (!dirty) {
			if (hadDirtyEdit.current) {
				hadDirtyEdit.current = false;
				writeDraft(key);
			}
			setDraftWarning("");
			return;
		}
		hadDirtyEdit.current = true;
		function unload(event: BeforeUnloadEvent) {
			if (event.defaultPrevented) flush();
		}
		window.addEventListener("beforeunload", unload);
		return () => {
			window.removeEventListener("beforeunload", unload);
		};
	}, [key, dirty, editing]);
	const latestDraft = useRef<{ key: string; dirty: boolean; buffer?: string; baseVersion: string }>({
		key: "", dirty: false, baseVersion: "",
	});
	latestDraft.current = { key, dirty, buffer, baseVersion: baseVersion.current };
	const draftTimer = useRef<number | undefined>(undefined);
	const discardDraft = useEffectEvent(() => {
		discarded.current = true;
		hadDirtyEdit.current = false;
		window.clearTimeout(draftTimer.current);
		draftTimer.current = undefined;
		const pending = latestDraft.current;
		latestDraft.current = { key: "", dirty: false, baseVersion: "" };
		if (pending.key) writeDraft(pending.key);
		setDraftWarning("");
	});
	useLayoutEffect(() => {
		if (!discardRef) return;
		const fn = () => discardDraft();
		discardRef.current = fn;
		return () => {
			if (discardRef.current === fn) discardRef.current = null;
		};
	}, [discardRef]);
	useEffect(() => {
		if (!dirty || !key || buffer === undefined || draftTimer.current !== undefined) return;
		draftTimer.current = window.setTimeout(() => {
			draftTimer.current = undefined;
			flush();
		}, 800);
	}, [key, buffer, dirty]);
	useEffect(() => () => {
		window.clearTimeout(draftTimer.current);
		draftTimer.current = undefined;
		if (discarded.current) return;
		const pending = latestDraft.current;
		if (pending.key && pending.dirty && pending.buffer !== undefined) {
			writeDraft(pending.key, { content: pending.buffer, baseVersion: pending.baseVersion, savedAt: Date.now() });
		}
	}, []);

	function clear() {
		discardDraft();
		setConflict(undefined);
		setCompare(false);
		setDraftRevision(v => v + 1);
		setError("");
	}
	function update(content: string, version: string, sizeBytes: number) {
		clear();
		discarded.current = false;
		original.current = decodeEditableText(content);
		baseVersion.current = version;
		setState({ status: "text", content, version, sizeBytes, contentType: state.status === "text" ? state.contentType : "text/plain" });
		setBuffer(content);
	}
	function changed(next: FileConflict) {
		setConflict(next);
		setCompare(false);
		setNotice("");
	}
	function missing() {
		setState({ status: "error", title: "File not found", message: `${path} was deleted on disk.` });
	}
	const receive = useEffectEvent((latest: Preview, current: string, size: number) => {
		if (latest.status === "loading") return;
		if (latest.status === "error") {
			if (latest.title === "File not found") changed({ code: "target_deleted" });
			return;
		}
		const latestVersion = latest.version ?? current;
		if (!dirty && !conflict && latest.status === "text" && editable(latest)) {
			update(latest.content, latestVersion, latest.sizeBytes);
			setNotice("Updated from disk");
		} else {
			changed({ code: "target_changed", current_version: latestVersion, disk_size: latest.sizeBytes,
				disk_content: latest.status === "text" && !latest.truncated ? latest.content : undefined,
				disk_binary: latest.status === "binary", disk_too_large: size > textLimit });
		}
	});
	const onChanged = useEffectEvent(changed);
	const onMissing = useEffectEvent(missing);
	const onReload = useEffectEvent(reload);
	const lastRefresh = useRef(refresh);
	useEffect(() => {
		if (!enabled || saving || state.status === "loading") return;
		let controller: AbortController | undefined;
		let timer: ReturnType<typeof setTimeout>;
		async function check() {
			if (document.visibilityState !== "visible") return;
			controller?.abort();
			controller = new AbortController();
			const { signal } = controller;
			const head = await headFileVersion(path, signal);
			if (signal.aborted || head.status === "error") return;
			if (head.status === "deleted") {
				if (deleted) return;
				if (editing) onChanged({ code: "target_deleted" });
				else if (state.status !== "error") onMissing();
				return;
			}
			if (!deleted && head.version === version) return;
			if (!editing) return onReload();
			try {
				const latest = await loadPreview(path, true, signal);
				if (latest.status === "binary" && latest.imageUrl?.startsWith("blob:")) URL.revokeObjectURL(latest.imageUrl);
				if (!signal.aborted) receive(latest, head.version, head.size);
			} catch { /* Retry on next check. */ }
		}
		let interval: ReturnType<typeof setInterval> | undefined;
		function schedule() {
			clearTimeout(timer);
			clearInterval(interval);
			if (document.visibilityState !== "visible") return;
			timer = setTimeout(check, 500);
			if (editing) interval = setInterval(check, 12_000);
		}
		if (lastRefresh.current !== refresh) {
			lastRefresh.current = refresh;
			void check();
		}
		window.addEventListener("focus", schedule);
		document.addEventListener("visibilitychange", schedule);
		if (editing && document.visibilityState === "visible") interval = setInterval(check, 12_000);
		return () => {
			controller?.abort();
			clearTimeout(timer);
			clearInterval(interval);
			window.removeEventListener("focus", schedule);
			document.removeEventListener("visibilitychange", schedule);
		};
	}, [path, enabled, editing, version, deleted, saving, state.status, refresh]);

	async function save(mode: SaveMode = "save", expectedVersion = state.version) {
		if (saving || buffer === undefined || (mode === "save" && !dirty && !conflict)) return;
		const current = active.current;
		if (!current || current.path !== path || current.buffer !== buffer) return;
		const content = format.eol === "mixed" ? encodeEditableText(format.text, format) : buffer;
		setSaving(true);
		setError("");
		try {
			const result = await saveExplorerFile(path, { content, mode, expectedVersion: mode === "save" ? expectedVersion : undefined });
			if (active.current !== current) return;
			if ("code" in result) return changed(result);
			if (mode === "save-as-copy") {
				clear();
				setBuffer(undefined);
				onDirtyChange?.(false);
			} else {
				update(content, result.version, result.size);
				setNotice("Saved");
			}
			onSaved?.(result.path);
		} catch (cause) {
			if (active.current === current) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (active.current === current) setSaving(false);
		}
	}
	function exit() {
		if (dirty && !window.confirm("Discard unsaved edits?")) return;
		clear();
		setBuffer(undefined);
		if (deleted) missing();
		else if (disk) reload();
	}
	function start(saved?: Draft) {
		discarded.current = false;
		hadDirtyEdit.current = Boolean(saved);
		baseVersion.current = saved?.baseVersion ?? state.version ?? "";
		original.current = decodeEditableText(saved?.content ?? base);
		setBuffer(saved?.content ?? base);
		if (saved && notFound) changed({ code: "target_deleted" });
		else if (saved && saved.baseVersion !== state.version && state.status === "text" && state.version) {
			changed({ code: "target_changed", current_version: state.version, disk_content: base, disk_size: state.sizeBytes });
		}
	}
	const controls = editing ? <>
		{dirty && <span className="workspace-file-pill files-unsaved">Unsaved</span>}
		<button type="button" className="workspace-file-action workspace-file-action-primary" title="Save (Cmd/Ctrl+S)"
			disabled={saving || !!disk || (!dirty && !deleted)} onClick={() => void save(deleted ? "recreate" : "save")}>{saving ? "Saving…" : "Save"}</button>
		<button type="button" className="workspace-file-action" disabled={saving} onClick={exit}>Exit</button>
	</> : canEdit && !draft && <button type="button" className="workspace-file-action" onClick={() => start()}>Edit</button>;
	const banner = <>
		{editing && original.current.eol === "mixed" && <div className="files-edit-notice" role="status">Mixed line endings will save as LF</div>}
		{editing && draftWarning && <div className="files-edit-notice" role="status">{draftWarning}</div>}
		{notice && <div className="files-edit-notice" role="status">{notice}</div>}
		{error && <div className="files-edit-error" role="alert">{error}</div>}
		{draft && <div className="files-edit-banner" role="status">
			<span>Unsaved draft available for this file.</span>
			<button type="button" onClick={() => start(draft)}>Restore draft</button>
			<button type="button" onClick={clear}>Discard draft</button>
		</div>}
		{conflict && <div className="files-edit-banner" role="alert" inert={saving}>
			{disk ? <>
				<span>File changed on disk. {disk.disk_too_large ? "Too large to compare." : disk.disk_binary ? "Binary file." : ""}</span>
				{disk.disk_content !== undefined && <button type="button" onClick={() => setCompare(!compare)}>{compare ? "Back to editor" : "Compare"}</button>}
				<button type="button" onClick={() => {
					if (disk.disk_content !== undefined && !hasLongLine(disk.disk_content)) update(disk.disk_content, disk.current_version, disk.disk_size);
					else { clear(); reload(); }
				}}>Reload from disk</button>
				<button type="button" onClick={() => void save("save", disk.current_version)}>Overwrite</button>
			</> : <>
				<span>File was deleted on disk.</span>
				<button type="button" onClick={() => void save("recreate")}>Recreate file</button>
				<button type="button" onClick={exit}>Discard</button>
			</>}
			<button type="button" onClick={() => void save("save-as-copy")}>Save as copy</button>
		</div>}
	</>;
	const editor = editing && <Suspense fallback={<div className="files-edit-notice">Loading {compare ? "comparison" : "editor"}…</div>}>
		<div hidden={compare} inert={saving} className="files-edit-buffer">
			<Editor path={path} value={format.text} onChange={text => {
				discarded.current = false;
				setBuffer(encodeEditableText(text, original.current));
			}}
				onSave={() => { if (!disk) void save(deleted ? "recreate" : "save"); }} />
		</div>
		{compare && disk?.disk_content !== undefined && <Diff disk={decodeEditableText(disk.disk_content).text} edits={format.text} />}
	</Suspense>;
	return { controls, banner, editor };
}
