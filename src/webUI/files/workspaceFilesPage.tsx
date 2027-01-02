import { isWorkspacePathWithin as inside, topLevelPaths } from "../../core";
import type { SessionAttachmentItemDTO } from "../../server";
import { pasteEntries, readClipboard, visibleRange, withoutDescendants, type ClipboardEntry, type Source } from "./workspaceBatch";
import { writeDraft } from "./textFormat";
import { downloadFile } from "./explorerClient";
import { createUploadQueue, type UploadTask } from "./uploadQueue";
import { WorkspaceUploadPanel } from "./workspaceUploadPanel";
import { ArrowLeft, FolderOpen, PanelLeft, Upload, X } from "lucide-react";
import { Component, useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { parseWorkspaceFileViewerLocation, WorkspaceFileViewerPage } from "../components/workspaceFileViewer";
import { WorkspaceTree, type WorkspaceMeta } from "./workspaceTree";
import { WorkspaceActionDialog, type BatchDialog, type DialogAction } from "./workspaceContextMenu";
import { batchDeleteExplorerPaths, chatSession, fileHref, copyExplorerPath, deleteExplorerPath, moveExplorerPath, type Entry } from "./explorerClient";
import { WorkspaceSearch, type SearchMode } from "./workspaceSearch";
import {
	attachmentHref,
	parseAttachmentLocation,
	type ActiveAttachmentTarget,
} from "./sessionAttachmentClient";
import { SessionAttachmentsSection, useSessionAttachments } from "./sessionAttachments";
import "./files.css";

const SIDEBAR_WIDTH_KEY = "nimblings:files-sidebar-width";
const DEFAULT_SIDEBAR_WIDTH = 292;
const MIN_SIDEBAR_WIDTH = 220;
const MAX_SIDEBAR_WIDTH = 480;

function readSidebarWidth() {
	try {
		const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
		if (Number.isFinite(raw) && raw >= MIN_SIDEBAR_WIDTH && raw <= MAX_SIDEBAR_WIDTH) return raw;
	} catch { /* Storage may be disabled. */ }
	return DEFAULT_SIDEBAR_WIDTH;
}

function isNarrowScreen() {
	return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches;
}

export function filesLocation(search: string): {
	explorer: boolean;
	activeFile: ReturnType<typeof parseWorkspaceFileViewerLocation>;
	activeAttachment?: ActiveAttachmentTarget;
	fullscreen?: boolean;
} {
	const params = new URLSearchParams(search);
	const explorer = params.get("files") === "1";
	const activeFile = parseWorkspaceFileViewerLocation(search);
	const activeAttachment = activeFile ? undefined : parseAttachmentLocation(search);
	const fullscreen = params.get("fullscreen") === "1";
	return {
		explorer,
		activeFile,
		...(activeAttachment ? { activeAttachment } : {}),
		...(fullscreen ? { fullscreen: true } : {}),
	};
}

export class PreviewBoundary extends Component<{ children: ReactNode; toggle: ReactNode }> {
	state = { failed: false };
	static getDerivedStateFromError() { return { failed: true }; }
	render() {
		return this.state.failed ? <section className="workspace-file-state" role="alert">
			{this.props.toggle}<h2>Preview unavailable</h2>
			<button type="button" className="text-button" onClick={() => this.setState({ failed: false })}>Retry</button>
		</section> : this.props.children;
	}
}

function parent(path = "") {
	return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

function treeRows() {
	return Array.from(document.querySelectorAll<HTMLElement>(".files-tree .files-row[data-path]"))
		.filter(row => row.getClientRects().length > 0);
}

function ancestors(path: string) {
	const result = new Set<string>();
	for (let dir = path; dir; dir = parent(dir)) result.add(dir);
	return result;
}

export function ChatLink({ tasks, leave }: { leave?: () => boolean; tasks: readonly Pick<UploadTask, "state">[] }) {
	const session = chatSession();
	const chatHref = session ? `/ui?${new URLSearchParams({ session })}` : "/ui";
	const active = tasks.some(task => ["queued", "waiting", "checking", "uploading", "saving", "cancelling"].includes(task.state));
	const [confirm, setConfirm] = useState(false);
	useEffect(() => { if (!active) setConfirm(false); }, [active]);

	return <>
		<a className="files-chat" href={chatHref} onClick={event => {
			if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
			if (!active) {
				if (leave && !leave()) event.preventDefault();
				return;
			}
			event.preventDefault();
			setConfirm(true);
		}}><ArrowLeft size={14} aria-hidden="true" /> Chat</a>
		{confirm && active && <div className="files-leave" role="alert">
			<span>Leaving may interrupt uploads.</span>
			<a href={chatHref} target="_blank" rel="noopener noreferrer" onClick={() => setConfirm(false)}>Open Chat in new tab</a>
			<a href={chatHref} onClick={event => { if (leave && !leave()) event.preventDefault(); }}>Leave anyway</a>
			<button type="button" onClick={() => setConfirm(false)}>Stay</button>
		</div>}
	</>;
}

export default function WorkspaceFilesPage() {
	const [{ explorer, activeFile, activeAttachment, fullscreen }, updateLocation] = useState(() => filesLocation(location.search));
	const currentUrlRef = useRef(location.href);
	const viewerGeneration = useRef(0);
	const generation = viewerGeneration.current;
	const [dirty, setDirty] = useState(false);
	const dirtyRef = useRef(false);
	const discardEditRef = useRef<(() => void) | null>(null);
	const editRevision = useRef(0);
	const reportDirty = useCallback((value: boolean) => {
		dirtyRef.current = value;
		if (value) editRevision.current++;
		setDirty(value);
	}, []);
	const setLocation = useCallback((next: ReturnType<typeof filesLocation>) => {
		currentUrlRef.current = location.href;
		viewerGeneration.current++;
		updateLocation(next);
	}, []);
	const [workspaceMeta, setWorkspaceMeta] = useState<WorkspaceMeta>();
	const [clipboard, setClipboard] = useState<ClipboardEntry | null>(null);
	const clipboardKey = workspaceMeta && "nimblings.files.clipboard:" + workspaceMeta.root;
	const [dialog, setDialog] = useState<DialogAction>();
	const [notice, setNotice] = useState("");
	const [failure, setFailure] = useState("");
	const running = useRef(false);
	useEffect(() => {
		if (!clipboardKey) return;
		try {
			setClipboard(readClipboard(sessionStorage.getItem(clipboardKey)));
		} catch { setClipboard(null); }
	}, [clipboardKey]);
	function remember(item: ClipboardEntry | null) {
		setClipboard(item);
		if (!clipboardKey) return;
		try {
			if (item) sessionStorage.setItem(clipboardKey, JSON.stringify(item));
			else sessionStorage.removeItem(clipboardKey);
		} catch { /* Storage may be disabled. */ }
	}
	useEffect(() => {
		if (!notice) return;
		const timer = window.setTimeout(() => setNotice(""), 2400);
		return () => window.clearTimeout(timer);
	}, [notice]);
	const [narrow, setNarrow] = useState(isNarrowScreen);
	const [desktopOpen, setDesktopOpen] = useState(explorer);
	const [mobileOpen, setMobileOpen] = useState(() => explorer && (!activeFile || Boolean(activeAttachment)));
	const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
	const [refresh, setRefresh] = useState(0);
	const [previewRevision, setPreviewRevision] = useState(0);
	const [selectedDirectory, select] = useState(() => parent(activeFile?.path));
	const [selectedPaths, setSelectedPaths] = useState(new Set<string>());
	const [selectMode, setSelectMode] = useState(false);
	const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);
	const sessionId = activeAttachment?.sessionId ?? chatSession() ?? undefined;
	const sessionAttachments = useSessionAttachments(explorer, sessionId, activeAttachment?.artifactId);
	const clearSelection = useCallback(() => {
		setSelectedPaths(new Set());
		setSelectionAnchor(null);
		setSelectMode(false);
	}, []);
	function selectPath(path: string, shift: boolean) {
		if (shift) {
			const rows = treeRows().map(row => row.dataset.path!);
			setSelectedPaths(new Set(visibleRange(rows, selectionAnchor, path)));
			if (!selectionAnchor || !rows.includes(selectionAnchor)) setSelectionAnchor(path);
		} else {
			const next = new Set(selectedPaths);
			if (!next.delete(path)) next.add(path);
			setSelectedPaths(next);
			setSelectionAnchor(path);
		}
	}
	const [expandedDirectories, expand] = useState(() => ancestors(selectedDirectory));
	const [target, setTarget] = useState<{ path: string; token: number; focus?: boolean } | undefined>(() =>
		explorer && activeFile ? { path: activeFile.path, token: 1, focus: false } : undefined,
	);
	const revealToken = useRef(explorer && activeFile ? 1 : 0);
	const [searchMode, setSearchMode] = useState<SearchMode>();
	const searchInput = useRef<HTMLInputElement>(null);
	const emptyPicker = useRef<HTMLInputElement>(null);

	const open = narrow ? mobileOpen : desktopOpen;
	function setOpen(next: boolean) {
		if (narrow) setMobileOpen(next);
		else setDesktopOpen(next);
	}

	useEffect(() => {
		if (searchMode) {
			clearSelection();
			if (open) searchInput.current?.focus();
		}
	}, [open, searchMode, clearSelection]);

	const onOpenSidebar = useEffectEvent(openSidebar);
	useEffect(() => {
		function shortcut(event: KeyboardEvent) {
			if (!(event.metaKey || event.ctrlKey) || event.altKey || event.defaultPrevented) return;
			const target = event.target;
			if (target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea"))) return;
			const key = event.key.toLowerCase();
			const mode = event.shiftKey ? key === "f" && "Text" : key === "p" && "Files";
			if (!mode || document.querySelector("dialog[open]")) return;
			event.preventDefault();
			onOpenSidebar();
			setSearchMode(mode);
			searchInput.current?.focus();
		}
		window.addEventListener("keydown", shortcut);
		return () => window.removeEventListener("keydown", shortcut);
	}, []);

	const activePathRef = useRef(activeFile?.path);
	activePathRef.current = activeFile?.path;
	const [directories] = useState(() => new Map<string, () => void>());
	const [uploads] = useState(() => createUploadQueue(
		path => directories.get(path)?.(),
		result => {
			if (result.path === activePathRef.current) setRefresh(revision => revision + 1);
		},
	));
	const uploadTasks = useSyncExternalStore(uploads.subscribe, uploads.snapshot, uploads.snapshot);

	const workspaceScope = workspaceMeta?.root;
	useEffect(() => {
		if (!explorer || !workspaceScope) return;
		uploads.restore(workspaceScope);
		return uploads.stop;
	}, [explorer, uploads, workspaceScope]);

	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const media = window.matchMedia("(max-width: 767px)");
		const sync = () => {
			setNarrow(media.matches);
			if (media.matches && activePathRef.current) setMobileOpen(false);
		};
		media.addEventListener("change", sync);
		return () => media.removeEventListener("change", sync);
	}, []);

	function leave() {
		if (!dirtyRef.current) return true;
		if (!window.confirm("Discard unsaved edits and leave this file?")) return false;
		discardEditRef.current?.();
		if (workspaceMeta && activeFile) writeDraft(`nimblings.files.draft:${workspaceMeta.root}:${activeFile.path}`);
		reportDirty(false);
		return true;
	}
	useEffect(() => {
		if (!dirty) return;
		function warn(event: BeforeUnloadEvent) {
			event.preventDefault();
			event.returnValue = true;
		}
		window.addEventListener("beforeunload", warn, true);
		return () => window.removeEventListener("beforeunload", warn, true);
	}, [dirty]);
	const onLeave = useEffectEvent(leave);
	const handleEscape = useEffectEvent(() => {
		if (selectedPaths.size || selectMode) clearSelection();
		else if (clipboard && !running.current) remember(null);
		else if (isNarrowScreen()) setMobileOpen(false);
	});
	useEffect(() => {
		function navigate() {
			if (!onLeave()) {
				history.pushState(null, "", currentUrlRef.current);
				return;
			}
			const next = filesLocation(location.search);
			const dir = parent(next.activeFile?.path);
			setLocation(next);
			select(dir);
			expand(previous => new Set([...previous, ...ancestors(dir)]));
			if (next.explorer && next.activeFile) {
				setTarget({ path: next.activeFile.path, token: ++revealToken.current, focus: false });
			} else {
				setTarget(undefined);
			}
			if (!next.explorer) { setDesktopOpen(false); setMobileOpen(false); }
		}
		function closeDrawer(event: KeyboardEvent) {
			if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open], .files-menu")) handleEscape();
		}
		window.addEventListener("keydown", closeDrawer);
		window.addEventListener("popstate", navigate);
		return () => {
			window.removeEventListener("keydown", closeDrawer);
			window.removeEventListener("popstate", navigate);
		};
	}, [setLocation]);
	useEffect(() => {
		if (!activeFile && !activeAttachment) document.title = `Files · ${workspaceMeta?.name || "Nimblings"}`;
	}, [activeFile, activeAttachment, workspaceMeta]);

	const stopResize = useRef<(() => void) | undefined>(undefined);
	useEffect(() => () => stopResize.current?.(), []);
	function startResize(event: React.PointerEvent<HTMLHRElement>) {
		if (narrow) return;
		event.preventDefault();
		stopResize.current?.();
		const { currentTarget: handle, pointerId, clientX } = event;
		handle.setPointerCapture(pointerId);
		let width = sidebarWidth;
		function move(event: PointerEvent) {
			if (event.pointerId !== pointerId) return;
			width = Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(sidebarWidth + event.clientX - clientX)));
			setSidebarWidth(width);
		}
		function stop(event?: Event) {
			if (stopResize.current !== stop || (event && "pointerId" in event && event.pointerId !== pointerId)) return;
			stopResize.current = undefined;
			handle.removeEventListener("pointermove", move);
			handle.removeEventListener("pointerup", stop);
			handle.removeEventListener("pointercancel", stop);
			handle.removeEventListener("lostpointercapture", stop);
			window.removeEventListener("blur", stop);
			if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
			try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width)); } catch { /* Storage may be disabled. */ }
		}
		stopResize.current = stop;
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", stop);
		handle.addEventListener("pointercancel", stop);
		handle.addEventListener("lostpointercapture", stop);
		window.addEventListener("blur", stop);
	}
	function resetSidebarWidth() {
		setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
		try { localStorage.removeItem(SIDEBAR_WIDTH_KEY); } catch { /* Storage may be disabled. */ }
	}

	function openSidebar() {
		if (!explorer) {
			history.replaceState(null, "", fileHref(activeFile?.path, activeFile?.line));
			setLocation({ explorer: true, activeFile });
		}
		setOpen(true);
	}
	function reveal(dir: string) {
		openSidebar();
		setSearchMode(undefined);
		select(dir);
		expand(previous => new Set([...previous, ...ancestors(dir)]));
	}
	function revealPath(path: string, kind: "file" | "dir") {
		reveal(kind === "dir" ? path : parent(path));
		setTarget({ path, token: ++revealToken.current });
	}
	function openFile(path: string, line?: number) {
		if (!leave()) return;
		showFile(path, line);
	}
	function openAttachment(item: SessionAttachmentItemDTO) {
		if (!sessionId || !leave()) return;
		setTarget(undefined);
		if (activeAttachment?.artifactId === item.artifact_id && activeAttachment.sessionId === sessionId) {
			viewerGeneration.current++;
			setPreviewRevision(revision => revision + 1);
		} else {
			history.pushState(null, "", attachmentHref(sessionId, item.artifact_id));
			setLocation({
				explorer: true,
				activeFile: undefined,
				activeAttachment: { sessionId, artifactId: item.artifact_id },
			});
		}
		if (narrow) setMobileOpen(false);
	}
	function showFile(path: string, line?: number) {
		const dir = parent(path);
		setTarget(current => (current?.path === path ? current : undefined));
		if (path === activeFile?.path && line === activeFile.line && !activeAttachment) {
			viewerGeneration.current++;
			setPreviewRevision(revision => revision + 1);
		} else {
			history.pushState(null, "", fileHref(path, line));
			setLocation({ explorer: true, activeFile: { path, line } });
		}
		select(dir);
		expand(previous => new Set([...previous, ...ancestors(dir)]));
		if (narrow) setMobileOpen(false);
	}
	function confirmChanges(paths: string[]) {
		return !dirtyRef.current || !paths.some(path => inside(activeFile?.path, path))
			|| window.confirm("Discard unsaved edits and continue?");
	}

	// Only successful moves/deletions change path identity. Null means deleted.
	function reconcile(changes: Map<string, string | null>, revision: number, dir?: string, cutFailures?: Source[]) {
		const roots = [...changes.keys()];
		const affected = (path: string) => roots.find(root => inside(path, root));
		function remap(path: string) {
			const root = affected(path);
			if (!root) return path;
			const to = changes.get(root);
			return to ? to + path.slice(root.length) : null;
		}
		if (activeFile && affected(activeFile.path) && generation === viewerGeneration.current &&
			(!dirtyRef.current || revision === editRevision.current)) {
			if (dirtyRef.current) discardEditRef.current?.();
			if (dirtyRef.current && workspaceMeta) writeDraft(`nimblings.files.draft:${workspaceMeta.root}:${activeFile.path}`);
			reportDirty(false);
			const path = remap(activeFile.path);
			const next = path ? { ...activeFile, path } : undefined;
			history.replaceState(null, "", fileHref(next?.path, next?.line));
			setLocation({ explorer: true, activeFile: next });
		}
		select(current => {
			const root = affected(current);
			return root ? remap(current) ?? parent(root) : dir ?? current;
		});
		expand(previous => {
			const next = ancestors(dir ?? "");
			for (const path of previous) {
				const mapped = remap(path);
				if (mapped) next.add(mapped);
			}
			return next;
		});
		if (clipboard && cutFailures) {
			remember(cutFailures.length ? { ...clipboard, entries: cutFailures } : null);
		} else if (clipboard && clipboard.entries.some(entry => affected(entry.path))) {
			const entries = clipboard.entries.flatMap(entry => {
				const path = remap(entry.path);
				return path ? [{ ...entry, path, name: path.split("/").at(-1)! }] : [];
			});
			remember(entries.length ? { ...clipboard, entries } : null);
		}
	}

	function refreshParents(paths: string[], dir?: string) {
		const parents = new Set(paths.map(parent));
		if (dir !== undefined) parents.add(dir);
		for (const path of parents) directories.get(path)?.();
	}

	async function paste(dir: string) {
		if (!clipboard || running.current) return;
		running.current = true;
		const revision = editRevision.current;
		try {
			const result = await pasteEntries(clipboard, dir, confirmChanges);
			if (!result) return;
			const { paths, moved, failed, summary } = result;
			refreshParents(paths, dir);
			reconcile(moved, revision, dir, clipboard.mode === "cut" ? failed : undefined);
			(failed.length ? setFailure : setNotice)(summary);
		} finally { running.current = false; }
	}

	async function removeBatch(batch: BatchDialog) {
		if (running.current) return;
		const { paths, permanent, previous = [] } = batch;
		const revision = editRevision.current;
		if ((batch.revision !== revision || batch.generation !== generation) && !confirmChanges(paths)) return;
		running.current = true;
		try {
			const { deleted, failed } = await batchDeleteExplorerPaths(paths, permanent);
			refreshParents(paths);
			reconcile(new Map(deleted.map(item => [item.path, null])), revision);
			const retry = failed.filter(item => !permanent && item.code === "trash_unavailable").map(item => item.path);
			const errors = [...previous, ...failed.filter(item => permanent || item.code !== "trash_unavailable")];
			const remaining = [...errors.map(item => item.path), ...retry];
			setSelectedPaths(new Set(remaining));
			setSelectionAnchor(null);
			if (!remaining.length) setSelectMode(false);
			const count = deleted.length + (deleted.length === 1 ? " item" : " items");
			const summary = permanent ? "Deleted " + count + " permanently" : "Moved " + count + " to Trash";
			const first = errors[0] ?? failed[0];
			if (first) setFailure(summary + " · " + remaining.length + " failed: " + first.path + ": " + first.message);
			else { setFailure(""); setNotice(summary); }
			setDialog(retry.length ? { action: "Batch delete", permanent: true, paths: retry, previous: errors, revision, generation } : undefined);
		} finally { running.current = false; }
	}

	function batchAction(action: string) {
		if (action === "Clear" || action === "Clear selection") return clearSelection();
		if (running.current) return;
		setFailure("");
		const paths = topLevelPaths(selectedPaths);
		if (action === "Download selected as ZIP") return void downloadFile(paths).catch(error => setFailure(error.message));
		if (action === "Delete" && paths.length > 200) return setFailure("Select at most 200 items to delete.");
		const rows = new Map(treeRows().map(row => [row.dataset.path, row.dataset.kind]));
		const entries: Source[] = [];
		for (const path of paths) {
			const kind = rows.get(path);
			if (kind !== "dir" && kind !== "file") return setFailure("Selection changed. Refresh and select the items again.");
			entries.push({ path, name: path.split("/").at(-1)!, kind });
		}
		if (action === "Delete") return setDialog({ action: "Batch delete", paths });
		remember({ version: 2, mode: action === "Cut" ? "cut" : "copy", entries });
		clearSelection();
	}

	async function change(action: string, entry: Entry, dir?: string, name?: string, permanent = false) {
		if (running.current) return;
		const from = entry.path;
		const copy = action === "Duplicate";
		const revision = editRevision.current;
		if (!copy && !confirmChanges([from])) return;
		running.current = true;
		setFailure("");
		setNotice("");
		try {
			let to: string | undefined;
			if (action === "Delete") {
				const result = await deleteExplorerPath(from, permanent);
				setNotice(result.trashed ? "Moved to Trash" : "Deleted permanently");
			} else if (copy) {
				const result = await copyExplorerPath({ from, to_dir: dir });
				to = result.path;
				setNotice(result.skipped_symlinks ? "Copied · Skipped " + result.skipped_symlinks + " symlinks" : "Copied");
			} else {
				const result = await moveExplorerPath({ from, to_dir: dir, new_name: name });
				to = result.path;
				if (result.moved === false) {
					setDialog(undefined);
					return;
				}
				setNotice(action === "Rename" ? "Renamed" : "Moved");
			}
			setDialog(undefined);
			refreshParents([from], dir);
			reconcile(copy ? new Map() : new Map([[from, to ?? null]]), revision, dir);
			if (!copy && selectedPaths.size) clearSelection();
		} finally { running.current = false; }
	}

	function act(action: string, entry?: Entry, dir?: string) {
		setFailure("");
		if (running.current) return;
		setNotice("");
		if (action === "Clear") return remember(null);
		if (action === "Paste") return void paste(dir ?? selectedDirectory).catch(error => setFailure(error.message));
		if (!entry) return;
		if (action === "Copy" || action === "Cut") {
			const { path, name, kind } = entry;
			if (kind === "dir" || kind === "file") remember({ version: 2, mode: action === "Cut" ? "cut" : "copy", entries: [{ path, name, kind }] });
			return;
		}
		if (action === "Rename" || action === "Delete") return setDialog({ action, entry });
		void change(action, entry, dir).catch(error => setFailure(error.message));
	}

	const leaveRef = useRef(leave);
	leaveRef.current = leave;
	function handleCreated(entry: Entry, kind: "file" | "dir", options?: { open: boolean }) {
		const shouldOpen = options?.open !== false;
		if (kind !== "file") {
			if (shouldOpen) {
				reveal(parent(entry.path));
				setTarget({ path: entry.path, token: ++revealToken.current });
			} else {
				setNotice(`Created ${entry.name}`);
			}
			return;
		}
		if (shouldOpen && leaveRef.current()) {
			reveal(parent(entry.path));
			setTarget({ path: entry.path, token: ++revealToken.current });
			showFile(entry.path);
		} else {
			setNotice(`Created ${entry.name}`);
		}
	}

	const clearInitialFullscreen = useCallback(() => {
		const params = new URLSearchParams(location.search);
		if (!params.has("fullscreen")) return;
		params.delete("fullscreen");
		const nextUrl = `/ui?${params.toString()}`;
		history.replaceState(null, "", nextUrl);
		currentUrlRef.current = location.href;
		updateLocation(previous => (previous.fullscreen ? { ...previous, fullscreen: false } : previous));
	}, []);

	const chatLink = <ChatLink tasks={uploadTasks} leave={leave} />;
	const mainChat = !explorer || !open ? chatLink : null;
	const toggle = <button type="button" className="workspace-file-action" aria-label="Toggle files" aria-expanded={open}
		title={open ? "Hide file tree" : "Show file tree"}
		onClick={() => open ? setOpen(false) : openSidebar()}><PanelLeft size={16} /></button>;
	return <div className={`files-shell${uploadTasks.length ? " has-uploads" : ""}`} style={{ "--files-sidebar-width": `${sidebarWidth}px` } as CSSProperties}>
		{narrow && open && <button type="button" className="files-shade" aria-label="Close files" onClick={() => setMobileOpen(false)} />}
		{explorer && <aside className="files-sidebar" hidden={!open}>
			<WorkspaceTree selectedPaths={selectedPaths} selectMode={selectMode} onSelectPath={selectPath} onBatch={batchAction}
				onToggleMode={() => selectMode ? clearSelection() : setSelectMode(true)} open={open} reveal={open && !searchMode ? target : undefined}
				onRevealed={token => setTarget(current => (token === undefined || current?.token === token ? undefined : current))}
				onRevealFailed={path => setNotice(`Could not locate ${path.split("/").at(-1) ?? path} in the first 10 pages; use Filter to jump to it.`)}
				clipboard={clipboard} onAction={act} workspaceMeta={workspaceMeta} onWorkspace={setWorkspaceMeta} chatLink={open && chatLink}
				directories={directories} upload={uploads.enqueue} selected={selectedDirectory} active={activeFile?.path}
				getViewerGeneration={() => viewerGeneration.current} expanded={expandedDirectories}
				close={<button type="button" className="files-close text-button" aria-label="Close drawer" onClick={() => setOpen(false)}><X size={16} /></button>}
				onSearch={active => setSearchMode(active ? searchMode ?? "Files" : undefined)}
				search={searchMode && <WorkspaceSearch mode={searchMode} setMode={setSearchMode} input={searchInput} onOpenFile={openFile} onReveal={revealPath} />}
				onFile={openFile} onCreated={handleCreated} onDirectory={dir => {
					if (!dir) { select(""); return; }
					if (expandedDirectories.has(dir) && selectedDirectory !== dir) {
						select(dir);
						return;
					}
					const collapsing = expandedDirectories.has(dir);
					if (collapsing) {
						setSelectedPaths(previous => withoutDescendants(previous, dir));
						if (selectionAnchor?.startsWith(dir + "/")) setSelectionAnchor(null);
					}
					select(collapsing ? parent(dir) : dir);
					expand(previous => {
						const next = new Set(previous);
						if (!next.delete(dir)) next.add(dir);
						return next;
					});
				}} />
			{sessionId && (
				<SessionAttachmentsSection
					sessionId={sessionId}
					items={sessionAttachments.items}
					loading={sessionAttachments.loading}
					loadingMore={sessionAttachments.loadingMore}
					hasMore={sessionAttachments.hasMore}
					error={sessionAttachments.error}
					loadMoreError={sessionAttachments.loadMoreError}
					activeAttachmentId={activeAttachment?.artifactId}
					onSelect={openAttachment}
					onLoadMore={sessionAttachments.loadMore}
					onRetry={sessionAttachments.retry}
				/>
			)}
			{!narrow && open && <hr className="files-resizer" aria-orientation="vertical" aria-label="Resize file sidebar"
				aria-valuenow={sidebarWidth} aria-valuemin={MIN_SIDEBAR_WIDTH} aria-valuemax={MAX_SIDEBAR_WIDTH}
				title="Drag to resize · Double-click to reset"
				onPointerDown={startResize} onDoubleClick={resetSidebarWidth} />}
		</aside>}
		<div className="files-content" key={JSON.stringify([explorer, activeFile, activeAttachment, previewRevision])}>
			<PreviewBoundary toggle={<>{mainChat}{toggle}</>}>
				{activeAttachment ? (
					(sessionAttachments.loading || sessionAttachments.resolvingTarget) && !sessionAttachments.resolvedAttachment ? (
						<div className="workspace-file-page">
							<header className="workspace-file-header">
								<div className="workspace-file-identity">
									{mainChat}{toggle}
									<span className="files-empty-title">Chat attachment</span>
								</div>
							</header>
							<main className="workspace-file-body">
								<section className="workspace-file-state" role="status">Loading attachment…</section>
							</main>
						</div>
					) : (sessionAttachments.error || sessionAttachments.targetError) && !sessionAttachments.resolvedAttachment ? (
						<div className="workspace-file-page">
							<header className="workspace-file-header">
								<div className="workspace-file-identity">
									{mainChat}{toggle}
									<span className="files-empty-title">Chat attachment</span>
								</div>
							</header>
							<main className="workspace-file-body">
								<section className="workspace-file-state" role="alert">
									<h2>Could not load attachments</h2>
									<p>{sessionAttachments.error || sessionAttachments.targetError}</p>
									<button
										type="button"
										className="workspace-file-action"
										onClick={sessionAttachments.error ? sessionAttachments.retry : sessionAttachments.retryTarget}
									>
										Retry
									</button>
								</section>
							</main>
						</div>
					) : (
						<WorkspaceFileViewerPage
							path={sessionAttachments.resolvedAttachment?.filename ?? activeAttachment.artifactId}
							accessMode="attachment"
							attachment={sessionAttachments.resolvedAttachment}
							initialFullscreen={fullscreen}
							onExitInitialFullscreen={clearInitialFullscreen}
							onAttachmentUnavailable={sessionAttachments.markUnavailable}
							workspaceName={workspaceMeta?.name}
							chatLink={mainChat}
							treeToggle={toggle}
							onReload={() => { viewerGeneration.current++; }}
						/>
					)
				) : activeFile ? <WorkspaceFileViewerPage {...activeFile} accessMode={explorer ? "explorer" : "reference"}
					initialFullscreen={fullscreen}
					onExitInitialFullscreen={clearInitialFullscreen}
					workspaceRoot={workspaceMeta?.root} onDirtyChange={reportDirty} discardRef={discardEditRef} refresh={refresh}
					onReload={() => { viewerGeneration.current++; }}
					onSaved={path => {
						directories.get(parent(path))?.();
						if (path !== activeFile.path && generation === viewerGeneration.current && !dirtyRef.current) showFile(path);
					}}
					workspaceName={workspaceMeta?.name} chatLink={mainChat} treeToggle={toggle} onDirectory={reveal} onReveal={path => revealPath(path, "file")} />
					: <div className="workspace-file-page">
						<header className="workspace-file-header">
							<div className="workspace-file-identity">
								{mainChat}{toggle}
								<span className="files-empty-title">Workspace Files</span>
							</div>
						</header>
						<main className="files-empty">
							<div className="files-empty-card">
								<FolderOpen size={30} strokeWidth={1.6} aria-hidden="true" />
								<h2>Workspace files</h2>
								<p>Select a file from the sidebar to preview, or upload files to <code>{selectedDirectory ? `/${selectedDirectory}` : "/"}</code>.</p>
								<div className="files-empty-actions">
									{!open && <button type="button" className="workspace-file-action" onClick={() => reveal(selectedDirectory)}>
										<PanelLeft size={14} /> Browse files
									</button>}
									<input ref={emptyPicker} type="file" hidden multiple onChange={event => {
										uploads.enqueue(Array.from(event.currentTarget.files ?? []), selectedDirectory);
										event.currentTarget.value = "";
									}} />
									<button type="button" className="workspace-file-action workspace-file-action-primary" onClick={() => emptyPicker.current?.click()}>
										<Upload size={14} /> Upload files
									</button>
								</div>
							</div>
						</main>
					</div>}
			</PreviewBoundary>
		</div>
		{dialog && <WorkspaceActionDialog key={dialog.action === "Batch delete" && dialog.permanent ? "permanent" : dialog.action} dialog={dialog} close={() => setDialog(undefined)}
			submit={(name, permanent) => dialog.action === "Batch delete" ? removeBatch(dialog) : change(dialog.action, dialog.entry, undefined, name, permanent)} />}
		{(notice || failure) && <div className="files-toast" role={failure ? "alert" : "status"}>
			{failure || notice}
			{failure && <button type="button" className="text-button" onClick={() => setFailure("")}>Dismiss</button>}
		</div>}
		{explorer && <WorkspaceUploadPanel queue={uploads} open={(path, directory) => directory ? revealPath(path, "dir") : openFile(path)} />}
	</div>;
}
