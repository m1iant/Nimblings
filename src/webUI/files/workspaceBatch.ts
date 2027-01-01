import { isWorkspacePathWithin as inside, topLevelPaths } from "../../core";
import { copyExplorerPath, moveExplorerPath } from "./explorerClient";

export type Source = { path: string; name: string; kind: "dir" | "file" };
export type ClipboardEntry = { version: 2; mode: "copy" | "cut"; entries: Source[] };

export function readClipboard(raw: string | null): ClipboardEntry | null {
	try {
		const item = JSON.parse(raw ?? "null");
		if (item?.mode !== "copy" && item?.mode !== "cut") return null;
		const entries = item.version === 2 ? item.entries : item.version == null || item.version === 1 ? [item] : null;
		if (!Array.isArray(entries) || !entries.length || !entries.every(entry =>
			typeof entry?.path === "string" && entry.path && typeof entry.name === "string" && ["dir", "file"].includes(entry.kind))) return null;
		return { version: 2, mode: item.mode, entries: entries.map(({ path, name, kind }) => ({ path, name, kind })) };
	} catch { return null; }
}

export function visibleRange(rows: string[], anchor: string | null, path: string) {
	const start = anchor === null ? -1 : rows.indexOf(anchor);
	const end = rows.indexOf(path);
	return start < 0 || end < 0 ? [path] : rows.slice(Math.min(start, end), Math.max(start, end) + 1);
}

export function withoutDescendants(paths: Set<string>, dir: string) {
	return new Set([...paths].filter(path => !path.startsWith(dir + "/")));
}

export async function pasteEntries(clipboard: ClipboardEntry, dir: string, confirmMove: (paths: string[]) => boolean) {
	const sources = new Map(clipboard.entries.map(entry => [entry.path, entry]));
	const paths = topLevelPaths(sources.keys());
	if (paths.some(path => sources.get(path)?.kind === "dir" && inside(dir, path))) {
		throw new Error("Cannot paste a folder into itself or its descendants.");
	}
	const cut = clipboard.mode === "cut";
	if (cut && !confirmMove(paths)) return;
	const moved = new Map<string, string>();
	const failed: Source[] = [];
	let firstError = "";
	let skipped = 0;
	for (const from of paths) {
		try {
			if (cut) {
				const result = await moveExplorerPath({ from, to_dir: dir, mode: "create" });
				if (result.moved) moved.set(from, result.path);
			} else {
				const result = await copyExplorerPath({ from, to_dir: dir, mode: "auto-rename" });
				skipped += result.skipped_symlinks;
			}
		} catch (error) {
			failed.push(sources.get(from)!);
			firstError ||= from + ": " + (error instanceof Error ? error.message : String(error));
		}
	}
	const count = cut ? moved.size : paths.length - failed.length;
	let summary = (cut ? "Moved " : "Copied ") + count + (count === 1 ? " item" : " items");
	if (skipped) summary += " · Skipped " + skipped + " symlinks";
	if (failed.length) summary += " · " + failed.length + " failed: " + firstError;
	return { paths, moved, failed, summary };
}
