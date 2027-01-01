import { uploadHash } from "./uploadHash";
import { planStoreZip, sanitizeAttachmentFilename, streamStoreZip } from "../../core";
import { folderBudget, selectedFolders, type SelectedSource, type DirectorySource } from "./folderSelection";

export const chunkBytes = 4 * 1024 ** 2;
export type UploadSource = File | FolderUploadSource;
export interface FolderUploadSource {
	kind: "folder-zip";
	rootName: string;
	name: string;
	type: "application/zip";
	size: number;
	lastModified: number;
	fileCount: number;
	fingerprint(): Promise<Uint8Array>;
	skippedCount: number;
	open(signal: AbortSignal): AsyncIterable<Uint8Array>;
}

export function folderUploadSource(root: DirectorySource): FolderUploadSource {
	const check = folderBudget();
	let lastModified = 0, fileCount = 0;
	const plan = planStoreZip(root.entries.map(entry => {
		check(entry);
		const {path,file} = entry;
		if (!file) return { path, size: 0n };
		fileCount++;
		lastModified = Math.max(lastModified, file.lastModified);
		return { path, size: BigInt(file.size), async *open(signal?: AbortSignal) {
			for (let at = 0; at < file.size; at += chunkBytes) {
				signal?.throwIfAborted();
				yield new Uint8Array(await file.slice(at, at + chunkBytes).arrayBuffer());
			}
		} };
	}));
	if (plan.totalBytes > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Folder too large");
	return { kind: "folder-zip", rootName: root.name, name: sanitizeAttachmentFilename(root.name + ".zip"), type: "application/zip",
		size: Number(plan.totalBytes), lastModified, fileCount, skippedCount: root.skippedCount,
		fingerprint: () => uploadHash(new TextEncoder().encode(JSON.stringify(plan.entries.map(e => [e.path, Number(e.size)])))),
		open: signal => streamStoreZip(plan, signal) };
}

export function uploadSource(source: SelectedSource): UploadSource {
	return source.kind === "file" ? source.file : folderUploadSource(source);
}

export function folderUploads(files: ArrayLike<File>) {
	const { sources, skippedCount } = selectedFolders(files);
	return { files: sources.map(uploadSource), skippedCount };
}

export async function* sourceChunks(file: UploadSource, start: number, end: number, size: number, signal: AbortSignal) {
	if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
		|| start < 0 || end < start || end > file.size) throw new RangeError("Invalid upload slice");
	if (start === end) return;
	if ("slice" in file) {
		for (let at = start; at < end; at += size) {
			signal.throwIfAborted();
			yield file.slice(at, Math.min(end, at + size));
		}
		return;
	}
	let at = 0, filled = 0;
	const buffer = new Uint8Array(Math.min(size, end - start));
	for await (const bytes of file.open(signal)) {
		signal.throwIfAborted();
		let i = Math.max(0, start - at);
		while (i < bytes.length && at + i < end) {
			const n = Math.min(bytes.length - i, buffer.length - filled, end - at - i);
			buffer.set(bytes.subarray(i,i+n), filled);
			filled += n;
			i += n;
			if (filled === buffer.length || at + i === end) {
				yield new Blob([buffer.subarray(0,filled)]);
				filled = 0;
			}
		}
		at += bytes.length;
		if (at >= end) return;
	}
	if (at < end) throw new Error("Incomplete ZIP stream");
}
