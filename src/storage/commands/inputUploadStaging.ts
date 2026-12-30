import { ensureWorkspaceStoragePaths, lookupWorkspaceStoragePaths } from "../../config";
import { trashPaths } from "../trashPaths";
import { randomUUID } from "node:crypto";
import {
	type Stats,
	constants,
	fstatSync,
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	CONVERSATION_INPUT_LIMITS,
	ConversationInputError,
	inspectInputImage,
	type InputImageMime,
	type StoredImageInputPart,
	parseStoredConversationInput,
} from "../../core";
import type { SessionDbHandle, SessionDbRef } from "../types";
import { newStorageId, sha256Hex } from "../utils";

export const INPUT_UPLOAD_LIMITS = {
	ttlMs: 15 * 60_000,
	maxSessionBytes: 100 * 1024 * 1024,
	maxSessionImages: 20,
} as const;
export type StagedInputUpload = {
	artifact_id: string;
	upload_token: string;
	mime: InputImageMime;
	sha256: string;
	size_bytes: number;
	width: number;
	height: number;
	expires_at: string;
};
export type InputUploadOwner = SessionDbHandle | SessionDbRef;
type Entry = {
	metadataPath: string;
	upload: StagedInputUpload;
	storagePath: string;
	pinned: number;
	consumed: boolean;
	timer: ReturnType<typeof setTimeout>;
};
type Cache = {
	entries: Map<string, Entry>;
	uploading: number;
	uploadingBytes: number;
	now: () => number;
};
const caches = new Map<string, Cache>();

/** Binary input is bounded while reading, independently of the ordinary JSON body limit. */
export async function stageInputImageUpload(
	db: InputUploadOwner,
	body: AsyncIterable<Uint8Array>,
	options: {
		contentType?: string;
		contentLength?: number;
		now?: () => number;
	} = {},
): Promise<StagedInputUpload> {
	const session = ownerSession(db);
	const root = ensureWorkspaceStoragePaths(session.project_root).inputUploadsDir;
	const directory = uploadScope(session, root);
	const cache = getCache(db, options.now, directory);
	prune(db, cache);
	const reservedBytes = assertUploadCapacity(cache, options.contentLength);
	cache.uploading++;
	cache.uploadingBytes += reservedBytes;
	try {
		const chunks: Uint8Array[] = [];
		let length = 0;
		for await (const chunk of body) {
			if (!(chunk instanceof Uint8Array))
				fail("INPUT_IMAGE_INVALID", "Upload body must be binary.");
			length += chunk.byteLength;
			if (length > CONVERSATION_INPUT_LIMITS.maxImageBytes)
				fail("INPUT_IMAGE_TOO_LARGE", "Image must contain at most 20 MiB.");
			chunks.push(Uint8Array.from(chunk));
		}
		if (options.contentLength !== undefined && options.contentLength !== length)
			fail("INPUT_IMAGE_INVALID", "Image upload length is incomplete.");
		const bytes = Buffer.concat(chunks, length);
		const image = inspectInputImage(bytes);
		if (
			options.contentType &&
			options.contentType.split(";")[0]?.trim().toLowerCase() !== image.mime
		)
			fail("INPUT_IMAGE_INVALID", "Image MIME does not match its content.");
		const upload: StagedInputUpload = {
			artifact_id: newStorageId("artifact"),
			upload_token: `upload_${randomUUID().replaceAll("-", "")}`,
			...image,
			sha256: sha256Hex(bytes),
			size_bytes: bytes.length,
			expires_at: new Date(
				cache.now() + INPUT_UPLOAD_LIMITS.ttlMs,
			).toISOString(),
		};
		const { storagePath, metadataPath } = writeStagedUploadFiles(directory, session.session_id, upload, bytes);
		registerStagedUpload(db, cache, upload, storagePath, metadataPath);
		return { ...upload };
	} finally {
		cache.uploading--;
		cache.uploadingBytes = Math.max(0, cache.uploadingBytes - reservedBytes);
	}
}

/** Refuses an upload that is too large or would overflow this Session's staging cache. */
function assertUploadCapacity(cache: Cache, contentLength: number | undefined): number {
	if (
		contentLength !== undefined &&
		(!Number.isSafeInteger(contentLength) ||
			contentLength < 1 ||
			contentLength > CONVERSATION_INPUT_LIMITS.maxImageBytes)
	)
		fail("INPUT_IMAGE_TOO_LARGE", "Image must contain at most 20 MiB.");
	const reservedBytes = contentLength ?? CONVERSATION_INPUT_LIMITS.maxImageBytes;
	const reserved = cache.uploading + cache.entries.size;
	const bytesInUse = [...cache.entries.values()].reduce(
		(total, entry) => total + entry.upload.size_bytes,
		0,
	);
	if (
		reserved >= INPUT_UPLOAD_LIMITS.maxSessionImages ||
		bytesInUse + cache.uploadingBytes + reservedBytes >
			INPUT_UPLOAD_LIMITS.maxSessionBytes
	)
		fail(
			"INPUT_UPLOAD_CAPACITY",
			"Session image upload cache is full; submit or wait for older uploads to expire.",
		);
	return reservedBytes;
}

/** Writes the staged bytes and their metadata file, both fsynced; on failure neither is left behind. */
function writeStagedUploadFiles(
	directory: string,
	sessionId: string,
	upload: StagedInputUpload,
	bytes: Buffer,
): { storagePath: string; metadataPath: string } {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	if (
		!lstatSync(directory).isDirectory() ||
		lstatSync(directory).isSymbolicLink()
	)
		fail("INPUT_UPLOAD_INVALID", "Image staging directory is unavailable.");
	const storagePath = join(directory, `${upload.upload_token}.stage`);
	const fd = openSync(storagePath, "wx", 0o600);
	try {
		writeFileSync(fd, bytes);
		fsyncSync(fd);
	} catch (error) {
		closeSync(fd);
		trashStagedFile(storagePath);
		throw error;
	}
	closeSync(fd);
	const metadataPath = `${storagePath}.json`;
	try {
		const metadataFd = openSync(metadataPath, "wx", 0o600);
		try {
			writeFileSync(
				metadataFd,
				JSON.stringify({
					version: 1,
					session_id: sessionId,
					upload,
				}),
			);
			fsyncSync(metadataFd);
		} finally {
			closeSync(metadataFd);
		}
		const directoryFd = openSync(directory, "r");
		try {
			fsyncSync(directoryFd);
		} finally {
			closeSync(directoryFd);
		}
	} catch (error) {
		trashStagedFile(storagePath);
		trashStagedFile(metadataPath);
		throw error;
	}
	return { storagePath, metadataPath };
}

/** Puts the staged upload in the cache with its expiry timer. */
function registerStagedUpload(
	db: InputUploadOwner,
	cache: Cache,
	upload: StagedInputUpload,
	storagePath: string,
	metadataPath: string,
): void {
	const timer = setTimeout(() => {
		try {
			prune(db, cache);
		} catch {
			/* Retry exact-file cleanup at the next cache access/startup. */
		}
	}, INPUT_UPLOAD_LIMITS.ttlMs + 1);
	timer.unref?.();
	cache.entries.set(upload.upload_token, {
		upload,
		storagePath,
		metadataPath,
		pinned: 0,
		consumed: false,
		timer,
	});
}

/** Only a live pin may read the staged bytes for publication. */
export function pinStagedInputUpload(
	db: InputUploadOwner,
	artifactId: string,
	token: string,
): {
	image: Omit<StoredImageInputPart, "detail">;
	readBytes(): Buffer;
	release(committed: boolean): void;
} {
	const cache = getCache(db);
	prune(db, cache);
	const entry = cache.entries.get(token);
	if (
		!entry ||
		entry.consumed ||
		entry.upload.artifact_id !== artifactId ||
		Date.parse(entry.upload.expires_at) <= cache.now()
	)
		fail(
			"INPUT_UPLOAD_EXPIRED",
			"Image upload expired or belongs to another Session. Select the image again.",
		);
	entry.pinned++;
	let released = false;
	const {
		upload_token: ignoredToken,
		expires_at: ignoredExpires,
		...metadata
	} = entry.upload;
	return {
		image: { type: "image", ...metadata },
		readBytes() {
			if (released) throw new Error("Upload pin has been released.");
			if (!lstatSync(entry.storagePath).isFile())
				throw new Error("Staged image must be a regular file.");
			const fd = openSync(entry.storagePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile() || stat.size !== entry.upload.size_bytes)
					throw new Error("Artifact file size changed before publication.");
				const bytes = readFileSync(fd);
				if (bytes.length !== entry.upload.size_bytes || sha256Hex(bytes) !== entry.upload.sha256)
					throw new Error("Artifact file checksum changed before publication.");
				return bytes;
			} finally {
				closeSync(fd);
			}
		},
		release(committed) {
			if (released) return;
			released = true;
			entry.pinned--;
			if (committed) {
				entry.consumed = true;
				remove(cache, token, entry);
			} else prune(db, cache);
		},
	};
}

/** Explicit discard of this exact scope. Workspace startup must preserve live uploads. */
export function cleanupStagedInputUploads(db: InputUploadOwner): string[] {
	const directory = stagingDirectory(db);
	if (!directory) return [];
	const cache = caches.get(directory);
	if (
		cache &&
		(cache.uploading > 0 ||
			[...cache.entries.values()].some((entry) => entry.pinned > 0))
	)
		throw new Error("Cannot clear uploads while admission is active.");
	if (cache)
		for (const entry of cache.entries.values()) clearTimeout(entry.timer);
	caches.delete(directory);
	if (!existsSync(directory)) return [];
	if (
		!lstatSync(directory).isDirectory() ||
		lstatSync(directory).isSymbolicLink()
	)
		throw new Error("Unsafe input upload staging directory.");
	const removed: string[] = [];
	for (const name of readdirSync(directory)) {
		if (!/^upload_[a-f0-9]{32}\.stage(?:\.json)?$/.test(name)) continue;
		const path = join(directory, name);
		if (lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink())
			removed.push(path);
	}
	if (removed.length)
		trashPaths(removed);
	return removed;
}

/** Startup keeps valid target-scoped receipts, including uploads from a browser draft. */
export function pruneStagedInputUploads(db: InputUploadOwner): string[] {
	const directory = stagingDirectory(db);
	if (!directory || !existsSync(directory)) return [];
	const before = readdirSync(directory)
		.filter((name) => /^upload_[a-f0-9]{32}\.stage(?:\.json)?$/.test(name))
		.map((name) => join(directory, name));
	const cache = getCache(db);
	prune(db, cache);
	const retained = new Set(
		[...cache.entries.values()].flatMap((entry) => [
			entry.storagePath,
			entry.metadataPath,
		]),
	);
	if (!cache.uploading)
		for (const path of before) {
			if (retained.has(path) || !existsSync(path)) continue;
			const stat = lstatSync(path);
			if (
				stat.isFile() &&
				!stat.isSymbolicLink() &&
				stat.mtimeMs + INPUT_UPLOAD_LIMITS.ttlMs <= cache.now()
			)
				trashStagedFile(path);
		}
	return before.filter((path) => !existsSync(path));
}

/** Reap abandoned draft scopes on Workspace startup without opening a Session or loading images. */
export function pruneWorkspaceStagedInputUploads(
	projectRoot: string,
	now = Date.now(),
): string[] {
	const root = lookupWorkspaceStoragePaths(projectRoot)?.inputUploadsDir;
	if (!root || !existsSync(root)) return [];
	const rootStat = lstatSync(root);
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
	const removed: string[] = [];
	for (const scope of readdirSync(root, { withFileTypes: true })) {
		if (!/^[a-f0-9]{64}$/.test(scope.name) || !scope.isDirectory()) continue;
		const directory = join(root, scope.name);
		// An attached cache owns its upload/pin lifecycle and expiry timers.
		if (caches.has(directory)) continue;
		const files = new Map<string, Stats>();
		for (const name of readdirSync(directory)) {
			if (!/^upload_[a-f0-9]{32}\.stage(?:\.json)?$/.test(name)) continue;
			const stat = lstatSync(join(directory, name));
			if (stat.isFile() && !stat.isSymbolicLink()) files.set(name, stat);
		}
		const tokens = new Set(
			[...files.keys()].map((name) => name.slice(0, name.indexOf("."))),
		);
		for (const token of tokens) {
			const stage = `${token}.stage`;
			const metadata = `${stage}.json`;
			const stageStat = files.get(stage),
				metadataStat = files.get(metadata);
			let expiresAt: number | undefined;
			if (metadataStat && metadataStat.size <= 4096) {
				try {
					const value = JSON.parse(
						readFileSync(join(directory, metadata), "utf8"),
					);
					if (value.version === 1 && value.upload?.upload_token === token) {
						const expiry = Date.parse(value.upload.expires_at);
						if (Number.isFinite(expiry)) expiresAt = expiry;
					}
				} catch {
					// Incomplete receipts use the same bounded file-age grace period as orphan bytes.
				}
			}
			const deadline =
				expiresAt ??
				Math.max(stageStat?.mtimeMs ?? 0, metadataStat?.mtimeMs ?? 0) +
					INPUT_UPLOAD_LIMITS.ttlMs;
			if (deadline > now) continue;
			if (stageStat) removed.push(join(directory, stage));
			if (metadataStat) removed.push(join(directory, metadata));
		}
	}
	// Bound each subprocess argument list; normalized artifacts and private DBs are outside this root.
	for (let index = 0; index < removed.length; index += 64) {
		const batch = removed.slice(index, index + 64);
		try {
			trashPaths(batch);
		} catch (error) {
			console.error("[nimblings] Failed to clean expired workspace input uploads", batch, error);
		}
	}
	return removed.filter((path) => !existsSync(path));
}

/** Release in-memory timers on host shutdown while preserving restartable metadata. */
export function releaseInputUploadCache(db: InputUploadOwner): void {
	const directory = stagingDirectory(db);
	if (!directory) return;
	const cache = caches.get(directory);
	if (!cache) return;
	if (
		cache.uploading ||
		[...cache.entries.values()].some((entry) => entry.pinned)
	)
		throw new Error("Cannot detach active upload admission.");
	for (const entry of cache.entries.values()) clearTimeout(entry.timer);
	caches.delete(directory);
}
function getCache(db: InputUploadOwner, now?: () => number, directory = stagingDirectory(db)): Cache {
	if (!directory) fail("INPUT_UPLOAD_EXPIRED", "Image upload is unavailable.");
	let cache = caches.get(directory);
	if (cache) return cache;
	cache = { entries: new Map(), uploading: 0, uploadingBytes: 0, now: now ?? Date.now };
	caches.set(directory, cache);
	if (!existsSync(directory)) return cache;
	loadStagedUploadsFromDisk(db, directory, cache);
	return cache;
}

/** Puts the still-valid uploads found in the staging directory back in the cache (after a host restart). */
function loadStagedUploadsFromDisk(
	db: InputUploadOwner,
	directory: string,
	cache: Cache,
): void {
	if (
		!lstatSync(directory).isDirectory() ||
		lstatSync(directory).isSymbolicLink()
	)
		fail("INPUT_UPLOAD_INVALID", "Image staging directory is unavailable.");
	for (const name of readdirSync(directory)) {
		if (!/^upload_[a-f0-9]{32}\.stage\.json$/.test(name)) continue;
		const metadataPath = join(directory, name);
		const storagePath = metadataPath.slice(0, -5);
		try {
			if (
				!lstatSync(metadataPath).isFile() ||
				lstatSync(metadataPath).isSymbolicLink() ||
				statSync(metadataPath).size > 4096
			)
				continue;
			const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
			if (
				metadata.version !== 1 ||
				metadata.session_id !== ownerSession(db).session_id
			)
				continue;
			const upload = metadata.upload as StagedInputUpload;
			if (
				!upload ||
				`${upload.upload_token}.stage.json` !== name ||
				!Number.isFinite(Date.parse(upload.expires_at))
			)
				continue;
			if (Date.parse(upload.expires_at) <= cache.now()) {
				trashStagedFile(storagePath);
				trashStagedFile(metadataPath);
				continue;
			}
			if (
				!existsSync(storagePath) ||
				!lstatSync(storagePath).isFile() ||
				lstatSync(storagePath).isSymbolicLink() ||
				statSync(storagePath).size !== upload.size_bytes
			)
				continue;
			parseStoredConversationInput({
				parts: [
					{
						type: "image",
						artifact_id: upload.artifact_id,
						mime: upload.mime,
						sha256: upload.sha256,
						size_bytes: upload.size_bytes,
						width: upload.width,
						height: upload.height,
						detail: "auto",
					},
				],
			});
			if (sha256Hex(readFileSync(storagePath)) !== upload.sha256) continue;
			const current = cache;
			const timer = setTimeout(
				() => {
					try {
						prune(db, current);
					} catch {
						/* Next access retries cleanup. */
					}
				},
				Math.max(1, Date.parse(upload.expires_at) - cache.now() + 1),
			);
			timer.unref?.();
			cache.entries.set(upload.upload_token, {
				upload,
				storagePath,
				metadataPath,
				pinned: 0,
				consumed: false,
				timer,
			});
		} catch {
			/* Incomplete metadata is never usable as an upload receipt. */
		}
	}
}
function prune(ignoredDb: InputUploadOwner, cache: Cache): void {
	for (const [token, entry] of cache.entries)
		if (
			!entry.pinned &&
			(entry.consumed || Date.parse(entry.upload.expires_at) <= cache.now())
		)
			remove(cache, token, entry);
}
function remove(cache: Cache, token: string, entry: Entry): void {
	clearTimeout(entry.timer);
	const paths = [entry.storagePath, entry.metadataPath].filter((path) =>
		existsSync(path),
	);
	if (
		paths.some(
			(path) => !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink(),
		)
	)
		return;
	if (paths.length) {
		try {
			trashPaths(paths);
		} catch (error) {
			// A consumed receipt stays unusable in this cache while a later prune retries cleanup.
			console.error("[nimblings] Failed to clean consumed or expired input upload", paths, error);
			return;
		}
	}
	cache.entries.delete(token);
}
function ownerSession(owner: InputUploadOwner): SessionDbRef {
	return "session" in owner ? owner.session : owner;
}
function stagingDirectory(db: InputUploadOwner): string | undefined {
	const session = ownerSession(db);
	const root = lookupWorkspaceStoragePaths(session.project_root)?.inputUploadsDir;
	return root && uploadScope(session, root);
}
function uploadScope(session: SessionDbRef, root: string): string {
	const scope = sha256Hex(
		new TextEncoder().encode(`${session.db_path}\n${session.session_id}`),
	);
	return join(root, scope);
}
function trashStagedFile(path: string): boolean {
	if (!existsSync(path)) return true;
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.isSymbolicLink()) return false;
	try {
		trashPaths([path]);
		return true;
	} catch (error) {
		console.error("[nimblings] Failed to clean unused input upload staging file", path, error);
		return false;
	}
}
function fail(code: string, message: string): never {
	throw new ConversationInputError(code, message);
}
