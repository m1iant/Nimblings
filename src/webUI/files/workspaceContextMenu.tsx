import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { ExplorerError, type DeleteFailure, type Entry } from "./explorerClient";

export type MenuTarget = { entry?: Entry; x: number; y: number; anchor: HTMLElement };
export type BatchDialog = { action: "Batch delete"; paths: string[]; permanent?: boolean; previous?: DeleteFailure[]; revision?: number; generation?: number };
export type DialogAction = BatchDialog | { action: "Rename" | "Delete"; entry: Entry };

export function WorkspaceContextMenu({ target, paste, choose, close, count }: {
	count?: number; target: MenuTarget; paste: boolean; choose(action: string): void; close(): void;
}) {
	const menu = useRef<HTMLDivElement>(null);
	const { entry, x, y, anchor } = target;
	const file = entry?.kind === "file";
	const groups = count ? [["Download selected as ZIP"], ["Copy", "Cut"], ["Delete", "Clear selection"]] : [
		file ? ["Open", "Open in new tab"] : [
			entry ? "New file" : "New file in root",
			entry ? "New folder" : "New folder in root",
			entry ? "Upload here" : "Upload to root",
			...(paste ? ["Paste"] : []),
		],
		...(entry ? [
			["Rename", "Cut", "Copy", ...(file ? ["Duplicate"] : [])],
			["Copy relative path", "Copy absolute path", ...(file ? ["Download"] : entry.kind === "dir" ? ["Download as ZIP"] : [])],
			["Delete"],
		] : [["Refresh"]]),
	];
	const onClose = useEffectEvent(close);
	useLayoutEffect(() => {
		const node = menu.current;
		if (!node) return;
		node.style.left = `${Math.max(6, Math.min(x, innerWidth - node.offsetWidth - 6))}px`;
		node.style.top = `${Math.max(6, Math.min(y, innerHeight - node.offsetHeight - 6))}px`;
		node.querySelector("button")?.focus({ preventScroll: true });
		function outside(event: Event) {
			if (!(event.target instanceof Node && node?.contains(event.target))) onClose();
		}
		window.addEventListener("pointerdown", outside, true);
		window.addEventListener("resize", outside);
		let scrollListening = false;
		const frame = window.requestAnimationFrame(() => {
			scrollListening = true;
			window.addEventListener("scroll", outside, true);
		});
		return () => {
			window.cancelAnimationFrame(frame);
			window.removeEventListener("pointerdown", outside, true);
			if (scrollListening) window.removeEventListener("scroll", outside, true);
			window.removeEventListener("resize", outside);
		};
	}, [x, y]);
	function dismiss() {
		close();
		anchor.focus({ preventScroll: true });
	}
	return <div ref={menu} role="menu" aria-label="File actions" className="files-menu" onKeyDown={event => {
		const items = Array.from(event.currentTarget.querySelectorAll("button"));
		const index = items.indexOf(document.activeElement as HTMLButtonElement);
		const keys: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: -1 };
		if (!Object.hasOwn(keys, event.key) && event.key !== "Escape" && event.key !== "Tab") return;
		event.preventDefault();
		event.stopPropagation();
		if (event.key === "Escape" || event.key === "Tab") dismiss();
		else items[(keys[event.key] + items.length) % items.length].focus();
	}}>
		{groups.map(group => <div key={group[0]}>{group.map(action =>
			<button type="button" role="menuitem" tabIndex={-1} key={action} onClick={() => { dismiss(); choose(action); }}
				className={action === "Delete" ? "files-danger" : undefined}>{count && action !== "Clear selection" && action !== "Download selected as ZIP" ? action + " " + count + " items" + (action === "Delete" ? "…" : "") : action}</button>)}</div>)}
	</div>;
}

export function WorkspaceActionDialog({ dialog, close, submit }: {
	dialog: DialogAction; close(): void; submit(name: string, permanent: boolean): Promise<void>;
}) {
	const ref = useRef<HTMLDialogElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const batch = dialog.action === "Batch delete" ? dialog : undefined;
	const [permanent, setPermanent] = useState(!!batch?.permanent);
	const { action } = dialog;
	const entry = "entry" in dialog ? dialog.entry : undefined;
	const rename = action === "Rename";
	useLayoutEffect(() => {
		const node = ref.current;
		if (!node) return;
		node.showModal();
		if (!entry) return () => node.close();
		const dot = entry.name.lastIndexOf(".");
		input.current?.setSelectionRange(0, entry.kind === "file" && dot > 0 ? dot : entry.name.length);
		return () => node.close();
	}, [entry]);
	useLayoutEffect(() => {
		if (permanent) ref.current?.querySelector("button")?.focus();
	}, [permanent]);
	return <dialog ref={ref} className="files-dialog" aria-labelledby="files-dialog-title" aria-describedby={rename ? undefined : "files-delete-path"} onCancel={event => {
		event.preventDefault();
		if (!busy) close();
	}}>
		<form onSubmit={async event => {
			event.preventDefault();
			if (busy) return;
			setBusy(true);
			setError("");
			try {
				await submit(input.current?.value ?? "", permanent);
			} catch (cause) {
				if (!batch && !rename && cause instanceof ExplorerError && cause.code === "trash_unavailable") {
					setPermanent(true);
				} else setError(cause instanceof Error ? cause.message : String(cause));
			} finally { setBusy(false); }
		}}>
			<h2 id="files-dialog-title">{permanent ? "Delete permanently?" : action}</h2>
			{batch ? <div id="files-delete-path">
				<p>{permanent ? "Trash is unavailable. Permanently delete " : "Move "}{batch.paths.length}
					{batch.paths.length === 1 ? " item" : " items"}{permanent ? "? This cannot be undone." : " to Trash?"}</p>
				<ul>{batch.paths.slice(0, 8).map(path => <li key={path}><code>{path}</code></li>)}
					{batch.paths.length > 8 && <li>…and {batch.paths.length - 8} more</li>}</ul>
			</div> : rename ? <input ref={input} aria-label="New name" required defaultValue={entry?.name} /> :
				<p id="files-delete-path" aria-live="polite">{permanent ? "Trash is unavailable. Permanently delete " : "Move "}<code>{entry?.path}</code>
					{permanent ? "? This cannot be undone." : " to Trash?"}</p>}
			{error && <p role="alert">{error}</p>}
			<footer>
				<button type="button" className="text-button" disabled={busy} onClick={close}>Cancel</button>
				<button type="submit" disabled={busy} className={rename ? "workspace-file-action workspace-file-action-primary" : "text-button files-danger"}>
					{rename ? "Rename" : permanent ? "Delete permanently" : "Move to Trash"}
				</button>
			</footer>
		</form>
	</dialog>;
}
