import type { PreparedArtifactFile } from "./preparedArtifactFile";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { TextDecoder } from "node:util";

import { ARTIFACT_FILE_THRESHOLD_BYTES } from "../storagePolicy";
import {
	assertNormalizedArtifactId,
	resolveNormalizedArtifactStoragePath,
} from "./artifactIdentityPolicy";
import { getStorageTransactionAuthority } from "../transactionLifecycle";
import type {
	ArtifactRecord,
	PutArtifactInput,
	SessionDbHandle,
	SessionDbRef,
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	fsyncDirectory,
	asUtf8Bytes,
	newStorageId,
	nowIso,
	sha256Hex,
} from "../utils";

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type ArtifactStoreFailurePoint =
	| "before_temp_open"
	| "before_temp_write"
	| "before_temp_fsync"
	| "before_rename"
	| "before_directory_fsync"
	| "after_rename_before_sql_commit"
	| "before_sql_insert";

const failureInjectorsByLifecycle = new WeakMap<
	object,
	(point: ArtifactStoreFailurePoint) => void
>();

type StagedArtifact = {
	artifact_id: string;
	bytes: Uint8Array;
	storage_path: string;
};

const stagedArtifactsByLifecycle = new WeakMap<
	object,
	Map<SessionDbRef, Map<string, StagedArtifact>>
>();

export function persistArtifactRecordForNormalizedOwnerInTx(
	tx: StorageTransaction,
	input: PutArtifactInput,
	prepared?: PreparedArtifactFile,
): ArtifactRecord {
	const artifactId = input.artifact_id ?? newStorageId("artifact");
	assertNormalizedArtifactId(artifactId);
	if ([input.text, input.bytes, prepared].filter(value => value !== undefined).length !== 1) {
		throw new Error(
			"Artifact input must provide exactly one content source.",
		);
	}
	if (!input.artifact_kind.trim())
		throw new Error("Artifact kind is required.");
	if (!input.mime.trim()) throw new Error("Artifact MIME is required.");

	const bytes = prepared ? undefined : input.bytes === undefined
		? asUtf8Bytes(input.text as string)
		: Uint8Array.from(input.bytes);
	const sha256 = prepared?.sha256 ?? sha256Hex(bytes!);
	const size = prepared?.size_bytes ?? bytes!.byteLength;
	const storageKind = prepared !== undefined ||
		input.storage_preference === "file" ||
		size > ARTIFACT_FILE_THRESHOLD_BYTES
			? "file"
			: "inline";
	const existing = getArtifactSync(tx, artifactId);
	if (existing) {
		if (!bytes) throw new Error("Prepared upload already published.");
		if (input.artifact_id === undefined) {
			throw new Error(`Generated Artifact identity collision ${artifactId}.`);
		}
		assertIdempotentArtifactPublication(existing, input, {
			bytes,
			sha256,
			storage_kind: storageKind,
		});
		verifyArtifactBytes(tx, existing, bytes);
		return existing;
	}
	const storagePath =
		storageKind === "file" ? resolveArtifactPath(tx, artifactId) : undefined;
	if (storagePath && prepared) {
		if (!getStorageTransactionAuthority(tx) || !tx.registerTransactionHooks) throw new Error("Missing transaction lifecycle.");
		const directory = dirname(storagePath);
		tx.registerTransactionHooks({
			before_commit() {
				mkdirSync(directory, { recursive: true });
				injectArtifactStoreFailure(tx, "before_rename");
				prepared.move(storagePath);
				syncDirectory(tx, directory);
				injectArtifactStoreFailure(tx, "after_rename_before_sql_commit");
			},
			after_rollback: () => prepared.rollback(),
		});
	} else if (storagePath && bytes) stageArtifactFile(tx, artifactId, storagePath, bytes, sha256);

	try {
		injectArtifactStoreFailure(tx, "before_sql_insert");
		tx.sqlite
			.prepare(`
        INSERT INTO artifacts (
          artifact_id, artifact_kind, mime, size_bytes, sha256, storage_kind,
          inline_bytes, storage_path, created_at
        ) VALUES (
          @artifact_id, @artifact_kind, @mime, @size_bytes, @sha256,
          @storage_kind, @inline_bytes, @storage_path, @created_at
        )
      `)
			.run({
				artifact_id: artifactId,
				artifact_kind: input.artifact_kind,
				mime: input.mime,
				size_bytes: size,
				sha256,
				storage_kind: storageKind,
				inline_bytes: storageKind === "inline" ? bytes! : null,
				storage_path: storagePath ?? null,
				created_at: input.created_at ?? nowIso(),
			});
	} catch (error) {
		throw new Error(`Failed to persist Artifact ${artifactId}.`, {
			cause: error,
		});
	}
	const record = getArtifactSync(tx, artifactId);
	if (!record)
		throw new Error(`Failed to read persisted Artifact ${artifactId}.`);
	return record;
}

export function setArtifactStoreFailureInjectorForTesting(
	tx: StorageTransaction,
	injector: (point: ArtifactStoreFailurePoint) => void,
): void {
	const authority = getStorageTransactionAuthority(tx);
	if (!authority || !tx.registerTransactionHooks) {
		throw new Error(
			"ArtifactStore failure injection requires an active storage transaction.",
		);
	}
	if (failureInjectorsByLifecycle.has(authority.lifecycle)) {
		throw new Error("ArtifactStore failure injection is already configured.");
	}
	failureInjectorsByLifecycle.set(authority.lifecycle, injector);
	const release = () => failureInjectorsByLifecycle.delete(authority.lifecycle);
	tx.registerTransactionHooks({
		after_commit: release,
		after_rollback: release,
	});
}

export function getArtifactSync(
	tx: StorageReader,
	artifactId: string,
): ArtifactRecord | null {
	const row = tx.sqlite
		.prepare("SELECT * FROM artifacts WHERE artifact_id = ?")
		.get(artifactId) as ArtifactSqlRow | undefined;
	return row ? artifactFromRow(row) : null;
}

export function getArtifactTextSync(
	tx: StorageReader,
	artifactId: string,
): string | null {
	const record = getArtifactSync(tx, artifactId);
	if (!record) return null;
	return strictUtf8Decoder.decode(readArtifactBytes(tx, record));
}

/**
 * Hydrates a selected Artifact page with one keyed SQL read. File-backed
 * bytes are still integrity-checked individually, but no per-Artifact query is
 * issued and callers cannot accidentally touch an out-of-page body.
 */
export function getArtifactTextsByIdsSync(
	tx: StorageReader,
	artifactIds: readonly string[],
): Map<string, string> {
	const uniqueIds = [...new Set(artifactIds)];
	if (uniqueIds.length === 0) return new Map();
	const placeholders = uniqueIds.map(() => "?").join(",");
	const rows = tx.sqlite
		.prepare(`SELECT * FROM artifacts WHERE artifact_id IN (${placeholders})`)
		.all(...uniqueIds) as ArtifactSqlRow[];
	const texts = new Map<string, string>();
	for (const row of rows) {
		const record = artifactFromRow(row);
		texts.set(
			record.artifact_id,
			strictUtf8Decoder.decode(readArtifactBytes(tx, record)),
		);
	}
	return texts;
}

export function readArtifactBytesSync(
	tx: StorageReader,
	artifactId: string,
): Uint8Array | null {
	const record = getArtifactSync(tx, artifactId);
	return record ? readArtifactBytes(tx, record) : null;
}

function assertIdempotentArtifactPublication(
	existing: ArtifactRecord,
	input: PutArtifactInput,
	actual: {
		bytes: Uint8Array;
		sha256: string;
		storage_kind: "inline" | "file";
	},
): void {
	if (
		existing.artifact_kind !== input.artifact_kind ||
		existing.mime !== input.mime ||
		existing.size_bytes !== actual.bytes.byteLength ||
		existing.sha256 !== actual.sha256 ||
		existing.storage_kind !== actual.storage_kind ||
		(input.created_at !== undefined && existing.created_at !== input.created_at)
	) {
		throw new Error(
			`Artifact ${existing.artifact_id} explicit identity metadata is inconsistent.`,
		);
	}
}

function verifyArtifactBytes(
	tx: StorageTransaction,
	record: ArtifactRecord,
	expected: Uint8Array,
): void {
	const actual = readArtifactBytes(tx, record);
	if (!equalBytes(actual, expected)) {
		throw new Error(
			`Reusable Artifact ${record.artifact_id} bytes are inconsistent.`,
		);
	}
}

function resolveArtifactPath(
	tx: StorageReader,
	artifactId: string,
): string {
	const session = getStorageTransactionAuthority(tx)?.session ?? tx.session;
	return resolveNormalizedArtifactStoragePath(session.project_root, session.session_id, artifactId);
}

function stageArtifactFile(
	tx: StorageTransaction,
	artifactId: string,
	storagePath: string,
	bytes: Uint8Array,
	sha256: string,
): void {
	const authority = getStorageTransactionAuthority(tx);
	if (!authority || !tx.registerTransactionHooks) {
		throw new Error(
			"File-backed Artifacts require an internal storage transaction lifecycle.",
		);
	}
	let sessionArtifacts = stagedArtifactsByLifecycle.get(authority.lifecycle);
	if (!sessionArtifacts) {
		sessionArtifacts = new Map();
		stagedArtifactsByLifecycle.set(authority.lifecycle, sessionArtifacts);
	}
	let staged = sessionArtifacts.get(authority.session);
	if (!staged) {
		staged = new Map();
		sessionArtifacts.set(authority.session, staged);
	}
	const prior = staged.get(artifactId);
	if (prior) {
		if (prior.storage_path !== storagePath || !equalBytes(prior.bytes, bytes)) {
			throw new Error(
				`Staged Artifact ${artifactId} identity is inconsistent.`,
			);
		}
		return;
	}

	const storageDirectory = dirname(storagePath);
	const artifactRoot = dirname(storageDirectory);
	const rootExisted = existsSync(artifactRoot);
	const directoryExisted = existsSync(storageDirectory);
	mkdirSync(storageDirectory, { recursive: true });
	const tempPath = `${storagePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeAndSyncFile(tx, tempPath, bytes);
	} catch (error) {
		unlinkIfOwnedTemp(tempPath);
		cleanupOwnedEmptyDirectories(
			artifactRoot,
			storageDirectory,
			rootExisted,
			directoryExisted,
		);
		throw error;
	}
	const capturedBytes = Uint8Array.from(bytes);
	staged.set(artifactId, {
		artifact_id: artifactId,
		bytes: capturedBytes,
		storage_path: storagePath,
	});
	let createdFinal = false;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		staged?.delete(artifactId);
		if (staged?.size === 0) sessionArtifacts?.delete(authority.session);
		if (sessionArtifacts?.size === 0) {
			stagedArtifactsByLifecycle.delete(authority.lifecycle);
		}
		cleanupOwnedEmptyDirectories(
			artifactRoot,
			storageDirectory,
			rootExisted,
			directoryExisted,
		);
	};
	tx.registerTransactionHooks({
		before_commit: () => {
			if (existsSync(storagePath)) {
				verifyFile(storagePath, capturedBytes, sha256);
				unlinkIfOwnedTemp(tempPath);
				return;
			}
			injectArtifactStoreFailure(tx, "before_rename");
			renameSync(tempPath, storagePath);
			createdFinal = true;
			syncDirectory(tx, storageDirectory);
			injectArtifactStoreFailure(tx, "after_rename_before_sql_commit");
		},
		after_commit: () => {
			unlinkIfOwnedTemp(tempPath);
			release();
		},
		after_rollback: () => {
			unlinkIfOwnedTemp(tempPath);
			if (createdFinal && existsSync(storagePath)) {
				try {
					verifyFile(storagePath, capturedBytes, sha256);
					unlinkSync(storagePath);
					fsyncDirectory(storageDirectory);
				} catch {
					// Preserve any path whose exact task-owned bytes cannot be proved.
				}
			}
			release();
		},
	});
}

function writeAndSyncFile(
	tx: StorageTransaction,
	path: string,
	bytes: Uint8Array,
): void {
	injectArtifactStoreFailure(tx, "before_temp_open");
	const fd = openSync(path, "wx", 0o600);
	try {
		injectArtifactStoreFailure(tx, "before_temp_write");
		writeFileSync(fd, bytes);
		injectArtifactStoreFailure(tx, "before_temp_fsync");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function syncDirectory(tx: StorageTransaction, path: string): void {
	injectArtifactStoreFailure(tx, "before_directory_fsync");
	fsyncDirectory(path);
}

function injectArtifactStoreFailure(
	tx: StorageTransaction,
	point: ArtifactStoreFailurePoint,
): void {
	const authority = getStorageTransactionAuthority(tx);
	if (!authority) return;
	failureInjectorsByLifecycle.get(authority.lifecycle)?.(point);
}

function unlinkIfOwnedTemp(path: string): void {
	if (!existsSync(path)) return;
	try {
		unlinkSync(path);
	} catch {
		// Best-effort cleanup. A stale .tmp is never treated as a committed Artifact.
	}
}

function verifyFile(
	path: string,
	expectedBytes: Uint8Array,
	expectedSha256: string,
): void {
	const actual = readFileSync(path);
	if (
		actual.byteLength !== expectedBytes.byteLength ||
		sha256Hex(actual) !== expectedSha256 ||
		!equalBytes(actual, expectedBytes)
	) {
		throw new Error("Existing Artifact file bytes are inconsistent.");
	}
}

function readArtifactBytes(
	tx: StorageReader,
	record: ArtifactRecord,
): Uint8Array {
	let bytes: Uint8Array;
	if (record.storage_kind === "inline") {
		if (!record.inline_bytes || record.storage_path) {
			throw new Error(
				`Artifact ${record.artifact_id} inline representation is invalid.`,
			);
		}
		bytes = Uint8Array.from(record.inline_bytes);
	} else {
		if (record.inline_bytes || !record.storage_path) {
			throw new Error(
				`Artifact ${record.artifact_id} file representation is invalid.`,
			);
		}
		const staged = stagedArtifactFor(tx, record.artifact_id);
		if (staged && staged.storage_path !== record.storage_path) {
			throw new Error(`Artifact ${record.artifact_id} staged path is invalid.`);
		}
		bytes = staged?.bytes ?? readFileSync(record.storage_path);
	}
	if (
		bytes.byteLength !== record.size_bytes ||
		sha256Hex(bytes) !== record.sha256
	) {
		throw new Error(
			`Artifact ${record.artifact_id} failed byte-integrity verification.`,
		);
	}
	return bytes;
}

function stagedArtifactFor(
	tx: StorageReader,
	artifactId: string,
): StagedArtifact | undefined {
	const authority = getStorageTransactionAuthority(tx);
	if (!authority) return undefined;
	return stagedArtifactsByLifecycle
		.get(authority.lifecycle)
		?.get(authority.session)
		?.get(artifactId);
}

function artifactFromRow(row: ArtifactSqlRow): ArtifactRecord {
	return {
		artifact_id: row.artifact_id,
		artifact_kind: row.artifact_kind,
		mime: row.mime,
		size_bytes: row.size_bytes,
		sha256: row.sha256,
		storage_kind: row.storage_kind,
		inline_bytes: row.inline_bytes ?? undefined,
		storage_path: row.storage_path ?? undefined,
		created_at: row.created_at,
	};
}

function cleanupOwnedEmptyDirectories(
	root: string,
	directory: string,
	rootExisted: boolean,
	directoryExisted: boolean,
): void {
	if (!directoryExisted) {
		try {
			rmdirSync(directory);
		} catch {
			// Preserve non-empty or externally managed directories.
		}
	}
	if (!rootExisted) {
		try {
			rmdirSync(root);
		} catch {
			// Preserve non-empty or externally managed directories.
		}
	}
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) return false;
	for (let index = 0; index < left.byteLength; index += 1) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}

type ArtifactSqlRow = {
	artifact_id: string;
	artifact_kind: string;
	mime: string;
	size_bytes: number;
	sha256: string;
	storage_kind: "inline" | "file";
	inline_bytes: Uint8Array | null;
	storage_path: string | null;
	created_at: string;
};
