import { archiveLimits } from "../../core";

export type FolderEntry = { path: string; file?: File };
export type DirectorySource = { kind: "directory"; name: string; entries: FolderEntry[]; skippedCount: number };
export type SelectedSource = { kind: "file"; file: File } | DirectorySource;
export type Selection = { sources: SelectedSource[]; skippedCount: number };

const encoder = new TextEncoder();
function valid(name: string) {
	return !!name && name !== "." && name !== ".." && name.toLowerCase() !== ".nimblings"
		&& !/[\\/\p{Cc}\p{Cs}]/u.test(name) && !/^[a-z]:/i.test(name) && encoder.encode(name).length <= 255;
}

export function folderBudget() {
	let count = 0, pathBytes = 0, extracted = 0, archive = 22;
	return ({ path, file }: FolderEntry) => {
		const n = encoder.encode(path).length;
		const depth = path.split("/").length - (path.endsWith("/") ? 1 : 0);
		const size = file?.size ?? 0;
		pathBytes += n;
		extracted += size;
		archive += 76 + 2*n + (file ? 16 : 0) + size + (++count === 65535 ? 76 : 0);
		if (count > archiveLimits.entries || depth > archiveLimits.depth || pathBytes > archiveLimits.pathBytes ||
			extracted > archiveLimits.extractedBytes || archive > archiveLimits.extractedBytes || n > 65535)
			throw new Error("Folder exceeds upload limits (100,000 entries, depth 128, 32 MiB of paths, 2 GiB ZIP).");
	};
}

function directory(name: string) {
	const root: DirectorySource = { kind: "directory", name, skippedCount: 0, entries: [] };
	const check = folderBudget();
	function add(entry: FolderEntry) {
		check(entry);
		root.entries.push(entry);
	}
	add({path:name+"/"});
	return { root, add };
}

export function selectedFolders(files: ArrayLike<File>): Selection {
	const roots = new Map<string, ReturnType<typeof directory>>();
	const dirs = new Set<string>();
	let skippedCount = 0;
	for (let i=0; i<files.length; i++) {
		const file = files[i]!;
		const parts = file.webkitRelativePath.split("/");
		const name = parts[0]!;
		if (parts.length < 2 || !valid(name)) { skippedCount++; continue; }
		const folder = roots.get(name) ?? directory(name);
		roots.set(name, folder);
		const {root, add} = folder;
		if (!parts.every(valid)) { root.skippedCount++; skippedCount++; continue; }
		let path = name + "/";
		for (const part of parts.slice(1,-1)) {
			path += part + "/";
			if (!dirs.has(path)) add({ path });
			dirs.add(path);
		}
		add({ path: file.webkitRelativePath, file });
	}
	return { sources: [...roots.values()].map(f=>f.root).filter(root=>root.entries.length>1), skippedCount };
}

async function walk(entry: FileSystemDirectoryEntry, signal?: AbortSignal) {
	const {root,add} = directory(entry.name);
	const pending = [{ dir: entry, prefix: entry.name + "/" }];
	while (pending.length) {
		const { dir, prefix } = pending.pop()!;
		const reader = dir.createReader();
		for (;;) {
			signal?.throwIfAborted();
			const batch = await new Promise<FileSystemEntry[]>((resolve,reject) => reader.readEntries(resolve,reject));
			if (!batch.length) break;
			for (let i = 0; i < batch.length; i += 8) {
				signal?.throwIfAborted();
				await Promise.all(batch.slice(i,i+8).map(async child => {
					if (!valid(child.name)) { root.skippedCount++; return; }
					const path = prefix + child.name;
					if (child.isDirectory) {
						add({ path: path + "/" });
						pending.push({ dir: child as FileSystemDirectoryEntry, prefix: path + "/" });
					} else if (child.isFile) {
						const file = await new Promise<File>((resolve,reject) => (child as FileSystemFileEntry).file(resolve,reject));
						add({ path, file });
					} else root.skippedCount++;
				}));
			}
		}
	}
	return root;
}

export async function droppedSources(data: Pick<DataTransfer,"items"|"files">, signal?: AbortSignal): Promise<Selection> {
	// The drag data store becomes inaccessible once the drop handler returns.
	const captured = Array.from(data.items ?? []).filter(item => item.kind === "file").map(item => {
		const entry = item.webkitGetAsEntry?.();
		return { entry, file: entry?.isDirectory ? null : item.getAsFile?.() };
	});
	if (!captured.length) for (const file of Array.from(data.files ?? [])) captured.push({ entry: null, file });
	const sources: SelectedSource[] = [];
	let skippedCount = 0;
	for (const { entry, file } of captured) {
		if (entry?.isDirectory && valid(entry.name)) {
			const root = await walk(entry as FileSystemDirectoryEntry, signal);
			if (!root.skippedCount || root.entries.length > 1) sources.push(root);
			skippedCount += root.skippedCount;
		} else if (file && valid(file.name)) sources.push({ kind: "file", file });
		else skippedCount++;
	}
	return { sources, skippedCount };
}
