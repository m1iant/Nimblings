import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { planStoreZip, streamStoreZip } from "../../../../../core/archive/storeZip";
import { createWorkspaceUploadManager } from "../../../../../server/http/workspaceUploadManager";
import { createWorkspacePathPolicy } from "../../../../../server/http/workspacePathPolicy";
import { workspaceEntries } from "../../../../../server/http/workspaceArchiveDownload";
import {
	createInputFileUploadManager,
	ensureTeammateConversation,
	INPUT_UPLOAD_LIMITS,
	readAcceptedInputContentSync,
	submitConversationInputCommand,
} from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { storeZipContents } from "../../../../support/common/storeZipContents";

it("publishes two competing trees while streaming a download, staging chat and serving regular reads", async () => {
	const root = await mkdtemp(join(tmpdir(), "parallel-transfer-"));
	const policy = createWorkspacePathPolicy({ projectRoot: root });
	const manager = createWorkspaceUploadManager({ projectRoot: root });
	const chat = createInputFileUploadManager(await openTempSessionDb());
	try {
		await mkdir(join(root, "data"));
		for (let i = 0; i < 1000; i++) await writeFile(join(root, "data", String(i)), String(i));
		const download = async () => {
			const entries = await workspaceEntries(policy, ["data"], new AbortController().signal);
			return Buffer.concat(await Array.fromAsync(streamStoreZip(planStoreZip(entries))));
		};
		const zip = await download();
		async function upload() {
			const { upload_id: id } = await manager.init({
				parent: "incoming",
				name: "data",
				kind: "folder-zip",
				archive_version: 1,
				total_bytes: zip.length,
			});
			await manager.patch(id, 0, zip);
			return id;
		}
		await mkdir(join(root, "incoming"));
		const projects = await Promise.all([upload(), upload()]);
		const session = chat.init({
			filename: "data.zip",
			size_bytes: zip.length,
			mime: "application/zip",
			client_upload_id: "zip",
		});
		let done = false;
		const publishing = Promise.allSettled(projects.map((id) => manager.complete(id, {}))).then((results) => {
			done = true;
			return results;
		});
		const [outcomes, archive, attachment] = await Promise.all([
			publishing,
			download(),
			chat.patch(session.upload_id, 0, zip).then(() => chat.complete(session.upload_id)),
			readFile(join(root, "data/999"), "utf8").then((text) => {
				expect(text).toBe("999");
				expect(done).toBe(false);
			}),
		]);
		expect(storeZipContents(archive).get("data/999")?.toString()).toBe("999");
		expect(attachment.filename).toBe("data.zip");
		const loser = outcomes.findIndex((r) => r.status === "rejected");
		expect(outcomes[loser]).toMatchObject({ reason: { status: 409, code: "already_exists" } });
		expect(outcomes[1 - loser]?.status).toBe("fulfilled");
		const renamed = await manager.complete(projects[loser]!, { mode: "auto-rename" });
		expect(renamed.path).toBe("incoming/data (1)");
		expect(await readFile(join(root, renamed.path, "999"), "utf8")).toBe("999");
	} finally {
		chat.close();
		await manager.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("shares session slots and publishes each teammate's own concurrent attachments", async () => {
	const db = await openTempSessionDb();
	const manager = createInputFileUploadManager(db);
	try {
		const actors = ["alpha", "beta"].map((teammate_id) => ensureTeammateConversation(db, { teammate_id }));
		const start = (i: number) =>
			manager.init({ client_upload_id: "job" + i, filename: i + ".txt", size_bytes: 1, mime: "text/plain" }).upload_id;
		const jobs = Array.from({ length: INPUT_UPLOAD_LIMITS.maxActiveUploads }, (_, i) => start(i));
		expect(() => start(99)).toThrow();
		const staged = await Promise.all(
			jobs.map(async (id, i) => {
				await manager.patch(id, 0, Buffer.of(i));
				return manager.complete(id);
			}),
		);
		await manager.cancel(start(99));
		for (const [index, actor] of actors.entries()) {
			const parts = staged
				.filter((_, i) => i % 2 === index)
				.map(({ artifact_id, upload_token }) => ({ type: "file" as const, artifact_id, upload_token }));
			const result = submitConversationInputCommand(
				db,
				{
					command_type: "ainode.send_message",
					conversation_id: actor.conversation_id,
					client_command_id: "send" + index,
					input: {},
				},
				{ parts },
			);
			if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
			const item = readAcceptedInputContentSync(db, result.command.input_item_id!);
			expect(item?.conversation_id).toBe(actor.conversation_id);
			expect(item?.parts.map((p) => "artifact_id" in p && p.artifact_id)).toEqual(parts.map((p) => p.artifact_id));
		}
	} finally {
		manager.close();
	}
});
