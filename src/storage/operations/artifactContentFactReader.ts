import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { TextDecoder } from "node:util";
import {
	materializeUserVisibleRuntimeText,
	type FactViewBoundary,
} from "../../core";
import {
	nodeArtifactFileSystem,
	type ArtifactFileSystem,
} from "./artifactFilesystem";
import {
	lookupNormalizedArtifactStoragePath,
} from "./artifactIdentityPolicy";
import type {
	StorageReader,
} from "../types";
import {
	sha256Hex,
} from "../utils";
import {
	ArtifactFactError,
	type ArtifactMetadataFact,
	type ArtifactPublicPreview,
	type ArtifactRangeRead,
	type ArtifactRepresentationRow,
	type VerifiedArtifactDeliverySource,
	artifactFactError,
	readArtifactMetadataSync,
} from "./artifactFactReader";

export const ARTIFACT_CONTENT_RANGE_MAX_BYTES = 1024 * 1024;
export const ARTIFACT_PUBLIC_PREVIEW_MAX_BYTES = 64 * 1024;

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const HASH_CHUNK_BYTES = 64 * 1024;

export function readArtifactRangeSync(
	tx: StorageReader,
	input: {
		artifact_id: string;
		offset?: number;
		max_bytes: number;
		view_boundary?: FactViewBoundary;
		file_system?: ArtifactFileSystem;
	},
): ArtifactRangeRead | null {
	const viewBoundary = input.view_boundary ?? { kind: "current_latest" };
	const metadata = readArtifactMetadataSync(
		tx,
		input.artifact_id,
		viewBoundary,
	);
	if (!metadata) return null;
	const offset = input.offset ?? 0;
	assertArtifactRange(offset, input.max_bytes);
	const representation = readArtifactRepresentationRow(tx, metadata);
	const end = Math.min(metadata.size_bytes, offset + input.max_bytes);
	const length = Math.max(0, end - Math.min(offset, metadata.size_bytes));
	const selected = readBoundedRepresentationRange(
		tx,
		representation,
		Math.min(offset, metadata.size_bytes),
		length,
		input.file_system ?? nodeArtifactFileSystem,
	);
	return {
		metadata,
		offset,
		bytes: selected.bytes,
		truncated_before: offset > 0,
		truncated_after: end < metadata.size_bytes,
		integrity: selected.integrity,
	};
}

export function artifactDeliveryPlan(tx: StorageReader, metadata: ArtifactMetadataFact) {
	const row = readArtifactRepresentationRow(tx, metadata);
	assertRepresentationShape(row);
	return row.storage_kind === "file" ? { path: artifactFilePath(tx,row), sha256: row.sha256, size: row.size_bytes } : undefined;
}

export function verifyArtifactContentForDeliverySync(
	tx: StorageReader,
	artifactId: string,
	viewBoundary: FactViewBoundary = { kind: "current_latest" },
	fileSystem: ArtifactFileSystem = nodeArtifactFileSystem,
): VerifiedArtifactDeliverySource | null {
	const metadata = readArtifactMetadataSync(tx, artifactId, viewBoundary);
	if (!metadata) return null;
	const representation = readArtifactRepresentationRow(tx, metadata);
	return {
		metadata,
		integrity: "verified",
		content: verifyArtifactRepresentation(tx, representation, fileSystem),
	};
}

/**
 * The whole content of a published Artifact decoded as strict UTF-8, under the
 * same publication, boundary, path, link, inode, size and sha256 checks as the
 * other reads here. Null when the Artifact is not published by the boundary.
 */
export function readPublishedArtifactTextSync(
	tx: StorageReader,
	artifactId: string,
	viewBoundary: FactViewBoundary = { kind: "current_latest" },
	fileSystem: ArtifactFileSystem = nodeArtifactFileSystem,
): string | null {
	const metadata = readArtifactMetadataSync(tx, artifactId, viewBoundary);
	if (!metadata) return null;
	const record = readArtifactRepresentationRow(tx, metadata);
	return strictUtf8Decoder.decode(readVerifiedArtifactBytes(tx, record, fileSystem));
}

/** Validate publication and filesystem identity without loading the payload. */
export function probeArtifactContentSync(tx: StorageReader, id: string): void {
	const metadata = readArtifactMetadataSync(tx, id, { kind: "current_latest" });
	if (!metadata) artifactFactError("artifact_identity_invalid", "Unpublished attachment.");
	const record = readArtifactRepresentationRow(tx, metadata);
	assertRepresentationShape(record);
	if (record.storage_kind === "inline") return;
	const path = artifactFilePath(tx, record);
	try {
		const stat = nodeArtifactFileSystem.lstat(path);
		if (!stat.isFile() || stat.size !== record.size_bytes) artifactContentInvalid(id);
	} catch (error) {
		rethrowArtifactFileFailure(id, error);
	}
}

export function readNodeInputArtifactSync(
	tx: StorageReader,
	artifactId: string,
	remaining: number,
) {
	const metadata = readArtifactMetadataSync(tx, artifactId, {
		kind: "current_latest",
	});
	if (!metadata || metadata.size_bytes > remaining)
		throw new Error("Missing or oversized incoming artifact");
	const record = readArtifactRepresentationRow(tx, metadata);
	return {
		metadata,
		bytes: readVerifiedArtifactBytes(tx, record, nodeArtifactFileSystem),
	};
}

export function readArtifactPublicPreviewSync(
	tx: StorageReader,
	artifactId: string,
	viewBoundary: FactViewBoundary = { kind: "current_latest" },
	fileSystem: ArtifactFileSystem = nodeArtifactFileSystem,
): ArtifactPublicPreview | null {
	const metadata = readArtifactMetadataSync(tx, artifactId, viewBoundary);
	if (!metadata) return null;
	const representation = readArtifactRepresentationRow(tx, metadata);
	if (!isTextMime(metadata.mime)) {
		validateBoundedRepresentation(
			tx,
			representation,
			fileSystem,
		);
		return {
			view_boundary: viewBoundary,
			metadata,
			integrity: "partial",
			content: {
				kind: "omitted",
				reason: "binary_content",
				omitted: true,
				truncated: false,
			},
		};
	}
	const length = Math.min(
		metadata.size_bytes,
		ARTIFACT_PUBLIC_PREVIEW_MAX_BYTES,
	);
	const selected = readBoundedRepresentationRange(
		tx,
		representation,
		0,
		length,
		fileSystem,
	);
	const truncatedAfter = length < metadata.size_bytes;
	const decoded = decodeBoundedUtf8Prefix(
		selected.bytes,
		truncatedAfter,
		metadata.artifact_id,
	);
	const publicText = materializeUserVisibleRuntimeText(decoded.text);
	return {
		view_boundary: viewBoundary,
		metadata,
		integrity: selected.integrity,
		content: {
			kind: "text",
			text: publicText.text,
			omitted: false,
			truncated:
				truncatedAfter || decoded.trimmed_bytes > 0 || publicText.omitted,
			source_bytes_read: selected.bytes.byteLength,
		},
	};
}

function readArtifactRepresentationRow(
	tx: StorageReader,
	metadata: ArtifactMetadataFact,
): ArtifactRepresentationRow {
	const row = tx.sqlite
		.prepare(`
			SELECT artifact_id, artifact_kind, mime, size_bytes, sha256, storage_kind,
			       inline_bytes IS NOT NULL AS has_inline_bytes,
			       length(inline_bytes) AS inline_size_bytes,
			       storage_path, created_at
			FROM artifacts WHERE artifact_id=?
		`)
		.get(metadata.artifact_id) as ArtifactRepresentationRow | undefined;
	if (
		!row ||
		row.artifact_kind !== metadata.artifact_kind ||
		row.mime !== metadata.mime ||
		row.size_bytes !== metadata.size_bytes ||
		row.created_at !== metadata.created_at
	) {
		artifactFactError(
			"artifact_identity_invalid",
			`Artifact ${metadata.artifact_id} metadata changed during its read.`,
		);
	}
	return row;
}

function readBoundedRepresentationRange(
	tx: StorageReader,
	record: ArtifactRepresentationRow,
	offset: number,
	length: number,
	fileSystem: ArtifactFileSystem,
): { bytes: Uint8Array; integrity: "verified" | "partial" } {
	assertRepresentationShape(record);
	if (record.storage_kind === "inline") {
		const bytes = readInlineArtifactBytes(tx, record.artifact_id, offset, length);
		if (offset === 0 && bytes.byteLength === record.size_bytes) {
			assertArtifactIntegrity(record, bytes.byteLength, sha256Hex(bytes));
			return { bytes, integrity: "verified" };
		}
		return { bytes, integrity: "partial" };
	}
	const opened = openBoundedArtifactFile(tx, record, fileSystem);
	try {
		const bytes = new Uint8Array(length);
		readFileSelection(record, opened.file_descriptor, bytes, offset, fileSystem);
		assertFileStable(record, opened.before, fileSystem.fstat(opened.file_descriptor));
		return { bytes, integrity: "partial" };
	} catch (error) {
		rethrowArtifactFileFailure(record.artifact_id, error);
	} finally {
		closeArtifactFile(record.artifact_id, opened.file_descriptor, fileSystem);
	}
}

function verifyArtifactRepresentation(
	tx: StorageReader,
	record: ArtifactRepresentationRow,
	fileSystem: ArtifactFileSystem,
): VerifiedArtifactDeliverySource["content"] {
	assertRepresentationShape(record);
	if (record.storage_kind === "inline") {
		const bytes = readInlineArtifactBytes(
			tx,
			record.artifact_id,
			0,
			record.size_bytes,
		);
		assertArtifactIntegrity(record, bytes.byteLength, sha256Hex(bytes));
		return { kind: "inline", bytes };
	}
	const opened = openBoundedArtifactFile(tx, record, fileSystem);
	let ownedDescriptor: number | undefined = opened.file_descriptor;
	try {
		const digest = createHash("sha256");
		const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
		let position = 0;
		while (position < opened.before.size) {
			const read = fileSystem.read(
				opened.file_descriptor,
				chunk,
				0,
				Math.min(chunk.byteLength, opened.before.size - position),
				position,
			);
			if (read <= 0) artifactContentInvalid(record.artifact_id);
			digest.update(chunk.subarray(0, read));
			position += read;
		}
		assertFileStable(
			record,
			opened.before,
			fileSystem.fstat(opened.file_descriptor),
		);
		assertArtifactIntegrity(
			record,
			opened.before.size,
			digest.digest("hex"),
		);
		const verifiedFd = opened.file_descriptor;
		ownedDescriptor = undefined;
		return { kind: "file", file_descriptor: verifiedFd };
	} catch (error) {
		return rethrowArtifactFileFailure(record.artifact_id, error);
	} finally {
		if (ownedDescriptor !== undefined) {
			closeArtifactFile(record.artifact_id, ownedDescriptor, fileSystem);
		}
	}
}

function readVerifiedArtifactBytes(
	tx: StorageReader,
	record: ArtifactRepresentationRow,
	fileSystem: ArtifactFileSystem,
): Uint8Array {
	assertRepresentationShape(record);
	if (record.storage_kind === "inline") {
		const bytes = readInlineArtifactBytes(tx, record.artifact_id, 0, record.size_bytes);
		assertArtifactIntegrity(record, bytes.byteLength, sha256Hex(bytes));
		return bytes;
	}
	const opened = openBoundedArtifactFile(tx, record, fileSystem);
	try {
		const bytes = new Uint8Array(record.size_bytes);
		readFileSelection(record, opened.file_descriptor, bytes, 0, fileSystem);
		assertFileStable(record, opened.before, fileSystem.fstat(opened.file_descriptor));
		assertArtifactIntegrity(record, bytes.byteLength, sha256Hex(bytes));
		return bytes;
	} catch (error) {
		rethrowArtifactFileFailure(record.artifact_id, error);
	} finally {
		closeArtifactFile(record.artifact_id, opened.file_descriptor, fileSystem);
	}
}

function validateBoundedRepresentation(
	tx: StorageReader,
	record: ArtifactRepresentationRow,
	fileSystem: ArtifactFileSystem,
): void {
	assertRepresentationShape(record);
	if (record.storage_kind === "inline") return;
	const opened = openBoundedArtifactFile(tx, record, fileSystem);
	try {
		assertFileStable(
			record,
			opened.before,
			fileSystem.fstat(opened.file_descriptor),
		);
	} catch (error) {
		rethrowArtifactFileFailure(record.artifact_id, error);
	} finally {
		closeArtifactFile(record.artifact_id, opened.file_descriptor, fileSystem);
	}
}

function assertRepresentationShape(record: ArtifactRepresentationRow): void {
	if (record.storage_kind === "inline") {
		if (
			record.has_inline_bytes !== 1 ||
			record.inline_size_bytes !== record.size_bytes ||
			record.storage_path !== null
		) {
			artifactContentInvalid(record.artifact_id);
		}
		return;
	}
	if (
		record.has_inline_bytes !== 0 ||
		record.inline_size_bytes !== null ||
		!record.storage_path
	) {
		artifactContentInvalid(record.artifact_id);
	}
}

function readInlineArtifactBytes(
	tx: StorageReader,
	artifactId: string,
	offset: number,
	length: number,
): Uint8Array {
	const row = tx.sqlite
		.prepare(
			"SELECT substr(inline_bytes, ?, ?) AS bytes FROM artifacts WHERE artifact_id=?",
		)
		.get(offset + 1, length, artifactId) as { bytes: Uint8Array | null } | undefined;
	if (!row || row.bytes === null) artifactContentInvalid(artifactId);
	return Uint8Array.from(row.bytes);
}

function artifactFilePath(tx: StorageReader, record: ArtifactRepresentationRow): string {
	const path = lookupNormalizedArtifactStoragePath(
		tx.session.project_root,
		tx.session.session_id,
		record.artifact_id,
	);
	if (!path || !record.storage_path || !isAbsolute(record.storage_path) || resolve(record.storage_path) !== path) {
		artifactFactError(
			"artifact_content_invalid",
			`Artifact ${record.artifact_id} storage coordinate is invalid.`,
		);
	}
	return path;
}

function openBoundedArtifactFile(
	tx: StorageReader,
	record: ArtifactRepresentationRow,
	fileSystem: ArtifactFileSystem,
): { file_descriptor: number; before: ReturnType<ArtifactFileSystem["fstat"]> } {
	const path = artifactFilePath(tx, record);
	let fileDescriptor: number | undefined;
	try {
		const pathStat = fileSystem.lstat(path);
		if (!pathStat.isFile() || pathStat.isSymbolicLink()) {
			artifactContentInvalid(record.artifact_id);
		}
		fileDescriptor = fileSystem.open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW,
		);
		const before = fileSystem.fstat(fileDescriptor);
		if (
			before.dev !== pathStat.dev ||
			before.ino !== pathStat.ino ||
			before.size !== record.size_bytes
		) {
			artifactContentInvalid(record.artifact_id);
		}
		const result = { file_descriptor: fileDescriptor, before };
		fileDescriptor = undefined;
		return result;
	} catch (error) {
		return rethrowArtifactFileFailure(record.artifact_id, error);
	} finally {
		if (fileDescriptor !== undefined) {
			closeArtifactFile(record.artifact_id, fileDescriptor, fileSystem);
		}
	}
}

function readFileSelection(
	record: ArtifactRepresentationRow,
	fileDescriptor: number,
	bytes: Uint8Array,
	offset: number,
	fileSystem: ArtifactFileSystem,
): void {
	let readTotal = 0;
	while (readTotal < bytes.byteLength) {
		const read = fileSystem.read(
			fileDescriptor,
			bytes,
			readTotal,
			bytes.byteLength - readTotal,
			offset + readTotal,
		);
		if (read <= 0) artifactContentInvalid(record.artifact_id);
		readTotal += read;
	}
}

function assertFileStable(
	record: ArtifactRepresentationRow,
	before: ReturnType<ArtifactFileSystem["fstat"]>,
	after: ReturnType<ArtifactFileSystem["fstat"]>,
): void {
	if (
		after.dev !== before.dev ||
		after.ino !== before.ino ||
		after.size !== before.size ||
		after.mtimeMs !== before.mtimeMs ||
		after.size !== record.size_bytes
	) {
		artifactContentInvalid(record.artifact_id);
	}
}

function closeArtifactFile(
	artifactId: string,
	fileDescriptor: number,
	fileSystem: ArtifactFileSystem,
): void {
	try {
		fileSystem.close(fileDescriptor);
	} catch {
		artifactContentInvalid(artifactId);
	}
}

function rethrowArtifactFileFailure(artifactId: string, error: unknown): never {
	if (error instanceof ArtifactFactError) throw error;
	if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
		artifactFactError("artifact_content_missing", "Published artifact content is missing.");
	return artifactContentInvalid(artifactId);
}

function assertArtifactIntegrity(
	record: ArtifactRepresentationRow,
	actualSize: number,
	actualSha256: string,
): void {
	if (actualSize !== record.size_bytes || actualSha256 !== record.sha256) {
		artifactFactError(
			"artifact_content_invalid",
			`Artifact ${record.artifact_id} failed byte-integrity verification.`,
		);
	}
}

function decodeBoundedUtf8Prefix(
	bytes: Uint8Array,
	truncatedAfter: boolean,
	artifactId: string,
): { text: string; trimmed_bytes: number } {
	for (let trimmed = 0; trimmed <= (truncatedAfter ? 3 : 0); trimmed += 1) {
		try {
			return {
				text: strictUtf8Decoder.decode(
					trimmed === 0 ? bytes : bytes.slice(0, bytes.byteLength - trimmed),
				),
				trimmed_bytes: trimmed,
			};
		} catch {
			// A bounded prefix may end inside one UTF-8 scalar; only that suffix is dropped.
		}
	}
	artifactFactError(
		"artifact_content_invalid",
		`Artifact ${artifactId} text content is not valid UTF-8.`,
	);
}

function assertArtifactRange(offset: number, maxBytes: number): void {
	if (!Number.isSafeInteger(offset) || offset < 0) {
		artifactFactError("artifact_range_invalid", "Artifact range offset is invalid.");
	}
	if (
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 0 ||
		maxBytes > ARTIFACT_CONTENT_RANGE_MAX_BYTES
	) {
		artifactFactError(
			"artifact_range_invalid",
			`Artifact range size must be between 0 and ${ARTIFACT_CONTENT_RANGE_MAX_BYTES}.`,
		);
	}
}

function isTextMime(mime: string): boolean {
	const mediaType = mime.split(";", 1)[0]?.trim().toLowerCase();
	return (
		mediaType?.startsWith("text/") === true ||
		mediaType === "application/json" ||
		mediaType?.endsWith("+json") === true
	);
}

function artifactContentInvalid(artifactId: string): never {
	return artifactFactError(
		"artifact_content_invalid",
		`Artifact ${artifactId} storage representation is invalid.`,
	);
}
