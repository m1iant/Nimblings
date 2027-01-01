import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { normalizeAttachmentMime, sanitizeAttachmentFilename } from "../../core";
import { checkFile, fileIdentity, sealUpload, type FileIdentity } from "../operations/preparedArtifactFile";
import { open } from "node:fs/promises";
import { computeFilePrefixDigest } from "../operations/uploadPrefixDigest";
import { fsyncDirectory, newStorageId } from "../utils";
import { INPUT_UPLOAD_LIMITS as limits, pendingInputUploads as pending, sweepPartialUploads, discardUnpinnedFile, fileUploadScope, readUploadMetadata, registerCompletedFile, writeUploadMetadata,
	type InputUploadOwner, type StagedFileUpload } from "./inputUploadStaging";

export class InputFileUploadError extends Error {
	constructor(readonly status: number, readonly code: string, readonly offset?: number, readonly slotsFull = false) { super(code); }
}
export type InputFileInit = { client_upload_id: string; filename: string; mime?: string; size_bytes: number };
type Part = Required<InputFileInit> & { session_id: string; upload_id: string; artifact_id: string; expires_at: string; identity: FileIdentity };
const writingOffsets = new Map<string, number>();
const validId = /^upload_[a-f0-9]{32}$/;

function fail(status: number, code: string, offset?: number): never { throw new InputFileUploadError(status, code, offset); }

/** The disk length is authoritative even after a disconnect or a host restart. */
export function createInputFileUploadManager(owner: InputUploadOwner, now = Date.now) {
	const { directory, session } = fileUploadScope(owner, now);
	let closed = false;
	const path = (id: string, stage = false) => join(directory, id + (stage ? ".stage" : ".part"));
	function guard(id?: string) {
		if (closed) fail(503, "input_upload_closed");
		if (id !== undefined && !validId.test(id)) fail(404, "input_upload_not_found");
		if (!lstatSync(directory).isDirectory()) fail(409, "input_upload_invalid");
	}
	function serial<T>(id: string, run: () => T | Promise<T>) {
		guard(id);
		const key = path(id);
		const result = (pending.get(key) ?? Promise.resolve()).then(run);
		const tail = result.then(clean, clean);
		pending.set(key, tail);
		function clean() { if (pending.get(key) === tail) pending.delete(key); }
		return result;
	}
	function receipt(id: string, stage = false) {
		const file = path(id, stage) + ".json";
		if (!lstatSync(file, { throwIfNoEntry: false })) return;
		const data = readUploadMetadata(file);
		if (data.session_id !== session.session_id) fail(404, "input_upload_not_found");
		return data;
	}
	function inspect(id: string) {
		guard(id);
		const done = receipt(id, true);
		const part = (done?.part ?? receipt(id)) as Part | undefined;
		if (!part || part.upload_id !== id || Date.parse(part.expires_at) <= now()) fail(404, "input_upload_not_found");
		const storage = path(id, !!done);
		// A crash between the two completion renames leaves a sealed payload and the part receipt.
		if (!done && !lstatSync(storage, { throwIfNoEntry: false })) {
			const moved = lstatSync(path(id, true), { throwIfNoEntry: false });
			if (moved?.isFile() && moved.nlink === 1 && moved.dev === part.identity.dev && moved.ino === part.identity.ino)
				renameSync(path(id, true), storage);
		}
		const stat = lstatSync(storage, { throwIfNoEntry: false });
		if (!stat || !stat.isFile() || stat.nlink !== 1 || stat.dev !== part.identity.dev || stat.ino !== part.identity.ino ||
			stat.size > part.size_bytes) fail(409, "input_upload_invalid");
		if (done) {
			try { checkFile(stat, done.identity, part.size_bytes); }
			catch { fail(409, "input_upload_invalid"); }
		}
		return { part, storage, stat, upload: done?.upload as StagedFileUpload | undefined };
	}
	function head(id: string) {
		const { part, stat, storage, upload } = inspect(id);
		return { upload_id: id, offset: writingOffsets.get(storage) ?? stat.size, size_bytes: part.size_bytes, chunk_bytes: limits.chunkBytes,
			state: upload ? "complete" : "uploading", expires_at: part.expires_at };
	}
	function discard(id: string) {
		for (const file of [path(id), path(id) + ".json"])
			if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) unlinkSync(file);
	}
	function sweep() {
		guard();
		fileUploadScope(owner, now);
		sweepPartialUploads(directory);
	}
	function digest(id: string) {
		return serial(id, async () => {
			const state = head(id);
			const { storage, stat } = inspect(id);
			const handle = await open(storage, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const check = async () => {
					const current = await handle.stat();
					if (!current.isFile() || current.nlink !== 1 || current.ino !== stat.ino || current.dev !== stat.dev ||
						current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) fail(409,"input_upload_invalid");
				};
				await check();
				const digest = await computeFilePrefixDigest(handle,state.offset,state.chunk_bytes);
				await check();
				return { ...state, digest };
			} finally { await handle.close(); }
		});
	}
	function init(input: InputFileInit) {
		if (!input || typeof input.client_upload_id !== "string" || !/^[\w.:-]{1,128}$/.test(input.client_upload_id) ||
			typeof input.filename !== "string" || !Number.isSafeInteger(input.size_bytes) || input.size_bytes < 0)
			fail(400, "input_upload_invalid");
		sweep();
		const filename = sanitizeAttachmentFilename(input.filename);
		const mime = normalizeAttachmentMime(input.mime);
		let active = 0, count = 0, bytes = 0;
		for (const name of readdirSync(directory)) {
			if (!/^upload_[a-f0-9]{32}\.(part|stage)\.json$/.test(name)) continue;
			const id = name.split(".")[0]!;
			const stage = name.endsWith(".stage.json");
			let data: ReturnType<typeof receipt>;
			try { data = receipt(id, stage); } catch { continue; }
			if (!data || (stage && (data.upload?.type !== "file" || !lstatSync(path(id, true), { throwIfNoEntry: false })))) continue;
			const part = stage ? data.part : data;
			const size = stage ? data.upload.size_bytes : data.size_bytes;
			if (!Number.isSafeInteger(size) || size < 0) continue;
			if (part?.client_upload_id === input.client_upload_id) {
				if (part.filename !== filename || part.mime !== mime || part.size_bytes !== input.size_bytes) fail(409, "input_upload_conflict");
				return head(id);
			}
			count++;
			if (!stage) active++;
			bytes += size;
		}
		if (count >= limits.maxSessionFiles || bytes + input.size_bytes > limits.maxSessionFileBytes)
			fail(429, "input_upload_capacity");
		if (active >= limits.maxActiveUploads) throw new InputFileUploadError(429,"input_upload_capacity",undefined,true);
		const id = newStorageId("upload");
		const fd = openSync(path(id), "wx", 0o600);
		try {
			const part: Part = { upload_id: id, client_upload_id: input.client_upload_id, filename, mime, size_bytes: input.size_bytes,
				session_id: session.session_id, artifact_id: newStorageId("artifact"), identity: fileIdentity(fstatSync(fd)),
				expires_at: new Date(now() + limits.ttlMs).toISOString() };
			writeUploadMetadata(path(id) + ".json", part);
			fsyncDirectory(directory);
		} catch (error) { discard(id); throw error; }
		finally { closeSync(fd); }
		sweepPartialUploads(directory);
		return head(id);
	}
	function patch(id: string, offset: number, bytes: Uint8Array) {
		return serial(id, async () => {
			const { part, stat, storage, upload } = inspect(id);
			if (offset !== stat.size) fail(409, "input_upload_offset_mismatch", stat.size);
			if (upload) fail(409, "input_upload_complete");
			if (!bytes.length || bytes.length > limits.chunkBytes || offset + bytes.length > part.size_bytes) fail(413, "input_upload_chunk_invalid");
			const fd = await open(storage, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const actual = await fd.stat();
				if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.nlink !== 1 || actual.size !== offset) fail(409, "input_upload_invalid");
				writingOffsets.set(storage, offset);
				try {
					for (let n = 0; n < bytes.length;) {
						const { bytesWritten: written } = await fd.write(bytes, n, bytes.length - n, offset + n);
						if (!written) throw new Error("Short upload write.");
						n += written;
					}
					await fd.sync();
				} catch (error) { await fd.truncate(offset); throw error; }
			} finally { writingOffsets.delete(storage); await fd.close(); }
			return head(id);
		});
	}
	function complete(id: string) {
		return serial(id, async () => {
			const { part, storage, stat, upload } = inspect(id);
			if (upload) return upload;
			if (stat.size !== part.size_bytes) fail(409, "input_upload_offset_mismatch", stat.size);
			const original = fileIdentity(stat);
			const sha256 = await sealUpload(storage, original, stat.size);
			checkFile(lstatSync(storage), original, stat.size);
			if (Date.parse(part.expires_at) <= now()) fail(404, "input_upload_not_found");
			const result: StagedFileUpload = { type: "file", artifact_id: part.artifact_id, filename: part.filename,
				mime: part.mime, size_bytes: stat.size, sha256, upload_token: id, expires_at: part.expires_at };
			const dest = path(id, true);
			if (lstatSync(dest, { throwIfNoEntry: false })) fail(409, "input_upload_invalid");
			renameSync(storage, dest);
			try {
				const identity = fileIdentity(lstatSync(dest));
				writeUploadMetadata(dest + ".json", { version: 1, session_id: session.session_id, part, identity, upload: result });
				fsyncDirectory(directory);
				registerCompletedFile(owner, result, identity);
			} catch (error) {
				renameSync(dest, storage);
				if (lstatSync(dest + ".json", { throwIfNoEntry: false })) unlinkSync(dest + ".json");
				throw error;
			}
			unlinkSync(storage + ".json");
			return { ...result };
		});
	}
	return { workspace: basename(directory), init, head, digest, patch, complete, sweep,
		cancel: (id: string) => serial(id, () => {
			if (inspect(id).upload) {
				if (!discardUnpinnedFile(owner, id)) fail(409, "input_upload_in_use");
				return;
			}
			discard(id);
		}),
		close() { closed = true; },
	};
}
