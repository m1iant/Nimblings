import { droppedSources } from "./folderSelection";
import { uploadSource, folderUploads, type UploadSource } from "./folderUploadSource";
import type { ClipboardEntry } from "./workspaceBatch";
import { FilePlus2, Download, ListChecks, Scissors, Trash2, Check, ChevronDown, ChevronRight, Copy, FileText, Folder, FolderOpen, FolderPlus, Link2, MoreHorizontal, RefreshCw, Upload, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { WorkspaceContextMenu, type MenuTarget } from "./workspaceContextMenu";
import { createFile, createFolder, downloadFile, fileHref, listDirectory, type Entry, type Listing } from "./explorerClient";

export type WorkspaceMeta = { root: string; name: string };

const dragType = "application/x-nimblings-path";

type TreeProps = {
	selectedPaths?: Set<string>;
	selectMode?: boolean;
	onToggleMode?(): void;
	onSelectPath?(path: string, shift: boolean): void;
	onBatch?(action: string): void;
	open?: boolean;
	reveal?: { path: string; token: number; focus?: boolean };
	onRevealed?(token?: number): void;
	onRevealFailed?(path: string): void;
	clipboard?: ClipboardEntry | null;
	onAction?(action: string, entry?: Entry, directory?: string): void;
	onMenu?(target: MenuTarget): void;
	workspaceMeta?: WorkspaceMeta;
	onWorkspace(meta: WorkspaceMeta): void;
	chatLink: ReactNode;
	selected: string;
	directories: Map<string, () => void>;
	upload(files: UploadSource[], directory: string): void;
	active?: string;
	expanded: Set<string>;
	onFile(path: string): void;
	onCreated?(entry: Entry, kind: "file" | "dir", options?: { open: boolean }): void;
	onDirectory(path: string): void;
	close: ReactNode;
	search?: ReactNode;
	onSearch?(active: boolean): void;
	getViewerGeneration?(): number;
};
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function dropFolder(target: EventTarget) {
	return target instanceof Element ? target.closest<HTMLElement>("[data-folder]")?.dataset.folder : undefined;
}

export function WorkspaceRoot({ root, name, onError }: WorkspaceMeta & { onError(message: string): void }) {
	const [copied, setCopied] = useState(false);
	async function copy() {
		try {
			await navigator.clipboard.writeText(root);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		} catch {
			onError("Could not copy workspace path.");
		}
	}
	return <div className="files-root" title={root}>
		<strong>{name || "Workspace"}</strong>
		<span>{root.replace(/^\/(?:Users|home)\/[^/]+\//, "~/")}</span>
		{root && <button type="button" aria-label="Copy workspace absolute path"
			title={copied ? "Copied" : "Copy workspace absolute path"} onClick={copy}>
			{copied ? <Check size={13} /> : <Copy size={13} />}
		</button>}
	</div>;
}

export function internalMove(data: Pick<DataTransfer, "types" | "getData">, dir?: string): Entry | undefined {
	if (dir === undefined || data.types.includes("Files") || !data.types.includes(dragType)) return;
	try {
		const { path, kind } = JSON.parse(data.getData(dragType));
		if (!path || typeof path !== "string" || (kind !== "dir" && kind !== "file")) return;
		const parts = path.split("/");
		const name = parts.pop()!;
		if (dir !== path && !dir.startsWith(path + "/") && dir !== parts.join("/")) return { path, kind, name };
	} catch { return; }
}

export function treeShortcut(event: React.KeyboardEvent) {
	const target = event.target as HTMLElement;
	if (target.isContentEditable || target.closest("input:not([type=checkbox]), textarea, select, [contenteditable=true]") ||
		window.getSelection()?.isCollapsed === false || event.altKey || event.shiftKey) return;
	if (event.metaKey || event.ctrlKey) {
		switch (event.key.toLowerCase()) {
			case "c": return "Copy";
			case "x": return "Cut";
			case "v": return "Paste";
		}
	} else {
		switch (event.key) {
			case "F2": return "Rename";
			case "Backspace": case "Delete": return "Delete";
			case "Escape": return "Clear";
		}
	}
}

export function WorkspaceTree(props: TreeProps) {
	const [menu, setMenu] = useState<MenuTarget>();
	const folderPicker = useRef<HTMLInputElement>(null);
	const uploadTarget = useRef<string>(undefined);
	const [dragging, setDragging] = useState(false);
	const [hover, setHover] = useState<string>();
	const picker = useRef<HTMLInputElement>(null);
	const createInput = useRef<HTMLInputElement>(null);
	const createReq = useRef(0);
	const [creating, setCreating] = useState<"file" | "dir" | null>(null);
	const [createParent, setCreateParent] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const segments = props.selected ? props.selected.split("/") : [];
	const targetLabel = props.selected ? `/${props.selected}` : "/";
	const dropTarget = hover ?? props.selected;
	const count = props.selectedPaths?.size ?? 0;
	const batchMenu = count > 1 && menu?.entry && props.selectedPaths?.has(menu.entry.path);
	const entries = props.clipboard?.entries;

	useEffect(() => {
		if (!props.open) setMenu(undefined);
	}, [props.open]);
	useEffect(() => {
		if (createParent !== props.selected) {
			createReq.current++;
			setCreating(null);
			setBusy(false);
		} else if (creating) {
			createInput.current?.focus();
		}
	}, [creating, createParent, props.selected]);

	function pick(dir: string) {
		uploadTarget.current = dir;
		picker.current?.click();
	}
	function cancelCreate() {
		createReq.current++;
		setCreating(null);
		setBusy(false);
		setError("");
	}
	function startCreate(kind: "file" | "dir", dir = props.selected, toggle = true) {
		createReq.current++;
		setBusy(false);
		if (dir !== props.selected) props.onDirectory(dir);
		const closing = toggle && creating === kind && createParent === dir;
		setCreateParent(dir);
		setCreating(closing ? null : kind);
		setError("");
	}
	async function choose(action: string, entry?: Entry) {
		const dir = entry?.path ?? "";
		setError("");
		try {
			switch (action) {
				case "New file": case "New file in root":
					startCreate("file", dir, false);
					break;
				case "New folder": case "New folder in root":
					startCreate("dir", dir, false);
					break;
				case "Upload here": case "Upload to root": pick(dir); break;
				case "Refresh": props.directories.get("")?.(); break;
				case "Open": props.onFile(dir); break;
				case "Open in new tab": window.open(fileHref(dir), "_blank", "noopener,noreferrer"); break;
				case "Copy relative path": await navigator.clipboard.writeText(dir); break;
				case "Copy absolute path": await navigator.clipboard.writeText(props.workspaceMeta!.root.replace(/\/$/, "") + "/" + dir); break;
				case "Download as ZIP": await downloadFile([dir]); break;
				case "Download": await downloadFile(dir); break;
				default: props.onAction?.(action, entry, action === "Paste" ? dir : undefined);
			}
		} catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
	}

	const latestActive = useRef(props.active);
	latestActive.current = props.active;

	async function submit(name: string) {
		const parent = createParent;
		const kind = creating;
		if (!kind) return;
		const reqId = ++createReq.current;
		const submittedGeneration = props.getViewerGeneration?.();
		const submittedActive = latestActive.current;
		setBusy(true);
		setError("");
		try {
			const created = kind === "file" ? await createFile(parent, name) : await createFolder(parent, name);
			props.directories.get(parent)?.();
			if (reqId !== createReq.current) return;
			setCreating(null);
			const open = submittedGeneration !== undefined
				? props.getViewerGeneration?.() === submittedGeneration
				: latestActive.current === submittedActive;
			if (props.onCreated) props.onCreated(created, kind, { open });
			else if (kind === "file" && open) props.onFile(created.path);
		} catch (cause) {
			if (reqId === createReq.current) {
				setError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			if (reqId === createReq.current) setBusy(false);
		}
	}
	return <fieldset className={`files-drop${dragging ? " is-dragging" : ""}`} aria-label="Workspace files and uploads"
		onDragOver={event => {
			if (!event.dataTransfer.types.includes("Files")) {
				const dir = dropFolder(event.target);
				if (!event.dataTransfer.types.includes(dragType)) return;
				setHover(dir);
				if (dir === undefined) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "move";
				return;
			}
			event.preventDefault();
			event.dataTransfer.dropEffect = "copy";
			setDragging(true);
			setHover(dropFolder(event.target));
		}}
		onDragEnd={() => setHover(undefined)}
		onDragLeave={event => {
			if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
				setDragging(false);
				setHover(undefined);
			}
		}}
		onDrop={event => {
			event.preventDefault();
			setDragging(false);
			setHover(undefined);
			if (!event.dataTransfer.types.includes("Files")) {
				const dir = dropFolder(event.target);
				const entry = internalMove(event.dataTransfer, dir);
				if (entry) props.onAction?.("Move", entry, dir);
				return;
			}
			const target = dropFolder(event.target) ?? props.selected;
			void droppedSources(event.dataTransfer).then(({ sources, skippedCount }) => {
				setError(skippedCount ? `Skipped ${skippedCount} protected or invalid entries.` : "");
				props.upload(sources.map(uploadSource), target);
			}).catch(error => setError(String(error)));
		}}>
		<header className="files-tools">
			<div className="files-tools-bar">
				{props.chatLink}
				<input ref={picker} type="file" hidden multiple onChange={event => {
					props.upload(Array.from(event.currentTarget.files ?? []), uploadTarget.current ?? props.selected);
					event.currentTarget.value = "";
				}} />
				<button type="button" className="text-button files-upload-btn" aria-label="Upload" title={`Upload files to ${targetLabel}`}
					onClick={() => pick(props.selected)}><Upload size={14} aria-hidden="true" /><span>Upload</span></button>
				<input ref={folderPicker} hidden type="file" {...{ webkitdirectory: "" }} onChange={event => {
					try {
						const {files, skippedCount} = folderUploads(event.currentTarget.files ?? []);
						setError(skippedCount ? `Skipped ${skippedCount} protected or invalid entries.` : "");
						props.upload(files, uploadTarget.current ?? props.selected);
					}
					catch (error) { setError(String(error)); }
					event.currentTarget.value = "";
				}} />
				<button type="button" className="text-button files-tool-icon" aria-label="Upload folder" title="Upload folder"
					onClick={() => { uploadTarget.current = props.selected; folderPicker.current?.click(); }}><Folder size={14} /></button>
				<button type="button" className="text-button files-tool-icon" aria-label="New file" aria-expanded={creating === "file"}
					title={`New file in ${targetLabel}`} onClick={() => startCreate("file")}>
					<FilePlus2 size={15} aria-hidden="true" />
				</button>
				<button type="button" className="text-button files-tool-icon" aria-label="New folder" aria-expanded={creating === "dir"}
					title={`New folder in ${targetLabel}`} onClick={() => startCreate("dir")}>
					<FolderPlus size={15} aria-hidden="true" />
				</button>
				<button type="button" className="text-button files-tool-icon" title={`Refresh ${targetLabel}`} aria-label="Refresh"
					onClick={() => props.directories.get(props.selected)?.()}><RefreshCw size={15} aria-hidden="true" /></button>
				{props.close}
			</div>
			<WorkspaceRoot root={props.workspaceMeta?.root ?? ""} name={props.workspaceMeta?.name ?? ""} onError={setError} />
			<div className="files-target" data-folder="" data-drop={hover === ""} title={`Upload & create target: ${targetLabel}`}>
				<span className="files-target-label">Target</span>
				<span className="files-target-path">
					<button type="button" data-workspace-root="true" onClick={() => props.onDirectory("")}>{props.workspaceMeta?.name || "Workspace"}</button>
					{segments.map((name, index) => {
						const dir = segments.slice(0, index + 1).join("/");
						return <span key={dir}>/<button type="button" onClick={() => props.onDirectory(dir)}>{name}</button></span>;
					})}
					{!segments.length && "/"}
				</span>
			</div>
			{props.clipboard && <div className="files-clipboard">
				<span title={entries?.map(entry => entry.path).join("\n")}>{props.clipboard.mode === "cut" ? "Cut" : "Copied"}: {entries?.length === 1 ? entries[0].name : entries?.length + " items"}</span>
				<button type="button" onClick={() => props.onAction?.("Paste", undefined, props.selected)}>Paste here</button>
				<button type="button" onClick={() => props.onAction?.("Clear")}>Clear</button>
			</div>}
			{dragging && <p className="files-drop-banner" role="status">
				Drop files or folders to upload to <code>{dropTarget ? `/${dropTarget}` : "/"}</code>
			</p>}
			{creating && <form onSubmit={event => {
				event.preventDefault();
				void submit(String(new FormData(event.currentTarget).get("name")));
			}} onKeyDown={event => {
				if (event.key === "Escape") {
					event.stopPropagation();
					cancelCreate();
				}
			}}>
				<input key={`${creating}:${createParent}`} ref={createInput} required name="name"
					placeholder={creating === "file" ? `New file in /${createParent}` : `New folder in /${createParent}`}
					aria-label={creating === "file" ? `File name in /${createParent}` : `Folder name in /${createParent}`}
					disabled={busy} />
				<button type="submit" className="text-button" disabled={busy}>Create</button>
				<button type="button" className="files-form-cancel" aria-label={creating === "file" ? "Cancel new file" : "Cancel new folder"}
					onClick={cancelCreate}><X size={14} /></button>
			</form>}
			{error && <p role="alert">{error}</p>}
			<fieldset className="files-switch" aria-label="Sidebar">
				<button type="button" aria-pressed={!props.search} onClick={() => props.onSearch?.(false)}>Files</button>
				<button type="button" aria-pressed={!!props.search} onClick={() => props.onSearch?.(true)}>Search</button>
				{!props.search && <button type="button" aria-pressed={!!props.selectMode} title="Select multiple items"
					onClick={props.onToggleMode}><ListChecks size={14} aria-hidden="true" /> Select</button>}
			</fieldset>
			{!props.search && count > 0 && <div className="files-selection">
				<span>{count} selected</span>
				{([["Download selected as ZIP", Download], ["Copy", Copy], ["Cut", Scissors], ["Delete", Trash2], ["Clear", X]] as const).map(([action, Icon]) =>
					<button type="button" key={action} title={action} aria-label={action} className={action === "Delete" ? "files-danger" : undefined}
						onClick={() => props.onBatch?.(action)}><Icon size={15} /></button>)}
			</div>}
		</header>
		{props.search}
		<nav hidden={!!props.search} aria-label="Workspace files" className="files-tree"
			onKeyDownCapture={event => {
				if (!count) return;
				const action = treeShortcut(event);
				if (action !== "Copy" && action !== "Cut" && action !== "Delete") return;
				event.preventDefault();
				event.stopPropagation();
				props.onBatch?.(action);
			}}
			onContextMenu={event => {
				if (event.shiftKey || (event.target as Element).closest("input, [aria-disabled=true]")) return;
				event.preventDefault();
				setMenu({ x: event.clientX, y: event.clientY, anchor: event.currentTarget });
			}}
			onKeyDown={event => {
				const action = treeShortcut(event);
				if (!props.clipboard || action !== "Paste") return;
				event.preventDefault();
				event.stopPropagation();
				props.onAction?.(action, undefined, props.selected);
			}}>
			<Directory {...props} onMenu={setMenu} hover={hover} path="" />
		</nav>
		{menu && <WorkspaceContextMenu count={batchMenu ? count : undefined} target={menu} paste={!!props.clipboard}
			close={() => setMenu(undefined)} choose={action => batchMenu ? props.onBatch?.(action) : void choose(action, menu.entry)} />}
	</fieldset>;
}

function Directory(props: TreeProps & { path: string; hover?: string }) {
	const { path, directories, onWorkspace, reveal, onRevealed, onRevealFailed } = props;
	const row = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
	const paging = useRef({ token: 0, pages: 0 });
	const [prefix, setPrefix] = useState("");
	const [listing, setListing] = useState<Listing>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const current = useRef<AbortController | null>(null);

	const load = useCallback(async (cursor?: string) => {
		current.current?.abort();
		const controller = new AbortController();
		current.current = controller;
		setBusy(true);
		setError("");
		try {
			const page = await listDirectory(path, prefix, controller.signal, cursor);
			if (controller.signal.aborted) return;
			if (!path && page.workspace_root && page.workspace_name) {
				onWorkspace({ root: page.workspace_root, name: page.workspace_name });
			}
			setListing(previous => {
				const entries = new Map<string, Entry>();
				if (cursor) for (const entry of previous?.entries ?? []) entries.set(entry.path, entry);
				for (const entry of page.entries) entries.set(entry.path, entry);
				return { ...page, entries: [...entries.values()].sort((a, b) =>
					Number(b.kind === "dir") - Number(a.kind === "dir") || byName.compare(a.name, b.name)) };
			});
		} catch (cause) {
			if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [path, prefix, onWorkspace]);

	useEffect(() => {
		directories.set(path, () => void load());
		const timer = window.setTimeout(() => void load(), prefix ? 200 : 0);
		return () => {
			directories.delete(path);
			window.clearTimeout(timer);
			current.current?.abort();
		};
	}, [prefix, load, directories, path]);

	useEffect(() => {
		if (!reveal || (path && !reveal.path.startsWith(path + "/"))) return;
		if (paging.current.token !== reveal.token) {
			paging.current = { token: reveal.token, pages: 0 };
			if (prefix) {
				setPrefix("");
				setListing(undefined);
				return;
			}
		}
		const node = row.current;
		if (node) {
			if (reveal.focus !== false) node.focus({ preventScroll: true });
			node.scrollIntoView({ block: "center", behavior: "auto" });
			node.dataset.revealed = "true";
			onRevealed?.(reveal.token);
			return;
		}
		if (busy || error || !listing || prefix) return;
		if (listing.entries.some(entry => reveal.path.startsWith(entry.path + "/"))) return;
		if (listing.next_cursor && paging.current.pages < 10) {
			paging.current.pages++;
			void load(listing.next_cursor);
		} else {
			if (listing.next_cursor) onRevealFailed?.(reveal.path);
			onRevealed?.(reveal.token);
		}
	}, [reveal, onRevealed, onRevealFailed, path, prefix, listing, busy, error, load]);

	return <ul>
		{(prefix || listing?.truncated || (listing?.entries.length ?? 0) >= 100) && <li className="files-filter-item">
			<input type="search" placeholder={`Filter /${path || "workspace"}…`} aria-label={`Filter /${path}`} value={prefix}
				onKeyDown={event => { if (event.key === "Escape" && prefix) { event.stopPropagation(); setPrefix(""); } }}
				onChange={event => {
					setPrefix(event.target.value);
					setBusy(true);
				}} />
		</li>}
		{listing?.entries.map(entry => <WorkspaceTreeRow key={entry.path} {...props} entry={entry} targetRef={reveal?.path === entry.path ? node => { row.current = node; } : undefined} />)}
		{error ? <li role="alert">{error} <button type="button" className="text-button" onClick={() => void load()}>Refresh</button></li>
			: busy ? <li role="status">Loading…</li>
			: listing?.next_cursor ? <li><button type="button" className="text-button" onClick={() => void load(listing.next_cursor ?? undefined)}>Load more</button></li>
			: listing && !listing.entries.length ? <li className="muted">{prefix ? "No matches" : "Empty folder"}</li> : null}
	</ul>;
}

export function WorkspaceTreeRow(props: TreeProps & { entry: Entry; targetRef?(node: HTMLButtonElement | HTMLAnchorElement | null): void; hover?: string }) {
	const { entry } = props;
	const enabled = entry.kind === "dir" || entry.kind === "file";
	const row = {
		ref: props.targetRef,
		onAnimationEnd(event: React.AnimationEvent<HTMLElement>) { delete event.currentTarget.dataset.revealed; },
		draggable: (props.selectedPaths?.size ?? 0) <= 1,
		"data-path": entry.path,
		"data-kind": entry.kind,
		onClick(event: React.MouseEvent) {
			if (event.button || event.altKey) return;
			event.preventDefault();
			if (event.metaKey || event.ctrlKey || event.shiftKey) {
				props.onSelectPath?.(entry.path, event.shiftKey);
				return;
			}
			if (!props.selectMode) props.onBatch?.("Clear");
			if (entry.kind === "dir") props.onDirectory(entry.path);
			else props.onFile(entry.path);
		},
		"data-cut": props.clipboard?.mode === "cut" && props.clipboard.entries.some(item => item.path === entry.path),
		onDragStart(event: React.DragEvent) {
			event.dataTransfer.setData(dragType, JSON.stringify({ path: entry.path, kind: entry.kind }));
			event.dataTransfer.effectAllowed = "move";
		},
		onContextMenu(event: React.MouseEvent<HTMLElement>) {
			if (event.shiftKey || !enabled) return;
			event.preventDefault();
			event.stopPropagation();
			// macOS emits contextmenu instead of click for Control + primary button.
			if (event.ctrlKey && event.button === 0) {
				event.currentTarget.focus({ preventScroll: true });
				props.onSelectPath?.(entry.path, false);
				return;
			}
			props.onMenu?.({ entry, x: event.clientX, y: event.clientY, anchor: event.currentTarget });
		},
		onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
			const action = treeShortcut(event);
			if (!action || !enabled || action === "Clear" || (action === "Paste" && (!props.clipboard || entry.kind !== "dir"))) return;
			event.preventDefault();
			event.stopPropagation();
			if (action === "Paste") props.onAction?.(action, undefined, entry.path);
			else props.onAction?.(action, entry);
		},
	};
	const expanded = props.expanded.has(entry.path);
	const label = <span title={entry.name}>{entry.name}</span>;
	return <li className={entry.name.startsWith(".") ? "files-dot" : undefined}>
		<div className="files-entry" data-selected={props.selectedPaths?.has(entry.path)} data-folder={entry.kind === "dir" ? entry.path : undefined}>
		{enabled && props.selectMode && <input type="checkbox" aria-label={"Select " + entry.name}
			checked={!!props.selectedPaths?.has(entry.path)} onChange={event =>
				props.onSelectPath?.(entry.path, (event.nativeEvent as MouseEvent).shiftKey)} />}
		{entry.kind === "dir" ?
			<button {...row} type="button" className="files-row files-row-dir" data-folder={entry.path} data-drop={props.hover === entry.path} aria-expanded={expanded} aria-current={props.selected === entry.path}>
				{expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
				{expanded ? <FolderOpen size={15} aria-hidden="true" /> : <Folder size={15} aria-hidden="true" />}
				{label}
			</button>
		: entry.kind === "file" ?
			<a {...row} className="files-row files-row-file" href={fileHref(entry.path)} aria-current={props.active === entry.path ? "page" : undefined}><FileText size={14} aria-hidden="true" />{label}</a>
			: <span className="files-row files-row-disabled" aria-disabled="true" title={`${entry.name} (${entry.kind} — cannot be opened)`}>
				<Link2 size={14} aria-hidden="true" />{label}<small className="files-badge">{entry.kind}</small>
			</span>}
		{enabled && <button type="button" className="files-more" aria-label="More actions" aria-description={entry.name} title={`More actions for ${entry.name}`}
			aria-haspopup="menu" onClick={event => {
				const anchor = event.currentTarget;
				const { left, bottom } = anchor.getBoundingClientRect();
				props.onMenu?.({ entry, x: left, y: bottom + 3, anchor });
			}}><MoreHorizontal size={15} /></button>}
		</div>
		{entry.kind === "dir" && expanded && <Directory {...props} path={entry.path} />}
	</li>;
}
