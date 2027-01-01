import { it, expect } from "vitest";
import { statSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createInputFileUploadManager, INPUT_UPLOAD_LIMITS, ensureCaptainActorConversation, getArtifactSync,
	submitConversationInputCommand, createDraftSessionAdmission } from "../../../../../storage";
import { fileUploadScope, releaseInputUploadCache, type StagedFileUpload } from "../../../../../storage/commands/inputUploadStaging";
import { setArtifactStoreFailureInjectorForTesting } from "../../../../../storage/operations/artifactStore";

const request = { command_type: "captain.send_message" as const, client_command_id: "one", conversation_id: "conversation_captain", input: {} };
const content = ({ artifact_id, upload_token }: StagedFileUpload) => ({ parts: [{ type: "file" as const, artifact_id, upload_token }] });
it("moves a 68 MiB sealed inode, restores on rollback, resets mtime and retries once", async () => {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db);
	const m = createInputFileUploadManager(db);
	const chunk = Buffer.alloc(INPUT_UPLOAD_LIMITS.chunkBytes, 17);
	const id = m.init({ client_upload_id: "large", filename: "large.bin", size_bytes: 17 * chunk.length }).upload_id;
	for (let i=0; i<17; i++) await m.patch(id, i * chunk.length, chunk);
	const receipt = await m.complete(id);
	const stage = fileUploadScope(db).directory + "/" + id + ".stage";
	const original = statSync(stage);
	releaseInputUploadCache(db);
	const send = () => submitConversationInputCommand(db, request, content(receipt));
	expect(() => db.transactionImmediate!(tx => {
		setArtifactStoreFailureInjectorForTesting(tx, point => { if (point === "after_rename_before_sql_commit") throw new Error("injected"); });
		send();
	})).toThrow("injected");
	expect(getArtifactSync(db,receipt.artifact_id)).toBeNull();
	expect(statSync(stage).ino).toBe(original.ino);
	releaseInputUploadCache(db);
	const start = Date.now();
	expect(send().kind).toBe("accepted");
	expect(send().kind).toBe("idempotent");
	const record = getArtifactSync(db,receipt.artifact_id)!;
	expect(record.sha256).toBe(receipt.sha256);
	expect(existsSync(stage)).toBe(false);
	const final = statSync(record.storage_path!);
	expect(final.ino).toBe(original.ino);
	expect(final.mtimeMs).toBeGreaterThanOrEqual(start - 1);
});
it("publishes a PDF as the only first Draft input", async () => {
	const db = await openTempSessionDb();
	const drafts = createDraftSessionAdmission({ project_root: db.session.project_root });
	try {
		const owner = drafts.uploadOwner("draft");
		const m = createInputFileUploadManager(owner);
		const id = m.init({ client_upload_id: "pdf", filename: "a.pdf", mime: "application/pdf", size_bytes: 4 }).upload_id;
		await m.patch(id, 0, Buffer.from("%PDF"));
		const receipt = await m.complete(id);
		expect(existsSync(owner.db_path)).toBe(false);
		const first = drafts.submit({ session_id: "draft", request, content: content(receipt) });
		expect(first.result.kind).toBe("accepted");
		expect(getArtifactSync(first.db!, receipt.artifact_id)).toMatchObject({ storage_kind: "file", mime: "application/pdf" });
	} finally { drafts.dispose(); }
});

it("rejects a same-size replacement after sealing without publishing any rows", async () => {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db);
	const m = createInputFileUploadManager(db);
	const id = m.init({ client_upload_id: "swap", filename: "note.txt", size_bytes: 3 }).upload_id;
	await m.patch(id, 0, Buffer.from("abc"));
	const receipt = await m.complete(id);
	const path = fileUploadScope(db).directory + "/" + id + ".stage";
	renameSync(path, path + ".original");
	writeFileSync(path, "xyz");
	expect(() => submitConversationInputCommand(db, request, content(receipt))).toThrow("Upload file changed");
	expect(getArtifactSync(db, receipt.artifact_id)).toBeNull();
	expect(() => m.head(id)).toThrow("input_upload_invalid");
});
