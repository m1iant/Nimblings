import { expect, it, vi } from "vitest";
import * as storage from "../../../../../storage";
import * as policy from "../../../../../storage/commands/conversationAttachmentPolicy";
import { stageSmallInputFile } from "../../../../../storage/commands/inputUploadStaging";
import { stageOrderedInputFixture } from "../../../../support/fixtures/orderedInput.support";
import { finishTurn } from "../../../../support/fixtures/storage/teammateIdleFacts";
import { addTurn, openIdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";

it.each(["image", "file"] as const)("rejects Nimbling %s inputs before any write, including reuse of legacy items", async type => {
	const world = await openIdleWorld("2030-01-01T00:00:00Z");
	const { db } = world;
	const { conversation_id, actor_id } = storage.createSidebarNimbling(db, { created_at: world.tick() });
	const expected_turn_id = addTurn(world, { conversationId: conversation_id, actorId: actor_id, teammateId: "" }, "active");
	const file = stageSmallInputFile(db, Buffer.from("plain"), { filename: "note.txt" });
	const input_content = type === "image" ? await stageOrderedInputFixture(db)
		: { parts: [{ type: "file" as const, artifact_id: file.artifact_id, upload_token: file.upload_token }] };
	const request = { command_type: "ainode.send_message" as const, client_command_id: "legacy", conversation_id, input: {}, now: world.tick() };
	// Simulate a command admitted by the previous version, retaining real artifact links.
	const legacy = vi.spyOn(policy, "assertConversationAttachmentsAllowedInTx").mockImplementation(() => {});
	let original: ReturnType<typeof storage.submitConversationInputCommand>;
	try { original = storage.submitConversationInputCommand(db, request, input_content); }
	finally { legacy.mockRestore(); }
	if (original.kind !== "accepted") throw new Error(JSON.stringify(original));
	const queue_scope = "conversation:" + conversation_id;
	const queue = { client_command_id: "retry", queue_scope, target_command_id: original.command.command_id,
		expected_snapshot_event_seq: storage.readCommandQueueStateSync(db, queue_scope).snapshot_event_seq, now: world.tick() };
	const base = { client_command_id: "retry", expected_turn_id, conversation_id, input_content, now: world.tick() };
	const runtime = { modelBackedRuntime: true, runtimeAvailable: true };
	const denied = { kind: "rejected", code: "nimbling_attachments_unsupported" };
	const changes = () => db.sqlite.prepare("SELECT total_changes() AS n").get();
	const before = changes();
	expect(storage.submitConversationInputCommand(db, request, input_content).kind).toBe("idempotent");
	expect(storage.submitCommandWithAcceptedUserInputArtifacts(db, { ...request, client_command_id: "link" },
		[{ artifact_id: file.artifact_id, role: "attachment", ordinal: 0 }])).toMatchObject(denied);
	expect(storage.submitCommand(db, { ...request, client_command_id: "raw", input: { json: { parts: [{ type }] } } })).toMatchObject(denied);
	expect(storage.submitTurnSteerCommand(db, base, runtime)).toMatchObject(denied);
	expect(storage.submitTurnInterruptCommand(db, base, runtime)).toMatchObject(denied);
	const part = input_content.parts.find(p => p.type === "file" || p.type === "image")!;
	expect(storage.submitQueueManagementCommand(db, { ...queue, command_type: "queue.item.edit", input_content: { parts: [part] } })).toMatchObject(denied);
	expect(storage.submitQueueManagementCommand(db, { ...queue, command_type: "queue.item.edit", input_content: { parts: [{
		type: type === "image" ? "retained_image" : "retained_file", source_item_id: original.command.input_item_id!,
		part_ordinal: type === "image" ? 1 : 0, artifact_id: part.artifact_id,
	}] } })).toMatchObject(denied);
	expect(storage.submitQueueGuideCommand(db, { ...queue, expected_turn_id, expected_input_item_id: original.command.input_item_id! }, runtime)).toMatchObject(denied);
	expect(storage.submitQueueRunNowCommand(db, { ...queue, expected_turn_id }, runtime)).toMatchObject(denied);
	expect(changes()).toEqual(before);
	const admitted = vi.spyOn(policy, "assertConversationAttachmentsAllowedInTx").mockImplementation(() => {});
	let steer: ReturnType<typeof storage.submitTurnSteerCommand>;
	try { steer = storage.submitTurnSteerCommand(db,{...base,client_command_id:"legacy-guide",
		input_content:await stageOrderedInputFixture(db)},runtime); }
	finally { admitted.mockRestore(); }
	if (steer.kind !== "accepted") throw new Error(JSON.stringify(steer));
	storage.applyIdleConversationQueuedSends(db,{now:world.tick()});
	expect(storage.readPendingTurnSteersSync(db,expected_turn_id)).toEqual([]);
	expect(storage.readCommandByIdSync(db,steer.command.command_id)).toMatchObject({status:"failed",failure_code:denied.code});
	const next = storage.submitCommand(db,{...request,client_command_id:"text",input:{text:"next"},now:world.tick()});
	if (next.kind !== "accepted") throw new Error(JSON.stringify(next));
	finishTurn(world,expected_turn_id,conversation_id);
	expect(storage.applyIdleConversationQueueHead(db,queue_scope,{now:world.tick()})?.command_id).toBe(next.command.command_id);
	expect(storage.readCommandByIdSync(db,original.command.command_id)).toMatchObject({status:"failed",failure_code:denied.code,applied_turn_id:null});
});
