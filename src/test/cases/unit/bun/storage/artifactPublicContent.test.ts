import { join } from "node:path";
import { resolveNimblingsHome } from "../../../../../config";
import { copyFileSync, existsSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
	ARTIFACT_CONTENT_RANGE_MAX_BYTES,
	ArtifactFactError,
	type ArtifactFileSystem,
	getArtifactSync,
	getArtifactTextSync,
	nodeArtifactFileSystem,
	readArtifactMetadataSync,
	readArtifactPublicPreviewSync,
	readArtifactRangeSync,
	readPublishedArtifactDigestSync,
	readPublishedArtifactTextSync,
	verifyArtifactContentForDeliverySync,
} from "../../../../../storage";
import { ARTIFACT_FILE_THRESHOLD_BYTES } from "../../../../../storage/storagePolicy";
import {
	publishTestArtifact,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("bounded public Artifact content", () => {
	it("rejects an unregistered file coordinate without registering the workspace", async () => {
		const db = await openTempSessionDb();
		const file = publishTestArtifact(db, {
			artifact_kind: "test.lookup",
			mime: "text/plain",
			text: "file content",
			storage_preference: "file",
		});
		const emptyHome = join(resolveNimblingsHome(), "unregistered-home");
		vi.stubEnv("NIMBLINGS_HOME", emptyHome);
		try {
			expect(() => readPublishedArtifactTextSync(db, file.artifact_id)).toThrow(
				expect.objectContaining({ code: "artifact_content_invalid" }),
			);
			expect(existsSync(emptyHome)).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("reads the whole text and the digest of a published Artifact through the checked path", async () => {
		const db = await openTempSessionDb();
		const beforePublication = latestEventSeq(db);
		const inline = publishTestArtifact(db, {
			artifact_id: "artifact_checked_inline",
			artifact_kind: "test.checked.text",
			mime: "text/plain",
			text: "inline 🙂 text",
		});
		const fileText = "x".repeat(ARTIFACT_FILE_THRESHOLD_BYTES + 5);
		const file = publishTestArtifact(db, {
			artifact_id: "artifact_checked_file",
			artifact_kind: "test.checked.text",
			mime: "text/plain",
			text: fileText,
			storage_preference: "file",
		});
		const empty = publishTestArtifact(db, {
			artifact_id: "artifact_checked_empty",
			artifact_kind: "test.checked.text",
			mime: "text/plain",
			text: "",
		});
		expect(readPublishedArtifactTextSync(db, inline.artifact_id)).toBe("inline 🙂 text");
		expect(readPublishedArtifactTextSync(db, file.artifact_id)).toBe(fileText);
		// An empty Artifact is rejected by every checked read (as the delivery read already does);
		// the unchecked record read returns "".
		expect(getArtifactTextSync(db, empty.artifact_id)).toBe("");
		expect(() => verifyArtifactContentForDeliverySync(db, empty.artifact_id)).toThrow(
			expect.objectContaining({ code: "artifact_content_invalid" }),
		);
		expect(() => readPublishedArtifactTextSync(db, empty.artifact_id)).toThrow(
			expect.objectContaining({ code: "artifact_content_invalid" }),
		);
		expect(readPublishedArtifactDigestSync(db, file.artifact_id)).toMatchObject({
			artifact_id: file.artifact_id,
			mime: "text/plain",
			size_bytes: file.size_bytes,
			sha256: getArtifactSync(db, file.artifact_id)?.sha256,
		});
		// Published only after the boundary: not visible there, in either read.
		const boundary = { kind: "event_snapshot" as const, event_seq: beforePublication };
		expect(readPublishedArtifactTextSync(db, inline.artifact_id, boundary)).toBeNull();
		expect(readPublishedArtifactDigestSync(db, inline.artifact_id, boundary)).toBeNull();
		expect(readPublishedArtifactTextSync(db, "artifact_checked_missing")).toBeNull();
	});

	it("rejects a linked, corrupted or non-UTF-8 published Artifact in the checked text read", async () => {
		const db = await openTempSessionDb();
		const publishFile = (artifactId: string, bytes: Uint8Array) => {
			const artifact = publishTestArtifact(db, {
				artifact_id: artifactId,
				artifact_kind: "test.checked.text",
				mime: "text/plain",
				bytes,
				storage_preference: "file",
			});
			const storagePath = getArtifactSync(db, artifact.artifact_id)?.storage_path;
			if (!storagePath) throw new Error("expected a file-backed Artifact");
			return { artifactId: artifact.artifact_id, storagePath };
		};
		const linked = publishFile("artifact_checked_linked", new TextEncoder().encode("linked text"));
		expect(readPublishedArtifactTextSync(db, linked.artifactId)).toBe("linked text");
		copyFileSync(linked.storagePath, `${linked.storagePath}.copy`);
		rmSync(linked.storagePath);
		symlinkSync(`${linked.storagePath}.copy`, linked.storagePath);
		expect(() => readPublishedArtifactTextSync(db, linked.artifactId)).toThrow(
			expect.objectContaining({ name: ArtifactFactError.name, code: "artifact_content_invalid" }),
		);

		const corrupted = publishFile("artifact_checked_corrupted", new TextEncoder().encode("AAAA"));
		writeFileSync(corrupted.storagePath, new TextEncoder().encode("AAAB"));
		expect(() => readPublishedArtifactTextSync(db, corrupted.artifactId)).toThrow(
			expect.objectContaining({
				code: "artifact_content_invalid",
				message: `Artifact ${corrupted.artifactId} failed byte-integrity verification.`,
			}),
		);

		const binary = publishFile("artifact_checked_binary", new Uint8Array([0xff, 0xfe, 0x41]));
		expect(() => readPublishedArtifactTextSync(db, binary.artifactId)).toThrow(TypeError);
	});

	it("returns safe metadata and bounded UTF-8/UTF-16 text as written", async () => {
		const db = await openTempSessionDb();
		const secret = "ARTIFACT_TOKEN_VALUE";
		const artifact = publishTestArtifact(db, {
			artifact_id: "artifact_public_text",
			artifact_kind: "test.public.text",
			mime: "text/plain; charset=utf-8",
			text: [
				`api_token=${secret}`,
				"Authorization: Bearer PRIVATE_BEARER_VALUE",
				`workspace=${db.session.project_root}/private/source.txt`,
				"🙂".repeat(20_000),
			].join("\n"),
		});
		const metadata = readArtifactMetadataSync(db, artifact.artifact_id);
		expect(metadata).toMatchObject({
			artifact_id: artifact.artifact_id,
			artifact_kind: "test.public.text",
			mime: "text/plain; charset=utf-8",
		});
		expect(metadata).not.toHaveProperty("storage_path");
		expect(metadata).not.toHaveProperty("sha256");
		const preview = readArtifactPublicPreviewSync(db, artifact.artifact_id);
		expect(preview).toMatchObject({
			integrity: "partial",
			content: {
				kind: "text",
				omitted: false,
				truncated: true,
			},
		});
		const serialized = JSON.stringify(preview);
		// The text is shown as written; only storage internals stay out of the preview.
		expect(serialized).toContain(`api_token=${secret}`);
		expect(serialized).toContain("Authorization: Bearer PRIVATE_BEARER_VALUE");
		expect(serialized).toContain(`workspace=${db.session.project_root}/private/source.txt`);
		expect(serialized).not.toContain("storage_path");
		expect(serialized).not.toContain("sha256");
		if (preview?.content.kind !== "text") {
			throw new Error("Expected a text Artifact preview.");
		}
		expect(preview.content.text.length).toBeLessThanOrEqual(16_000);
		expect(
			new TextDecoder().decode(new TextEncoder().encode(preview.content.text)),
		).toBe(preview.content.text);
	});

	it("omits binary preview bodies while retaining a bounded range API", async () => {
		const db = await openTempSessionDb();
		const artifact = publishTestArtifact(db, {
			artifact_kind: "test.public.binary",
			mime: "application/octet-stream",
			bytes: new Uint8Array([0, 1, 2, 3, 4, 5]),
		});
		expect(readArtifactPublicPreviewSync(db, artifact.artifact_id)).toMatchObject({
			integrity: "partial",
			content: {
				kind: "omitted",
				reason: "binary_content",
				omitted: true,
				truncated: false,
			},
		});
		expect(
			readArtifactRangeSync(db, {
				artifact_id: artifact.artifact_id,
				offset: 2,
				max_bytes: 3,
			}),
		).toMatchObject({
			offset: 2,
			bytes: new Uint8Array([2, 3, 4]),
			truncated_before: true,
			truncated_after: true,
			integrity: "partial",
		});
	});

	it("reads only the selected bytes from a large file", async () => {
		const db = await openTempSessionDb();
		const bytes = new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES + 257);
		for (let index = 0; index < bytes.length; index += 1) {
			bytes[index] = index % 251;
		}
		const artifact = publishTestArtifact(db, {
			artifact_id: "artifact_public_large_file",
			artifact_kind: "test.public.large",
			mime: "application/octet-stream",
			bytes,
			storage_preference: "file",
		});
		const range = readArtifactRangeSync(db, {
			artifact_id: artifact.artifact_id,
			offset: ARTIFACT_FILE_THRESHOLD_BYTES - 3,
			max_bytes: 9,
		});
		expect(range?.bytes).toEqual(
			bytes.slice(
				ARTIFACT_FILE_THRESHOLD_BYTES - 3,
				ARTIFACT_FILE_THRESHOLD_BYTES + 6,
			),
		);
		expect(range).toMatchObject({
			truncated_before: true,
			truncated_after: true,
			integrity: "partial",
		});
	});

	it("keeps bounded reads partial while full delivery detects corruption", async () => {
		const db = await openTempSessionDb();
		const artifact = publishTestArtifact(db, {
			artifact_id: "artifact_public_integrity",
			artifact_kind: "test.public.integrity",
			mime: "application/octet-stream",
			bytes: new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES + 9).fill(65),
			storage_preference: "file",
		});
		const privateRecord = getArtifactSync(db, artifact.artifact_id);
		if (!privateRecord?.storage_path) {
			throw new Error("Expected a file-backed Artifact.");
		}
		const corrupted = new Uint8Array(privateRecord.size_bytes).fill(65);
		corrupted[corrupted.length - 1] = 66;
		writeFileSync(privateRecord.storage_path, corrupted);
		expect(
			readArtifactRangeSync(db, {
				artifact_id: artifact.artifact_id,
				max_bytes: 1,
			}),
		).toMatchObject({
			bytes: new Uint8Array([65]),
			integrity: "partial",
		});
		expect(() =>
			verifyArtifactContentForDeliverySync(db, artifact.artifact_id),
		).toThrow("byte-integrity verification");
		writeFileSync(privateRecord.storage_path, new Uint8Array(privateRecord.size_bytes).fill(65));
		const moved = `${privateRecord.storage_path}.moved`;
		renameSync(privateRecord.storage_path, moved);
		try {
			expect(() =>
				readArtifactRangeSync(db, {
					artifact_id: artifact.artifact_id,
					max_bytes: 1,
				}),
			).toThrow();
		} finally {
			renameSync(moved, privateRecord.storage_path);
		}
	});

	it.each([
		ARTIFACT_FILE_THRESHOLD_BYTES + 17,
		ARTIFACT_FILE_THRESHOLD_BYTES * 4 + 17,
	])(
		"bounds production file reads independently of total size %i",
		async (sizeBytes) => {
			const db = await openTempSessionDb();
			const artifact = publishTestArtifact(db, {
				artifact_id: `artifact_counted_${sizeBytes}`,
				artifact_kind: "test.public.counted",
				mime: "application/octet-stream",
				bytes: new Uint8Array(sizeBytes).fill(77),
				storage_preference: "file",
			});
			const counted = countingArtifactFileSystem();
			expect(
				readArtifactPublicPreviewSync(
					db,
					artifact.artifact_id,
					{ kind: "current_latest" },
					counted.fileSystem,
				),
			).toMatchObject({
				integrity: "partial",
				content: { kind: "omitted", reason: "binary_content" },
			});
			expect(counted.bodyBytesRead).toBe(0);
			expect(counted.openCount).toBe(1);
			expect(counted.closeCount).toBe(1);

			const selected = readArtifactRangeSync(db, {
				artifact_id: artifact.artifact_id,
				offset: sizeBytes - 9,
				max_bytes: 7,
				file_system: counted.fileSystem,
			});
			expect(selected).toMatchObject({
				bytes: new Uint8Array(7).fill(77),
				integrity: "partial",
			});
			expect(counted.bodyBytesRead).toBe(7);
			expect(counted.openCount).toBe(2);
			expect(counted.closeCount).toBe(2);
		},
	);

	it("closes a production descriptor when a bounded body read fails", async () => {
		const db = await openTempSessionDb();
		const artifact = publishTestArtifact(db, {
			artifact_kind: "test.public.read-failure",
			mime: "application/octet-stream",
			bytes: new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES + 1).fill(65),
			storage_preference: "file",
		});
		const counted = countingArtifactFileSystem({ throwOnRead: true });
		expect(() =>
			readArtifactRangeSync(db, {
				artifact_id: artifact.artifact_id,
				max_bytes: 1,
				file_system: counted.fileSystem,
			}),
		).toThrow("storage representation is invalid");
		expect(counted.openCount).toBe(1);
		expect(counted.closeCount).toBe(1);
	});

	it("rejects unbounded or invalid ranges before body hydration", async () => {
		const db = await openTempSessionDb();
		const artifact = publishTestArtifact(db, {
			artifact_kind: "test.public.bounds",
			mime: "text/plain",
			text: "bounded",
		});
		expect(() =>
			readArtifactRangeSync(db, {
				artifact_id: artifact.artifact_id,
				max_bytes: ARTIFACT_CONTENT_RANGE_MAX_BYTES + 1,
			}),
		).toThrow("Artifact range size must be between");
		expect(() =>
			readArtifactRangeSync(db, {
				artifact_id: artifact.artifact_id,
				offset: -1,
				max_bytes: 1,
			}),
		).toThrow("Artifact range offset is invalid");
	});
});

function countingArtifactFileSystem(
	input: { throwOnRead?: boolean } = {},
): {
	fileSystem: ArtifactFileSystem;
	readonly bodyBytesRead: number;
	readonly openCount: number;
	readonly closeCount: number;
} {
	let bodyBytesRead = 0;
	let openCount = 0;
	let closeCount = 0;
	return {
		fileSystem: {
			...nodeArtifactFileSystem,
			open(path, flags) {
				openCount += 1;
				return nodeArtifactFileSystem.open(path, flags);
			},
			read(fileDescriptor, buffer, offset, length, position) {
				if (input.throwOnRead) throw Object.assign(new Error("private path"), { code: "EIO" });
				const count = nodeArtifactFileSystem.read(
					fileDescriptor,
					buffer,
					offset,
					length,
					position,
				);
				bodyBytesRead += count;
				return count;
			},
			close(fileDescriptor) {
				closeCount += 1;
				nodeArtifactFileSystem.close(fileDescriptor);
			},
		},
		get bodyBytesRead() {
			return bodyBytesRead;
		},
		get openCount() {
			return openCount;
		},
		get closeCount() {
			return closeCount;
		},
	};
}

function latestEventSeq(db: Awaited<ReturnType<typeof openTempSessionDb>>): number {
	return (
		db.sqlite.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events").get() as {
			event_seq: number;
		}
	).event_seq;
}
