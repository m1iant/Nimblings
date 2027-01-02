import { ensureWorkspaceStoragePaths, lookupWorkspaceStoragePaths } from "../../config";
import { fileIdentity, checkFile, preparedArtifactFile, type FileIdentity, type PreparedArtifactFile } from "../operations/preparedArtifactFile";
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
	readdirSync, renameSync, rmSync, unlinkSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	CONVERSATION_INPUT_LIMITS,
	ConversationInputError,
	inspectInputImage,
	type InputImageMime,
	type StoredImageInputPart,
	type StoredFileInputPart,
	type TransportFileInputPart,
	type TransportImageInputPart,
	sanitizeAttachmentFilename,
	normalizeAttachmentMime,
	parseStoredConversationInput,
} from "../../core";
import type { SessionDbHandle, SessionDbRef } from "../types";
import { newStorageId, sha256Hex } from "../utils";

export const INPUT_UPLOAD_LIMITS = {
	ttlMs: 2 * 60 * 60_000,
	chunkBytes: 4 * 1024 * 1024,
	maxActiveUploads: 8,
	maxSessionImageBytes: 100 * 1024 * 1024,
	maxSessionBytes: 100 * 1024 * 1024,
	maxSessionImages: 20,
	maxSmallFileBytes: 20 * 1024 * 1024,
	maxSessionFiles: 64,
	maxSessionFileBytes: 2 * 1024 * 1024 * 1024,
} as const;
export type StagedInputUpload = {
	filename?: string;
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
export type StagedFileUpload = StoredFileInputPart & { upload_token: string; expires_at: string };
type UploadReceipt = StagedInputUpload | StagedFileUpload;
type Entry = {
	cancelToken?: string;
	identity?: FileIdentity;
	metadataPath: string;
	upload: UploadReceipt;
	storagePath: string;
	pinned: number;
	consumed: boolean;
	timer: ReturnType<typeof setTimeout>;
};
export const pendingInputUploads = new Map<string, Promise<void>>();
type Cache = {
	partTimer?: ReturnType<typeof setTimeout>;
	entries: Map<string, Entry>;
	uploading: number;
	uploadingBytes: number;
	now: () => number;
};
const caches = new Map<string, Cache>();
const cancelTokenPattern = /^[A-Za-z0-9_-]{1,128}$/;
// A DELETE can arrive before the first POST has even created a staging directory.
const cancelledImages = new Map<string, Map<string, number>>();

function rememberCancellation(dbPath: string, token: string) {
	const tokens = cancelledImages.get(dbPath) ?? new Map<string, number>();
	tokens.delete(token);
	tokens.set(token, Date.now() + 5 * 60_000);
	if (tokens.size > 256) tokens.delete(tokens.keys().next().value!);
	cancelledImages.delete(dbPath);
	cancelledImages.set(dbPath, tokens);
	if (cancelledImages.size > 256) cancelledImages.delete(cancelledImages.keys().next().value!);
}

/** Binary input is bounded while reading, independently of the ordinary JSON body limit. */
export async function stageInputImageUpload(
	db: InputUploadOwner,
	body: AsyncIterable<Uint8Array>,
	options: {
		cancelToken?: string;
		contentType?: string;
		filename?: string;
		contentLength?: number;
		now?: () => number;
	} = {},
): Promise<StagedInputUpload> {
	const { cancelToken } = options;
	if (cancelToken !== undefined && !cancelTokenPattern.test(cancelToken))
		fail("INPUT_UPLOAD_INVALID", "Invalid X-Input-Cancel-Token.");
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
			...(options.filename === undefined ? {} : { filename: sanitizeAttachmentFilename(options.filename, image.mime === "image/jpeg" ? "image.jpg" : image.mime.replace("/", ".")) }),
			sha256: sha256Hex(bytes),
			size_bytes: bytes.length,
			expires_at: new Date(
				cache.now() + INPUT_UPLOAD_LIMITS.ttlMs,
			).toISOString(),
		};
		// No await between this check and registration. A later DELETE sees the entry.
		if (cancelToken && (cancelledImages.get(session.db_path)?.get(cancelToken) ?? 0) > Date.now())
			fail("upload_cancelled", "Image upload cancelled.");
		const { storagePath, metadataPath } = writeStagedUploadFiles(directory, session.session_id, upload, bytes, cancelToken);
		registerStagedUpload(db, cache, upload, storagePath, metadataPath, cancelToken);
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
	const images = [...cache.entries.values()].filter(entry => !("type" in entry.upload));
	const reserved = cache.uploading + images.length;
	const bytesInUse = images.reduce(
		(total, entry) => total + entry.upload.size_bytes,
		0,
	);
	if (
		reserved >= INPUT_UPLOAD_LIMITS.maxSessionImages ||
		bytesInUse + cache.uploadingBytes + reservedBytes >
			INPUT_UPLOAD_LIMITS.maxSessionImageBytes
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
	upload: UploadReceipt,
	bytes: Buffer,
	cancelToken?: string,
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
		removeStagedFile(storagePath);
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
					cancelToken,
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
		removeStagedFile(storagePath);
		removeStagedFile(metadataPath);
		throw error;
	}
	return { storagePath, metadataPath };
}

/** Puts the staged upload in the cache with its expiry timer. */
function registerStagedUpload(
	db: InputUploadOwner,
	cache: Cache,
	upload: UploadReceipt,
	storagePath: string,
	metadataPath: string,
	cancelToken?: string,
): void {
	const timer = setTimeout(() => {
		try {
			prune(db, cache);
		} catch {
			/* Retry exact-file cleanup at the next cache access/startup. */
		}
	}, Math.max(1, Date.parse(upload.expires_at) - cache.now() + 1));
	timer.unref?.();
	cache.entries.set(upload.upload_token, {
		cancelToken,
		upload,
		storagePath,
		metadataPath,
		pinned: 0,
		consumed: false,
		timer,
	});
}

/** Bounded in-memory receipts only. Large files require a separate streamed publisher. */
export function stageSmallInputFile(
	db: InputUploadOwner,
	bytes: Uint8Array,
	options: { filename: string; mime?: string },
): StagedFileUpload {
	const session = ownerSession(db);
	const directory = uploadScope(session, ensureWorkspaceStoragePaths(session.project_root).inputUploadsDir);
	const cache = getCache(db, undefined, directory);
	prune(db, cache);
	if (bytes.byteLength > INPUT_UPLOAD_LIMITS.maxSmallFileBytes)
		fail("INPUT_FILE_TOO_LARGE", "Use chunked upload for larger files.");
	const files = [...cache.entries.values()].filter(entry => "type" in entry.upload);
	const active = existsSync(directory) ? readdirSync(directory)
		.filter(name => /^upload_[a-f0-9]{32}\.part\.json$/.test(name))
		.map(name => readUploadMetadata(join(directory, name)))
		.filter(part => Date.parse(part.expires_at) > cache.now()) : [];
	if (files.length + active.length >= INPUT_UPLOAD_LIMITS.maxSessionFiles ||
		files.reduce((total, entry) => total + entry.upload.size_bytes, bytes.byteLength) +
		active.reduce((sum, part) => sum + part.size_bytes, 0) > INPUT_UPLOAD_LIMITS.maxSessionFileBytes)
		fail("INPUT_UPLOAD_CAPACITY", "Session file upload cache is full.");
	const upload: StagedFileUpload = {
		type: "file", filename: sanitizeAttachmentFilename(options.filename),
		mime: normalizeAttachmentMime(options.mime), size_bytes: bytes.byteLength, sha256: sha256Hex(bytes),
		artifact_id: newStorageId("artifact"), upload_token: "upload_" + randomUUID().replaceAll("-", ""),
		expires_at: new Date(cache.now() + INPUT_UPLOAD_LIMITS.ttlMs).toISOString(),
	};
	const { storagePath, metadataPath } = writeStagedUploadFiles(directory, session.session_id, upload, Buffer.from(bytes));
	const identity = fileIdentity(lstatSync(storagePath));
	writeUploadMetadata(metadataPath, { version: 1, session_id: session.session_id, identity, upload });
	registerCompletedFile(db, upload, identity);
	return { ...upload };
}

export function storedPartForUpload(
	pin: ReturnType<typeof pinStagedInputUpload>,
	part: TransportImageInputPart | TransportFileInputPart,
): StoredImageInputPart | StoredFileInputPart {
	if (pin.image.type === "image" && part.type === "image")
		return { ...pin.image, detail: part.detail ?? "auto" };
	if (pin.image.type === "file" && part.type === "file") return pin.image;
	throw new ConversationInputError("INPUT_UPLOAD_INVALID", "Upload type does not match the submitted attachment.");
}

/** Only a live pin may read the staged bytes for publication. */
export function pinStagedInputUpload(
	db: InputUploadOwner,
	artifactId: string,
	token: string,
): {
	image: Omit<StoredImageInputPart, "detail"> | StoredFileInputPart;
	publication(): { prepared: PreparedArtifactFile } | { bytes: Buffer };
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
		image: "type" in metadata ? metadata : { type: "image", ...metadata },
		publication() {
			if (released) throw new Error("Upload pin has been released.");
			if (!entry.identity) return { bytes: this.readBytes() };
			return { prepared: preparedArtifactFile(entry.storagePath, entry.identity, metadata.size_bytes, metadata.sha256, identity => {
				entry.identity = identity;
				const receipt = readUploadMetadata(entry.metadataPath);
				writeUploadMetadata(entry.metadataPath, { ...receipt, identity });
			}) };
		},
		readBytes() {
			if (entry.upload.size_bytes > INPUT_UPLOAD_LIMITS.maxSmallFileBytes) throw new Error("Use prepared file publication.");
			if (released) throw new Error("Upload pin has been released.");
			if (!lstatSync(entry.storagePath).isFile())
				throw new Error("Staged image must be a regular file.");
			const fd = openSync(entry.storagePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.upload.size_bytes)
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
	if (!safeScope(directory)) throw new Error("Unsafe input upload staging directory.");
	const cache = caches.get(directory);
	if (
		cache &&
		(cache.uploading > 0 ||
			[...cache.entries.values()].some((entry) => entry.pinned > 0))
	)
		throw new Error("Cannot clear uploads while admission is active.");
	if (cache)
		for (const entry of cache.entries.values()) clearTimeout(entry.timer);
	clearTimeout(cache?.partTimer);
	caches.delete(directory);
	if (!existsSync(directory)) return [];
	if (
		!lstatSync(directory).isDirectory() ||
		lstatSync(directory).isSymbolicLink()
	)
		throw new Error("Unsafe input upload staging directory.");
	const removed: string[] = [];
	for (const name of readdirSync(directory)) {
		if (!/^upload_[a-f0-9]{32}\.(stage|part)(?:\.json)?$/.test(name)) continue;
		const path = join(directory, name);
		if (lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink())
			removed.push(path);
	}
	for (const path of removed) rmSync(path, { force: true });
	return removed;
}

/** Startup keeps valid target-scoped receipts, including uploads from a browser draft. */
export function pruneStagedInputUploads(db: InputUploadOwner): string[] {
	const directory = stagingDirectory(db);
	if (!directory || !safeScope(directory) || !existsSync(directory)) return [];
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
				removeStagedFile(path);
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
			if (!/^upload_[a-f0-9]{32}\.(stage|part)(?:\.json)?$/.test(name)) continue;
			const stat = lstatSync(join(directory, name));
			if (stat.isFile() && !stat.isSymbolicLink()) files.set(name, stat);
		}
		const tokens = new Set(
			[...files.keys()].map((name) => name.slice(0, name.indexOf("."))),
		);
		for (const token of tokens) {
			const stage = files.has(token + ".stage") || files.has(token + ".stage.json") ? token + ".stage" : token + ".part";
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
	for (const path of removed) {
		try { rmSync(path, { force: true }); }
		catch { console.error("[nimblings] Failed to clean expired workspace input upload"); }
	}
	return removed.filter((path) => !existsSync(path));
}

/** Release in-memory timers on host shutdown while preserving restartable metadata. */
export function releaseInputUploadCache(db: InputUploadOwner, directory = stagingDirectory(db)): void {
	if (!directory) return;
	const cache = caches.get(directory);
	if (!cache) return;
	if (
		cache.uploading ||
		[...cache.entries.values()].some((entry) => entry.pinned)
	)
		throw new Error("Cannot detach active upload admission.");
	for (const entry of cache.entries.values()) clearTimeout(entry.timer);
	clearTimeout(cache?.partTimer);
	caches.delete(directory);
}
export function fileUploadScope(db: InputUploadOwner, now?: () => number) {
	const session = ownerSession(db);
	const directory = uploadScope(session, ensureWorkspaceStoragePaths(session.project_root).inputUploadsDir);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	if (!lstatSync(directory).isDirectory()) fail("INPUT_UPLOAD_INVALID", "Unsafe upload directory.");
	const cache = getCache(db, now, directory);
	prune(db, cache);
	return { directory, session };
}

export function readUploadMetadata(path: string) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		fileIdentity(stat);
		if (stat.size > 4096) throw new Error("Invalid upload receipt.");
		return JSON.parse(readFileSync(fd, "utf8"));
	} finally { closeSync(fd); }
}

export function writeUploadMetadata(path: string, value: unknown) {
	const temp = path + "." + randomUUID() + ".tmp";
	const fd = openSync(temp, "wx", 0o600);
	try {
		try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); }
		finally { closeSync(fd); }
		renameSync(temp, path);
	} finally { if (existsSync(temp)) unlinkSync(temp); }
}

export function registerCompletedFile(db: InputUploadOwner, upload: StagedFileUpload, identity: FileIdentity) {
	const { directory } = fileUploadScope(db);
	const cache = getCache(db);
	const path = join(directory, upload.upload_token + ".stage");
	if (!cache.entries.has(upload.upload_token)) registerStagedUpload(db, cache, upload, path, path + ".json");
	cache.entries.get(upload.upload_token)!.identity = identity;
}

function getCache(db: InputUploadOwner, now?: () => number, directory = stagingDirectory(db)): Cache {
	if (!directory) fail("INPUT_UPLOAD_EXPIRED", "Image upload is unavailable.");
	let cache = caches.get(directory);
	if (cache) return cache;
	cache = { entries: new Map(), uploading: 0, uploadingBytes: 0, now: now ?? Date.now };
	caches.set(directory, cache);
	if (!existsSync(directory)) return cache;
	loadStagedUploadsFromDisk(db, directory, cache);
	sweepPartialUploads(directory);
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
			const metadata = readUploadMetadata(metadataPath);
			if (
				metadata.version !== 1 ||
				metadata.session_id !== ownerSession(db).session_id
			)
				continue;
			const upload = metadata.upload as UploadReceipt;
			if (
				!upload ||
				`${upload.upload_token}.stage.json` !== name ||
				!Number.isFinite(Date.parse(upload.expires_at))
			)
				continue;
			if (Date.parse(upload.expires_at) <= cache.now()) {
				removeStagedFile(storagePath);
				removeStagedFile(metadataPath);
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
					"type" in upload ? {
						type: "file", filename: upload.filename, mime: upload.mime,
						artifact_id: upload.artifact_id, sha256: upload.sha256, size_bytes: upload.size_bytes,
					} : {
						type: "image",
						...(upload.filename === undefined ? {} : { filename: upload.filename }),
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
			if ("type" in upload && metadata.identity) {
				checkFile(lstatSync(storagePath), metadata.identity, upload.size_bytes);
			} else if (upload.size_bytes > INPUT_UPLOAD_LIMITS.maxSmallFileBytes || sha256Hex(readFileSync(storagePath)) !== upload.sha256) continue;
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
				identity: "type" in upload ? metadata.identity : undefined,
				cancelToken: metadata.cancelToken,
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
export function discardUnpinnedImage(owner: InputUploadOwner, token: string): boolean | undefined {
	if (!cancelTokenPattern.test(token)) return;
	const directory = stagingDirectory(owner);
	if (directory && !safeScope(directory)) return;
	const cache = directory && existsSync(directory) ? getCache(owner, undefined, directory) : undefined;
	const entry = cache?.entries.get(token) ?? (cache && [...cache.entries.values()].find(item => item.cancelToken === token));
	if (!entry || !cache) {
		rememberCancellation(ownerSession(owner).db_path, token);
		return token.startsWith("upload_") ? undefined : true;
	}
	if ("type" in entry.upload) return;
	if (entry.pinned || entry.consumed) return false;
	const id = entry.upload.upload_token;
	remove(cache, id, entry);
	return !cache.entries.has(id);
}

/** Called inside the per-upload serial section, after validating the on-disk receipt. */
export function discardUnpinnedFile(owner: InputUploadOwner, token: string): boolean {
	const cache = getCache(owner);
	const entry = cache.entries.get(token);
	if (!entry || entry.pinned || entry.consumed || !("type" in entry.upload) || entry.upload.type !== "file") return false;
	unlinkSync(entry.storagePath);
	clearTimeout(entry.timer);
	cache.entries.delete(token);
	unlinkSync(entry.metadataPath);
	return true;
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
	if (!safeScope(dirname(entry.storagePath))) return;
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
			for (const path of paths) rmSync(path, { force: true });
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
function safeScope(directory: string) {
	return [dirname(directory), directory].every(path => {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		return !stat || stat.isDirectory();
	});
}
export function uploadScope(session: SessionDbRef, root: string): string {
	const scope = sha256Hex(
		new TextEncoder().encode(`${session.db_path}\n${session.session_id}`),
	);
	return join(root, scope);
}
function removeStagedFile(path: string): boolean {
	if (!existsSync(path)) return true;
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.isSymbolicLink()) return false;
	try {
		rmSync(path, { force: true });
		return true;
	} catch (error) {
		console.error("[nimblings] Failed to clean unused input upload staging file", path, error);
		return false;
	}
}
function fail(code: string, message: string): never {
	throw new ConversationInputError(code, message);
}

/** One deadline per attached directory, including incomplete uploads recovered at startup. */
export function sweepPartialUploads(directory: string) {
	const cache = caches.get(directory);
	if (!cache) return;
	clearTimeout(cache.partTimer);
	const now = cache.now();
	let next = Infinity;
	const retry = () => { next = Math.min(next, now + 30_000); };
	try {
		if (!lstatSync(directory).isDirectory()) return;
		const ids = new Set(readdirSync(directory).filter(n => /^upload_[0-9a-f]{32}\.part(?:\.json)?$/.test(n)).map(n => n.split(".")[0]!));
		for (const id of ids) {
			const part = join(directory,id+".part"), receipt = part+".json", stage = join(directory,id+".stage");
			if (pendingInputUploads.has(part)) { retry(); continue; }
			try {
				const stat = (path: string) => lstatSync(path,{throwIfNoEntry:false});
				const data = stat(part), meta = stat(receipt);
				if (!data && stat(stage+".json")) {
					if (meta?.isFile()) unlinkSync(receipt);
					continue;
				}
				const moved = !data && stat(stage);
				let expiry = NaN;
				try {
					const record = readUploadMetadata(receipt);
					if (record.upload_id === id) expiry = Date.parse(record.expires_at);
				} catch { /* Orphaned or damaged receipt: use file age. */ }
				if (!Number.isFinite(expiry)) expiry = Math.max(data?.mtimeMs ?? 0, meta?.mtimeMs ?? 0,
					moved ? moved.mtimeMs : 0) + INPUT_UPLOAD_LIMITS.ttlMs;
				if (expiry > now) { next = Math.min(next, expiry); continue; }
				if (data?.isFile()) unlinkSync(part);
				if (moved && moved.isFile()) unlinkSync(stage);
				if (meta?.isFile()) unlinkSync(receipt);
			} catch { retry(); }
		}
	} catch { retry(); }
	if (Number.isFinite(next)) {
		cache.partTimer = setTimeout(() => sweepPartialUploads(directory), Math.max(1,Math.min(next-now+1,INPUT_UPLOAD_LIMITS.ttlMs)));
		cache.partTimer.unref?.();
	}
}
