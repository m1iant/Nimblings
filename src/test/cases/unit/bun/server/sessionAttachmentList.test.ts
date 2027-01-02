import { unlinkSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	createInputFileUploadManager,
	ensureTeammateConversation,
	getArtifactSync,
	submitConversationInputCommand,
} from "../../../../../storage";
import { publishTestArtifact } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("GET /sessions/:sessionId/attachments", () => {
	it("lists only accepted user chat attachments newest-first, paginates cleanly, resolves target attachment_id, and hides internal paths", async () => {
		const db = await openTempSessionDb();
		const manager = createInputFileUploadManager(db);
		const listener = await listenAppServerNodeHttpServer(
			{
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				db,
				flowRunService: {
					async startGraphVersionRun() {
						throw new Error("unused");
					},
				},
			} as AppServerContext,
			{ host: "127.0.0.1", port: 0 },
		);

		try {
			const stageFile = async (filename: string, mime: string, content: Uint8Array, id: string) => {
				const init = manager.init({
					filename,
					size_bytes: content.byteLength,
					mime,
					client_upload_id: id,
				});
				await manager.patch(init.upload_id, 0, content);
				return manager.complete(init.upload_id);
			};

			const { conversation_id } = ensureTeammateConversation(db, { teammate_id: "helper" });

			// 1. Staged-only artifact (not yet accepted in any conversation message) must NOT appear.
			const stagedOnly = await stageFile("unsubmitted.txt", "text/plain", new TextEncoder().encode("draft"), "u0");

			// 2. Non-user artifact (e.g. tool output) must NOT appear.
			publishTestArtifact(db, {
				artifact_id: "artifact_shell_1",
				artifact_kind: "shell_output",
				mime: "text/plain",
				text: "stdout",
			});

			// 3. Submit 3 accepted chat attachments across messages (even while queued/unprocessed).
			const submitAttachment = (
				artifact: { artifact_id: string; upload_token: string },
				clientCommandId: string,
			) => {
				const result = submitConversationInputCommand(
					db,
					{
						conversation_id,
						command_type: "ainode.send_message",
						client_command_id: clientCommandId,
						input: {},
					},
					{ parts: [{ type: "file", artifact_id: artifact.artifact_id, upload_token: artifact.upload_token }] },
				);
				expect(result).toMatchObject({ kind: "accepted" });
			};

			const a1 = await stageFile("first.pdf", "application/pdf", new TextEncoder().encode("%PDF-1.4\n1"), "u1");
			submitAttachment(a1, "cmd_1");

			const a2 = await stageFile("second.html", "text/html", new TextEncoder().encode("<h1>hi</h1>"), "u2");
			submitAttachment(a2, "cmd_2");

			const a3 = await stageFile("third.wav", "audio/wav", new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0]), "u3");
			submitAttachment(a3, "cmd_3");

			const base = `http://127.0.0.1:${listener.port}`;
			const sessionId = encodeURIComponent(db.session.session_id);

			// Page 1 with limit=2 and attachment_id pointing to oldest item (a1, not on page 1)
			const page1Res = await fetch(`${base}/sessions/${sessionId}/attachments?limit=2&attachment_id=${encodeURIComponent(a1.artifact_id)}`);
			expect(page1Res.status).toBe(200);
			const page1 = (await page1Res.json()) as {
				status: string;
				items: Array<Record<string, unknown>>;
				next_cursor?: string;
				selected?: Record<string, unknown>;
			};
			expect(page1.status).toBe("ok");
			expect(page1.items).toHaveLength(2);
			expect(page1.items.map((item) => item.artifact_id)).not.toContain(stagedOnly.artifact_id);
			expect(page1.items.map((item) => item.artifact_id)).not.toContain("artifact_shell_1");
			expect(page1.next_cursor).toBeTruthy();
			expect(page1.selected).toMatchObject({
				artifact_id: a1.artifact_id,
				filename: "first.pdf",
				mime: "application/pdf",
				available: true,
				content_url: `/sessions/${sessionId}/artifacts/${encodeURIComponent(a1.artifact_id)}/content`,
			});
			// Verify minimal DTO (no internal storage paths or sha256 leaked)
			for (const record of [...page1.items, page1.selected!]) {
				expect(record).not.toHaveProperty("storage_path");
				expect(record).not.toHaveProperty("storage_root");
				expect(record).not.toHaveProperty("sha256");
				expect(record).not.toHaveProperty("upload_token");
			}

			// Page 2 using next_cursor
			const page2Res = await fetch(`${base}/sessions/${sessionId}/attachments?limit=2&cursor=${encodeURIComponent(page1.next_cursor!)}`);
			expect(page2Res.status).toBe(200);
			const page2 = (await page2Res.json()) as {
				status: string;
				items: Array<Record<string, unknown>>;
				next_cursor?: string;
			};
			expect(page2.items).toHaveLength(1);
			expect(page2.next_cursor).toBeUndefined();

			// All 3 accepted attachments covered with zero duplicates
			const allIds = [...page1.items, ...page2.items].map((item) => String(item.artifact_id));
			expect(new Set(allIds)).toEqual(new Set([a1.artifact_id, a2.artifact_id, a3.artifact_id]));

			// Missing on-disk file reports available: false without crashing
			const a1Row = getArtifactSync(db, a1.artifact_id);
			expect(a1Row?.storage_path).toBeTruthy();
			unlinkSync(a1Row!.storage_path!);
			const afterUnlink = (await (
				await fetch(`${base}/sessions/${sessionId}/attachments?attachment_id=${encodeURIComponent(a1.artifact_id)}`)
			).json()) as { selected?: { available: boolean } };
			expect(afterUnlink.selected?.available).toBe(false);

			// Unknown attachment_id returns selected: undefined (does not error or leak)
			const unknownTarget = (await (
				await fetch(`${base}/sessions/${sessionId}/attachments?attachment_id=artifact_does_not_exist`)
			).json()) as { selected?: unknown };
			expect(unknownTarget.selected).toBeUndefined();

			// Validation & error boundaries
			expect((await fetch(`${base}/sessions/${sessionId}/attachments?limit=0`)).status).toBe(400);
			expect((await fetch(`${base}/sessions/${sessionId}/attachments?cursor=not-valid-base64`)).status).toBe(400);
			expect((await fetch(`${base}/sessions/session_missing/attachments`)).status).toBe(404);
		} finally {
			manager.close();
			await listener.close();
		}
	});
});
