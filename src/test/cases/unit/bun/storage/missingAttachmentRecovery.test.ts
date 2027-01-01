import { expect, it, onTestFinished } from "vitest";
import { closeSync, writeFileSync } from "node:fs";
import { conversationInputDisplayParts } from "../../../../../server/conversations/conversationInputDtos";
import { resolveNimblingsHome } from "../../../../../config";
import { sweepLargeAttachments } from "../../../../../storage/maintenance/largeAttachmentSweep";
import { Readable } from "node:stream";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { generateDurableModel } from "../../../../../model";
import { prepareModelInputImages, wireEncoder } from "../../../../../model/modelInputImages";
import { openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";
import type { ModelRequest } from "../../../../../modelContext";
import { prepareArtifactContentResponse } from "../../../../../server/http/artifactContentResponse";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import {
	readAcceptedMessageDetailFactsSync, openSessionDb, applyQueuedCommand, completeTurnWithAssistantOutput, createStorageModelCallPersistence, createSessionImageResolver, createToolAttachmentAccess, ensureCaptainActorConversation,
	getArtifactSync, readAcceptedInputContentSync, startTurn, submitConversationInputCommand, verifyArtifactContentForDeliverySync,
} from "../../../../../storage";
import { stageInputImageUpload, stageSmallInputFile } from "../../../../../storage/commands/inputUploadStaging";
import { createFileSystemToolHandlers, type ToolExecutionContext } from "../../../../../tools";

it("preserves history and delivers missing labels only for genuinely absent published bytes", async () => {
	const { db } = await openSessionDb({ project_root: (await openTempSessionDb()).session.project_root, session_id: "recovery" });
	onTestFinished(() => db.close());
	const { conversation_id, actor_id } = ensureCaptainActorConversation(db);
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==", "base64");
	const image = await stageInputImageUpload(db, Readable.from([png]), { filename: "ticket.png" });
	const file = stageSmallInputFile(db, Buffer.from("<script>alert()</script>"), { filename: "café.html", mime: "text/html" });
	const command = { command_type: "captain.send_message" as const, conversation_id, client_command_id: "upload", input: {} };
	const first = submitConversationInputCommand(db, command, { parts: [
		{ type: "image", artifact_id: image.artifact_id, upload_token: image.upload_token },
		{ type: "file", artifact_id: file.artifact_id, upload_token: file.upload_token },
	] });
	if (first.kind !== "accepted") throw new Error(JSON.stringify(first));
	const expire = () => sweepLargeAttachments(resolveNimblingsHome(), { large_file_threshold_bytes: 1, large_file_ttl_ms: 70000 }, Date.now()+71000);
	expect((await expire())?.deleted_count).toBe(0);
	const turn_id = applyQueuedCommand(db, first.command.command_id).applied_turn_id!;
	expect((await expire())?.deleted_count).toBe(0);
	startTurn(db, turn_id);
	const http = (id: string, range?: string) => prepareArtifactContentResponse({ db } as AppServerContext, id, range);
	for (const range of [undefined, "bytes=0-2"]) {
		const response = http(file.artifact_id, range);
		if (response.kind === "file") closeSync(response.file_descriptor);
		expect(response).toMatchObject({ headers: {
			"content-type": "application/octet-stream", "x-content-type-options": "nosniff",
			"content-disposition": 'attachment; filename="caf_.html"; filename*=UTF-8\'\'caf%C3%A9.html',
		} });
	}
	const artifact_id = image.artifact_id;
	const path = getArtifactSync(db, artifact_id)!.storage_path!;
	const resolver = createSessionImageResolver(db);
	const history = () => readAcceptedInputContentSync(db, first.command.input_item_id!)!.parts;
	const original = history()[0]!;
	if (original.type !== "image") throw new Error();
	const inline = http(artifact_id);
	if (inline.kind === "file") closeSync(inline.file_descriptor);
	expect(inline).toMatchObject({ headers: { "content-disposition": 'inline; filename="artifact.png"' } });
	const head = () => prepareArtifactContentResponse({ db } as AppServerContext, artifact_id, undefined, undefined, true);
	writeFileSync(path, Buffer.alloc(png.length));
	expect(head()).toMatchObject({ status_code: 200, bytes: new Uint8Array(), headers: { "cache-control":"private, no-store", "content-length": String(png.length) } });
	expect(http(file.artifact_id,"bytes=0-2")).toMatchObject({ headers: { "cache-control":"private, no-store" } });
	expect(() => verifyArtifactContentForDeliverySync(db, artifact_id)).toThrow(expect.objectContaining({ code: "artifact_content_invalid" }));
	await expect(resolver(original)).rejects.toMatchObject({ code: "artifact_content_invalid" });
	expect(http(artifact_id)).toMatchObject({ response: { statusCode: 500 } });
	writeFileSync(path, png);
	const sweep = await sweepLargeAttachments(resolveNimblingsHome(), {
		large_file_threshold_bytes: 1, large_file_ttl_ms: 70000,
	}, Date.now() + 71000);
	expect(sweep?.deleted_count).toBe(2);
	expect(head()).toMatchObject({ response: { statusCode: 410 } });
	expect(conversationInputDisplayParts("recovery", db, history())).toMatchObject([
		{ type: "image", filename: "ticket.png", available: false },
		{ type: "file", filename: "café.html", available: false },
	]);
	expect(() => resolver.probeAttachment!({ ...original, source_item_id: "item_forged" })).toThrow();
	completeTurnWithAssistantOutput(db, { turn_id, status: "completed" });
	const next = submitConversationInputCommand(db, { ...command, client_command_id: "next" }, { parts: [{ type: "text", text: "continue" }] });
	if (next.kind !== "accepted") throw new Error(JSON.stringify(next));
	const nextTurn = applyQueuedCommand(db, next.command.command_id).applied_turn_id!;
	startTurn(db, nextTurn);
	const request: ModelRequest = { model: { provider_id: "fake", model_id: "text" }, provenance: { turn_id: nextTurn, actor_id, conversation_id, session_id: db.session.session_id }, input: [
		{ kind: "history", layer: "owning_actor_history", priority: 1, text: "", content: history() },
		{ kind: "history", layer: "owning_actor_history", priority: 1, text: "continue" },
	] };
	const completed = await generateDurableModel({
		request, adapter: new FakeProviderAdapter(), imageResolver: resolver,
		persistence: createStorageModelCallPersistence({ db }),
		execution: { model_call_id: "model_after_expiry", operation_id: "model_after_expiry" },
	});
	expect(completed.status).toBe("completed");
	const resolvedImages = await prepareModelInputImages(request, new FakeProviderAdapter(), resolver);
	const wire = JSON.stringify(openAiInputPayloads(request.input, { encodeImage: wireEncoder({ request, resolvedImages }) }));
	expect(wire.match(/status=missing/g)).toHaveLength(2);
	expect(wire).toContain("continue");
	expect(wire).not.toContain("base64");
	const gone = http(artifact_id);
	if (gone.kind !== "json") throw new Error();
	expect(gone.response.statusCode).toBe(410);
	expect(JSON.parse(gone.response.body)).toEqual({ status: "gone", code: "attachment_content_missing", message: "The attachment has expired or is no longer available." });
	const ctx: ToolExecutionContext = { tool_invocation_id: "call", operation_id: "call", surface: "test",
		provenance: { turn_id }, attachments: createToolAttachmentAccess(db) };
	const tools = createFileSystemToolHandlers({ defaultCwd: db.session.project_root });
	for (const id of ["attachment.list", "file.read", "image.read", "attachment.export"]) {
		const tool = tools.find(t => t.spec.tool_id === "tool:" + id)!;
		const args: Record<string, string> = id === "attachment.list" ? {} : id === "attachment.export" ? { artifact_id, path: "out.png" } : { artifact_id };
		const result = await tool.execute(await tool.validate!(args, ctx), ctx);
		if (id === "attachment.list") expect(result.structured).toMatchObject({ items: [{ available: false }, { available: false }] });
		else expect(result.error?.code).toBe("attachment_content_missing");
	}
});

it("returns all 65 attachment links in a mixed message", async () => {
	const db = await openTempSessionDb();
	const { conversation_id } = ensureCaptainActorConversation(db);
	const parts = Array.from({length:64}, (_,i) => {
		const {artifact_id,upload_token} = stageSmallInputFile(db, Buffer.from("x"), {filename: i+".txt"});
		return {type:"file" as const,artifact_id,upload_token};
	});
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==", "base64");
	const {artifact_id,upload_token} = await stageInputImageUpload(db,Readable.from([png]),{filename:"last.png"});
	const result = submitConversationInputCommand(db,{command_type:"captain.send_message",conversation_id,client_command_id:"mixed",input:{}},
		{parts:[...parts,{type:"image",artifact_id,upload_token}]});
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	const detail = readAcceptedMessageDetailFactsSync(db,result.command.input_item_id!);
	expect(detail?.artifacts).toHaveLength(65);
	expect(detail?.body).toMatchObject({parts:expect.arrayContaining([expect.objectContaining({artifact_id})])});
	expect(detail?.artifacts_truncated).toBe(false);
});
