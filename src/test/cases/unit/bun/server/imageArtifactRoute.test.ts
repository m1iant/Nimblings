import { writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	createStorageToolInvocationPersistence,
	getArtifactSync,
	readArtifactBytesSync,
	readToolInvocationSync,
} from "../../../../../storage";
import {
	IMAGE_GENERATION_TOOL_ID,
	createImageGenerationToolHandler,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";

const PNG_BYTES = new Uint8Array(1024 * 1024 + 257);
PNG_BYTES.set([137, 80, 78, 71, 13, 10, 26, 10]);

describe("generated image Artifact HTTP boundary", () => {
	it("persists one binary Artifact, links it to ToolInvocation, and serves only its Session-scoped PNG", async () => {
		const db = await openTempSessionDb();
		const provenance = createRunningTestTurnOwner(db, "image_route");
		const service = createToolInvocationService({
			registry: createToolRegistry([
				createImageGenerationToolHandler({
					workspaceRoot: db.session.project_root,
					backend: {
						async render() {
							return { mime: "image/png", bytes: PNG_BYTES };
						},
					},
				}),
			]),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const execution = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: { prompt: "A durable image" },
			surface: "test",
			tool_invocation_id: "operation_image_route",
			operation_id: "operation_image_route",
			provenance,
		});
		const artifactId = (
			execution.result.structured as Record<string, string>
		).artifact_id;
		const storedArtifact = getArtifactSync(db, artifactId);

		expect(execution.result.ok).toBe(true);
		expect(storedArtifact).toMatchObject({
			artifact_kind: "tool.image.generated",
			mime: "image/png",
			storage_kind: "file",
			size_bytes: PNG_BYTES.byteLength,
		});
		expect(Array.from(readArtifactBytesSync(db, artifactId) ?? [])).toEqual(
			Array.from(PNG_BYTES),
		);
		expect(
			readToolInvocationSync(db, "operation_image_route"),
		).toMatchObject({ artifact_ids: [artifactId] });

		const context: AppServerContext = {
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		const listener = await listenAppServerNodeHttpServer(context, {
			host: "127.0.0.1",
			port: 0,
		});
		const recordedListener = {
			pid: process.pid,
			port: listener.port,
		};
		console.info(
			`[image-artifact-route] pid=${recordedListener.pid} port=${recordedListener.port}`,
		);
		try {
			const operationResponse = await fetch(
				`${listener.url}/sessions/${db.session.session_id}/operations/operation_image_route`,
			);
			expect(operationResponse.status).toBe(200);
			expect(await operationResponse.json()).toMatchObject({
				status: "ok",
				view: {
					kind: "tool",
					tool_id: "tool:image.generate",
					image: {
						image_detail_kind: "generation",
						mode: "generate",
						prompt_preview: {
							text: "A durable image",
							truncated: false,
							omitted_chars: 0,
							max_chars: 400,
						},
						model: "gpt-image-2",
						artifact_id: artifactId,
						content_url: `/sessions/${db.session.session_id}/artifacts/${artifactId}/content`,
						mime: "image/png",
						size_bytes: PNG_BYTES.byteLength,
						reference_count: 0,
					},
				},
			});
			const response = await fetch(
				`${listener.url}/sessions/${db.session.session_id}/artifacts/${artifactId}/content`,
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("image/png");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			expect(response.headers.get("content-disposition")).toBe(
				'inline; filename="artifact.png"',
			);
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
			const rangeResponse = await fetch(
				`${listener.url}/sessions/${db.session.session_id}/artifacts/${artifactId}/content`,
				{ headers: { Range: "bytes=2-5" } },
			);
			expect(rangeResponse.status).toBe(206);
			expect(rangeResponse.headers.get("content-range")).toBe(
				`bytes 2-5/${PNG_BYTES.byteLength}`,
			);
			expect(new Uint8Array(await rangeResponse.arrayBuffer())).toEqual(
				PNG_BYTES.slice(2, 6),
			);

			const malformedIdentity = await fetch(
				`${listener.url}/sessions/${db.session.session_id}/artifacts/${encodeURIComponent('artifact_bad"\r\nInjected: yes')}/content`,
			);
			expect(malformedIdentity.status).toBe(400);
			expect(await malformedIdentity.json()).toMatchObject({
				status: "invalid_request",
				code: "artifact_identity_invalid",
			});

			const wrongSession = await fetch(
				`${listener.url}/sessions/another_session/artifacts/${artifactId}/content`,
			);
			expect(wrongSession.status).toBe(404);
			const wrongMethod = await fetch(
				`${listener.url}/sessions/${db.session.session_id}/artifacts/${artifactId}/content`,
				{ method: "PUT", body: "not-read" },
			);
			expect(wrongMethod.status).toBe(405);
			if (!storedArtifact?.storage_path) {
				throw new Error("Expected a file-backed generated image Artifact.");
			}
			writeFileSync(
				storedArtifact.storage_path,
				new Uint8Array(storedArtifact.size_bytes).fill(1),
			);
			const corrupt = await fetch(
				`${listener.url}/sessions/${db.session.session_id}/artifacts/${artifactId}/content`,
			);
			expect(corrupt.status).toBe(500);
			const corruptBody = await corrupt.text();
			expect(corruptBody).toContain("Stored Artifact facts could not be materialized.");
			expect(corruptBody).not.toContain(storedArtifact.storage_path);
		} finally {
			await listener.close();
		}
		expect(listener.server.listening).toBe(false);
		expect(recordedListener).toEqual({
			pid: process.pid,
			port: expect.any(Number),
		});
	});
});
