import { readSync, closeSync, fstatSync, renameSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	getArtifactDetailRoute,
	readOperationDetail,
} from "../../../../../server";
import { prepareArtifactContentResponse, prepareArtifactContentResponseAsync } from "../../../../../server/http/artifactContentResponse";
import {
	ARTIFACT_CONTENT_RANGE_MAX_BYTES,
	createStorageToolInvocationPersistence,
	getArtifactSync,
} from "../../../../../storage";
import { ARTIFACT_FILE_THRESHOLD_BYTES } from "../../../../../storage/storagePolicy";
import {
	createRunningTestTurnOwner,
	publishTestArtifact,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createArtifactFactsFixture } from "../../../../support/fixtures/storage/artifactFactsFixture.support";
import {
	IMAGE_GENERATION_TOOL_ID,
	createImageGenerationToolHandler,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";

describe("Artifact AppServer detail and content preparation", () => {
	it("projects a generated image through its normalized Operation link", async () => {
		const db = await openTempSessionDb();
		const provenance = createRunningTestTurnOwner(db, "artifact_page_image");
		const service = createToolInvocationService({
			registry: createToolRegistry([
				createImageGenerationToolHandler({
					workspaceRoot: db.session.project_root,
					backend: {
						async render() {
							return {
								mime: "image/png",
								bytes: Uint8Array.from([137, 80, 78, 71]),
							};
						},
					},
				}),
			]),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: { prompt: "A bounded Artifact" },
			surface: "test",
			tool_invocation_id: "operation_artifact_page_image",
			operation_id: "operation_artifact_page_image",
			provenance,
		});
		const detail = await readOperationDetail(
			context(db),
			"operation_artifact_page_image",
		);
		expect(detail).toMatchObject({
			status: "ok",
			view: {
				kind: "tool",
				image: {
					image_detail_kind: "generation",
					artifact_id: expect.any(String),
					content_url: expect.stringMatching(
						/^\/sessions\/session_[^/]+\/artifacts\/artifact_[^/]+\/content$/u,
					),
				},
			},
		});
		expect(JSON.stringify(detail)).not.toContain(db.session.project_root);
	});

	it("materializes current/fixed-S/reopen detail without private metadata", async () => {
		let db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);
		const current = getArtifactDetailRoute(context(db), {
			sessionId: db.session.session_id,
			artifactId: fixture.artifact_a_id,
		});
		expect(current).toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				artifact_id: fixture.artifact_a_id,
				integrity: "verified",
				preview: { kind: "text", text: "artifact A" },
				links: [
					{ owner: { kind: "operation" } },
					{ owner: { kind: "conversation_item" } },
					{ owner: { kind: "node_result" } },
				],
			},
		});
		const beforePublication = getArtifactDetailRoute(context(db), {
			sessionId: db.session.session_id,
			artifactId: fixture.artifact_a_id,
			snapshotEventSeq: fixture.publication_a_event_seq - 1,
		});
		expect(beforePublication).toMatchObject({
			http_status: 404,
			body: { status: "not_found" },
		});
		const atPublication = getArtifactDetailRoute(context(db), {
			sessionId: db.session.session_id,
			artifactId: fixture.artifact_a_id,
			snapshotEventSeq: fixture.publication_a_event_seq,
		});
		expect(atPublication).toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				view_boundary: {
					kind: "event_snapshot",
					event_seq: fixture.publication_a_event_seq,
				},
				links: [],
				content_url: expect.stringContaining(
					`snapshot_event_seq=${fixture.publication_a_event_seq}`,
				),
				target_ref: {
					kind: "artifact",
					snapshot_event_seq: fixture.publication_a_event_seq,
				},
			},
		});
		const fixedContent = prepareArtifactContentResponse(
			context(db),
			fixture.artifact_a_id,
			undefined,
			fixture.publication_a_event_seq,
		);
		expect(fixedContent.kind).toBe("inline");
		const linkedSnapshot = getArtifactDetailRoute(context(db), {
			sessionId: db.session.session_id,
			artifactId: fixture.artifact_a_id,
			snapshotEventSeq: fixture.node_result_publication_event_seq,
		});
		expect(linkedSnapshot.http_status).toBe(200);
		if (linkedSnapshot.body.status !== "ok") {
			throw new Error("Expected fixed linked Artifact detail.");
		}
		expect(linkedSnapshot.body.related_refs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "operation",
					snapshot_event_seq: fixture.node_result_publication_event_seq,
				}),
			]),
		);
		expect(
			jsonBody(
				prepareArtifactContentResponse(
					context(db),
					fixture.artifact_a_id,
					undefined,
					fixture.publication_a_event_seq - 1,
				),
			),
		).toMatchObject({ statusCode: 404, body: { status: "not_found" } });
		const serialized = JSON.stringify(current);
		expect(serialized).not.toContain("storage_path");
		expect(serialized).not.toContain("sha256");
		db = await reopenTempSessionDb(db);
		expect(
			getArtifactDetailRoute(context(db), {
				sessionId: db.session.session_id,
				artifactId: fixture.artifact_a_id,
			}),
		).toEqual(current);
	});

	it("distinguishes wrong Session, malformed identity, absence, and corrupt facts", async () => {
		const db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);
		expect(
			getArtifactDetailRoute(context(db), {
				sessionId: "session_wrong",
				artifactId: fixture.artifact_a_id,
			}),
		).toMatchObject({ http_status: 404, body: { status: "not_found" } });
		expect(
			getArtifactDetailRoute(context(db), {
				sessionId: db.session.session_id,
				artifactId: 'artifact_bad"\r\nInjected: yes',
			}),
		).toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				error: { code: "artifact_identity_invalid" },
			},
		});
		expect(
			getArtifactDetailRoute(context(db), {
				sessionId: db.session.session_id,
				artifactId: "artifact_missing",
			}),
		).toMatchObject({ http_status: 404, body: { status: "not_found" } });
		for (const snapshotEventSeq of [-1, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			expect(
				getArtifactDetailRoute(context(db), {
					sessionId: db.session.session_id,
					artifactId: fixture.artifact_a_id,
					snapshotEventSeq,
				}),
			).toMatchObject({
				http_status: 400,
				body: {
					status: "invalid_request",
					error: { code: "artifact_snapshot_invalid" },
				},
			});
			expect(
				jsonBody(
					prepareArtifactContentResponse(
						context(db),
						fixture.artifact_a_id,
						undefined,
						snapshotEventSeq,
					),
				),
			).toMatchObject({
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "artifact_snapshot_invalid",
				},
			});
		}
		db.sqlite.exec("DROP TRIGGER artifacts_no_update");
		db.sqlite
			.prepare("UPDATE artifacts SET inline_bytes=? WHERE artifact_id=?")
			.run(new Uint8Array(10).fill(0), fixture.artifact_a_id);
		const corrupt = getArtifactDetailRoute(context(db), {
			sessionId: db.session.session_id,
			artifactId: fixture.artifact_a_id,
		});
		expect(corrupt).toEqual({
			http_status: 500,
			body: {
				status: "stored_fact_error",
				session_id: db.session.session_id,
				artifact_id: fixture.artifact_a_id,
				error: {
					code: "artifact_stored_fact_invalid",
					message: "Stored Artifact facts could not be materialized.",
				},
			},
		});
		expect(JSON.stringify(corrupt)).not.toContain(db.session.project_root);
	});

	it("prepares a complete verified file stream when Range is absent", async () => {
		const db = await openTempSessionDb();
		const bytes = new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES + 257).fill(71);
		const artifact = publishTestArtifact(db, {
			artifact_id: "artifact_large_image",
			artifact_kind: "test.image",
			mime: "image/png",
			bytes,
			storage_preference: "file",
		});
		const prepared = prepareArtifactContentResponse(
			context(db),
			artifact.artifact_id,
			undefined,
		);
		if (prepared.kind !== "file") throw new Error("Expected a file stream.");
		try {
			expect(prepared.status_code).toBe(200);
			expect(fstatSync(prepared.file_descriptor).size).toBe(bytes.byteLength);
			expect(prepared.headers).toMatchObject({
				"content-length": String(bytes.byteLength),
				"content-type": "application/octet-stream",
				"content-disposition": 'attachment; filename="artifact.bin"',
			});
			expect(prepared.headers).not.toHaveProperty("content-range");
		} finally {
			closeSync(prepared.file_descriptor);
		}
	});

	it("caps only explicit ranges and returns exact 206 evidence", async () => {
		const db = await openTempSessionDb();
		const bytes = new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES + 257);
		for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
		const artifact = publishTestArtifact(db, {
			artifact_kind: "test.range",
			mime: "application/octet-stream",
			bytes,
			storage_preference: "file",
		});
		const prepared = prepareArtifactContentResponse(
			context(db),
			artifact.artifact_id,
			"bytes=7-99999999",
		);
		if (prepared.kind !== "inline") throw new Error("Expected bounded bytes.");
		expect(prepared.status_code).toBe(206);
		expect(prepared.bytes.byteLength).toBe(ARTIFACT_CONTENT_RANGE_MAX_BYTES);
		expect(prepared.bytes).toEqual(
			bytes.slice(7, 7 + ARTIFACT_CONTENT_RANGE_MAX_BYTES),
		);
		expect(prepared.headers).toMatchObject({
			"content-length": String(ARTIFACT_CONTENT_RANGE_MAX_BYTES),
			"content-range": `bytes 7-${7 + ARTIFACT_CONTENT_RANGE_MAX_BYTES - 1}/${bytes.byteLength}`,
			"content-disposition": 'attachment; filename="artifact.bin"',
		});
	});

	it("returns fixed public errors for malformed ranges and corrupt content", async () => {
		const db = await openTempSessionDb();
		const malformed = prepareArtifactContentResponse(
			context(db),
			'artifact_bad"\r\nX-Evil: yes',
			undefined,
		);
		expect(jsonBody(malformed)).toMatchObject({
			statusCode: 400,
			body: { status: "invalid_request", code: "artifact_identity_invalid" },
		});
		const artifact = publishTestArtifact(db, {
			artifact_id: "artifact_corrupt_delivery",
			artifact_kind: "test.corrupt",
			mime: "application/octet-stream",
			bytes: new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES + 1).fill(65),
			storage_preference: "file",
		});
		const record = getArtifactSync(db, artifact.artifact_id);
		if (!record?.storage_path) throw new Error("Expected file Artifact.");
		writeFileSync(record.storage_path, new Uint8Array(record.size_bytes).fill(66));
		const corrupt = prepareArtifactContentResponse(
			context(db),
			artifact.artifact_id,
			undefined,
		);
		expect(jsonBody(corrupt)).toMatchObject({
			statusCode: 500,
			body: {
				status: "stored_fact_error",
				code: "artifact_stored_fact_invalid",
				message: "Stored Artifact facts could not be materialized.",
			},
		});
		expect(JSON.stringify(jsonBody(corrupt))).not.toContain(record.storage_path);
		const invalidRange = prepareArtifactContentResponse(
			context(db),
			artifact.artifact_id,
			"bytes=99-2",
		);
		expect(jsonBody(invalidRange)).toMatchObject({
			statusCode: 416,
			body: { code: "artifact_range_invalid" },
		});
	});

	it("normalizes raw filesystem failures without leaking paths", async () => {
		const db = await openTempSessionDb();
		const artifact = publishTestArtifact(db, {
			artifact_id: "artifact_missing_public_file",
			artifact_kind: "test.missing.public",
			mime: "application/octet-stream",
			bytes: new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES + 1).fill(65),
			storage_preference: "file",
		});
		const record = getArtifactSync(db, artifact.artifact_id);
		if (!record?.storage_path) throw new Error("Expected file Artifact.");
		const moved = `${record.storage_path}.moved`;
		renameSync(record.storage_path, moved);
		try {
			const detail = getArtifactDetailRoute(context(db), {
				sessionId: db.session.session_id,
				artifactId: artifact.artifact_id,
			});
			expect(detail).toEqual({
				http_status: 500,
				body: {
					status: "stored_fact_error",
					session_id: db.session.session_id,
					artifact_id: artifact.artifact_id,
					error: {
						code: "artifact_stored_fact_invalid",
						message: "Stored Artifact facts could not be materialized.",
					},
				},
			});
			const content = jsonBody(
				prepareArtifactContentResponse(
					context(db),
					artifact.artifact_id,
					undefined,
				),
			);
			expect(content).toMatchObject({
				statusCode: 410,
				body: {
					status: "gone",
					code: "attachment_content_missing",
				},
			});
			expect(JSON.stringify({ detail, content })).not.toContain(record.storage_path);
			expect(JSON.stringify({ detail, content })).not.toContain("ENOENT");
		} finally {
			renameSync(moved, record.storage_path);
		}
	});
});

function context(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): AppServerContext {
	return {
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
	} as AppServerContext;
}

function jsonBody(
	response: ReturnType<typeof prepareArtifactContentResponse>,
): { statusCode: number; body: Record<string, unknown> } {
	if (response.kind !== "json") throw new Error("Expected JSON response.");
	return {
		statusCode: response.response.statusCode,
		body: JSON.parse(response.response.body) as Record<string, unknown>,
	};
}

it("verifies full downloads after the transaction and hands off the same descriptor", async () => {
	const db = await openTempSessionDb();
	const bytes = Buffer.alloc(2*1024*1024,65);
	const {artifact_id:id} = publishTestArtifact(db,{artifact_kind:"user_input_file", mime:"application/octet-stream",bytes,storage_preference:"file"});
	const path = getArtifactSync(db,id)!.storage_path!;
	const get = (signal?:AbortSignal) => prepareArtifactContentResponseAsync(context(db),id,undefined,undefined,false,signal);
	const pending = get();
	expect(Reflect.get(db.sqlite,"inTransaction")).toBe(false);
	const valid = await pending;
	if (valid.kind !== "file") throw new Error(JSON.stringify(valid));
	try {
		renameSync(path,path+".old");
		writeFileSync(path,Buffer.alloc(bytes.length));
		expect(fstatSync(valid.file_descriptor).size).toBe(bytes.length);
		const first = Buffer.alloc(1);
		readSync(valid.file_descriptor,first,0,1,0);
		expect(first[0]).toBe(65);
		expect(await get()).toMatchObject({response:{statusCode:500}});
		renameSync(path,path+".bad");
		expect(await get()).toMatchObject({response:{statusCode:410}});
		renameSync(path+".old",path);
		const controller = new AbortController();
		const abort = get(controller.signal);
		controller.abort();
		await expect(abort).rejects.toMatchObject({name:"AbortError"});
	} finally { closeSync(valid.file_descriptor); }
});

it("streams file-backed passive media artifacts with ?inline=1 outside the SQLite transaction and enforces strict MIME/magic checks", async () => {
	const db = await openTempSessionDb();
	const webmBytes = Buffer.concat([
		Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
		Buffer.from("webm"),
		Buffer.alloc(1_500_000, 0x37),
	]);
	const { artifact_id: videoId } = publishTestArtifact(db, {
		artifact_kind: "user_input_file",
		mime: "video/webm",
		bytes: webmBytes,
		storage_preference: "file",
	});
	const pending = prepareArtifactContentResponseAsync(
		context(db),
		videoId,
		"bytes=1000-2000",
		undefined,
		false,
		undefined,
		true,
	);
	expect(Reflect.get(db.sqlite, "inTransaction")).toBe(false);
	const rangeResult = await pending;
	if (rangeResult.kind !== "file") throw new Error(JSON.stringify(rangeResult));
	try {
		expect(rangeResult.status_code).toBe(206);
		expect(rangeResult.start).toBe(1000);
		expect(rangeResult.end).toBe(2000);
		expect(rangeResult.headers["content-type"]).toBe("video/webm");
		expect(rangeResult.headers["content-disposition"]).toContain("inline;");
		expect(rangeResult.headers["content-range"]).toBe(`bytes 1000-2000/${webmBytes.length}`);
		expect(rangeResult.headers["content-security-policy"]).toContain("sandbox");
	} finally {
		closeSync(rangeResult.file_descriptor);
	}

	// HEAD with Range ignores Range per RFC 9110 and returns 200 without leaking an open fd
	const headRes = await prepareArtifactContentResponseAsync(
		context(db),
		videoId,
		"bytes=1000-2000",
		undefined,
		true,
		undefined,
		true,
	);
	expect(headRes.kind).toBe("inline");
	if (headRes.kind === "inline") {
		expect(headRes.status_code).toBe(200);
		expect(headRes.headers["content-type"]).toBe("video/webm");
		expect(headRes.headers["content-length"]).toBe(String(webmBytes.length));
		expect(headRes.bytes.byteLength).toBe(0);
	}

	// Unknown range unit is ignored per RFC 9110 and serves full 200 with SHA-256 verification
	const unknownUnitRes = await prepareArtifactContentResponseAsync(
		context(db),
		videoId,
		"items=0-10",
		undefined,
		false,
		undefined,
		true,
	);
	if (unknownUnitRes.kind !== "file") throw new Error(JSON.stringify(unknownUnitRes));
	try {
		expect(unknownUnitRes.status_code).toBe(200);
		expect(unknownUnitRes.start).toBe(0);
		expect(unknownUnitRes.end).toBe(webmBytes.length - 1);
	} finally {
		closeSync(unknownUnitRes.file_descriptor);
	}

	// Corrupting a published file-backed Artifact (same size, still valid WebM header) must fail
	// SHA-256 integrity on BOTH ordinary full GET and ?inline=1 full GET!
	const stored = db.sqlite.prepare("SELECT storage_path FROM artifacts WHERE artifact_id = ?").get(videoId) as { storage_path: string };
	const tampered = Buffer.from(webmBytes);
	tampered[tampered.length - 1] ^= 0xff;
	writeFileSync(stored.storage_path, tampered);
	const tamperedOrdinary = await prepareArtifactContentResponseAsync(context(db), videoId, undefined, undefined, false, undefined, false);
	expect(tamperedOrdinary).toMatchObject({ kind: "json", response: { statusCode: 500 } });
	const tamperedInline = await prepareArtifactContentResponseAsync(context(db), videoId, undefined, undefined, false, undefined, true);
	expect(tamperedInline).toMatchObject({ kind: "json", response: { statusCode: 500 } });

	// PDF inline uses non-sandbox CSP
	const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
	const { artifact_id: pdfId } = publishTestArtifact(db, {
		artifact_kind: "user_input_file",
		mime: "application/pdf",
		bytes: pdfBytes,
		storage_preference: "inline",
	});
	const pdfRes = await prepareArtifactContentResponseAsync(
		context(db),
		pdfId,
		undefined,
		undefined,
		false,
		undefined,
		true,
	);
	expect(pdfRes.kind).toBe("inline");
	if (pdfRes.kind === "inline") {
		expect(pdfRes.status_code).toBe(200);
		expect(pdfRes.headers["content-type"]).toBe("application/pdf");
		expect(pdfRes.headers["content-security-policy"]).toBe("frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
	}

	// Spoofed PDF bytes and HTML are rejected with 415
	const { artifact_id: spoofId } = publishTestArtifact(db, {
		artifact_kind: "user_input_file",
		mime: "application/pdf",
		bytes: Buffer.from("<html><script>alert(1)</script></html>"),
		storage_preference: "inline",
	});
	const spoofRes = await prepareArtifactContentResponseAsync(context(db), spoofId, undefined, undefined, false, undefined, true);
	expect(spoofRes).toMatchObject({ kind: "json", response: { statusCode: 415 } });

	const { artifact_id: htmlId } = publishTestArtifact(db, {
		artifact_kind: "user_input_file",
		mime: "text/html",
		bytes: Buffer.from("<!doctype html><h1>hi</h1>"),
		storage_preference: "inline",
	});
	const htmlRes = await prepareArtifactContentResponseAsync(context(db), htmlId, undefined, undefined, false, undefined, true);
	expect(htmlRes).toMatchObject({ kind: "json", response: { statusCode: 415 } });
});
