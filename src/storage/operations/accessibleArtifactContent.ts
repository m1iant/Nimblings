import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat, type FileHandle } from "node:fs/promises";
import type { AccessibleArtifactFile, ToolAttachmentAccess } from "../../tools";
import type { StorageReader } from "../types";
import { checkedAttachmentPath, listAccessibleArtifactsSync, resolveAccessibleArtifactSync } from "./accessibleArtifact";

function failure(code: string) {
	return Object.assign(new Error(code), { code });
}
function invalid() { return failure("attachment_content_invalid"); }

/** Sequential reader. EOF is returned only after verifying the length and digest. */
export async function openAccessibleArtifact(db: StorageReader, id: string, maxBytes = Number.MAX_SAFE_INTEGER): Promise<AccessibleArtifactFile> {
	const metadata = resolveAccessibleArtifactSync(db, id);
	if (!metadata) throw failure("attachment_not_accessible");
	if (metadata.size_bytes > maxBytes) throw failure("attachment_too_large");
	let handle: FileHandle | undefined;
	let inline: Buffer | undefined;
	try {
		const record = db.sqlite.prepare("SELECT storage_kind,storage_path,inline_bytes FROM artifacts WHERE artifact_id=?").get(id) as
			{ storage_kind: string; storage_path: string | null; inline_bytes: Uint8Array | null };
		if (record.storage_kind === "inline" && record.inline_bytes && !record.storage_path) {
			inline = Buffer.from(record.inline_bytes);
			if (inline.length !== metadata.size_bytes) throw invalid();
		} else if (record.storage_kind === "file" && !record.inline_bytes) {
			const path = checkedAttachmentPath(db, id, record.storage_path);
			const before = await lstat(path);
			handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			const stat = await handle.stat();
			if (!stat.isFile() || stat.nlink !== 1 || stat.size !== metadata.size_bytes ||
				stat.dev !== before.dev || stat.ino !== before.ino) throw invalid();
		} else throw invalid();
	} catch (error) {
		await handle?.close();
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw failure("attachment_content_missing");
		throw invalid();
	}
	const hash = createHash("sha256");
	let offset = 0, verified = false;
	return {
		metadata,
		async read(buffer) {
			if (verified) return 0;
			const length = handle ? (await handle.read(buffer, 0, buffer.length, offset)).bytesRead
				: inline!.copy(buffer, 0, offset);
			offset += length;
			if (offset > metadata.size_bytes) throw invalid();
			if (length) hash.update(buffer.subarray(0, length));
			else {
				if (offset !== metadata.size_bytes || hash.digest("hex") !== metadata.sha256) throw invalid();
				verified = true;
			}
			return length;
		},
		async close() { await handle?.close(); },
	};
}

export async function readAccessibleArtifactBytes(db: StorageReader, id: string, maxBytes: number): Promise<Uint8Array> {
	const source = await openAccessibleArtifact(db, id, maxBytes);
	try {
		const result = Buffer.alloc(source.metadata.size_bytes);
		const buffer = Buffer.allocUnsafe(65536);
		let offset = 0;
		for (;;) {
			const length = await source.read(buffer);
			if (!length) return result;
			buffer.copy(result, offset, 0, length);
			offset += length;
		}
	} finally { await source.close(); }
}

export function createToolAttachmentAccess(db: StorageReader): ToolAttachmentAccess {
	return {
		resolve: id => resolveAccessibleArtifactSync(db, id),
		list: query => listAccessibleArtifactsSync(db, query),
		open: id => openAccessibleArtifact(db, id),
		readBytes: (id, limit) => readAccessibleArtifactBytes(db, id, limit),
	};
}
