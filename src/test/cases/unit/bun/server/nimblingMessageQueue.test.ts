import { readConversationPage } from "../../../../../server";
import { describe, expect, it } from "vitest";
import { readAcceptedInputContentSync, readCommandByClientIdSync, readQueueScopeOwnerSync, readSessionExecutionStateSync, setArtifactStoreFailureInjectorForTesting, submitCommand, submitConversationInputCommand } from "../../../../../storage";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { releaseHeldQueues } from "../../../../../webUI/sessions/sessionStopFlow";
import { heldSessionControl } from "../../../../support/fixtures/server/interruptHeldNotice.support";
import { acceptedNimblingCommand, manageNimblingQueue, nimblingCalls, nimblingQueue, sendNimbling, withIdleNimbling, withRunningNimbling } from "../../../../support/fixtures/server/nimblingInteraction.support";
import { stageOrderedInputFixture, ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";
import { waitUntil } from "../../../../support/common/wait";

// REFACTOR-ASYNC-20261113 / B: red contract for the shared queue. No future imports,
// forged DB state or private Nimbling FIFO. Existing ordinary/node Agent policy is unchanged.
describe("Nimbling messages use the shared command queue", () => {
	it("the Nimbling page owner can Hold and Release its queued message with matching capabilities", async () => {
		await withRunningNimbling("nimbling-page-owner-hold-release", "sidebar", async (world, owner, ignoredFirst, release) => {
			const scope = `conversation:${owner.conversationId}`;
			const requestedBy = { actor_id: owner.actorId, conversation_id: owner.conversationId };
			await sendNimbling(world, owner, "NIMBLING PAGE HELD INPUT", "page-held-input");
			const command = readCommandByClientIdSync(world.db, "page-held-input")!;
			const before = nimblingCalls(world, owner).length;
			const queued = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: scope });
			expect(queued.body).toMatchObject({ status: "ok", held: false, pending_count: 1, capabilities: { actions: { hold: { available: true } } } });
			const held = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: "hold" }, {
				client_command_id: "page-hold", payload: { queue_scope: scope, expected_snapshot_event_seq: nimblingQueue(world, owner).snapshot_event_seq, requested_by: requestedBy },
			});
			expect(held.http_status).toBe(200);
			expect(held.body, JSON.stringify(held)).toMatchObject({ status: "completed", command_type: "queue.hold" });
			release(); await world.waitForAgentsIdle();
			const heldPage = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: scope });
			expect(heldPage.body).toMatchObject({ status: "ok", held: true, pending_count: 1, items: [{ command_id: command.command_id }], capabilities: { actions: { release: { available: true } } } });
			expect(readCommandByClientIdSync(world.db, "page-held-input")).toMatchObject({ command_id: command.command_id, status: "queued" });
			expect(nimblingCalls(world, owner)).toHaveLength(before);
			const released = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: "release" }, {
				client_command_id: "page-release", payload: { queue_scope: scope, expected_snapshot_event_seq: nimblingQueue(world, owner).snapshot_event_seq, requested_by: requestedBy },
			});
			expect(released.http_status).toBe(200);
			expect(released.body, JSON.stringify(released)).toMatchObject({ status: "completed", command_type: "queue.release" });
			expect(nimblingQueue(world, owner).held).toBe(false);
			await world.waitForAgentsIdle();
			expect(nimblingCalls(world, owner)).toHaveLength(before + 1);
			expect(readCommandByClientIdSync(world.db, "page-held-input")).toMatchObject({ command_id: command.command_id, status: "applied" });
			expect(nimblingQueue(world, owner).pending_count).toBe(0);
			world.assertSound();
		});
	});
	for (const origin of ["sidebar", "background"] as const) for (const busy of [false, true]) {
		it(`${origin} / ${busy ? "busy" : "idle"}: API Send has one command/input, stable retries and original delegation parent`, async () => {
			await withIdleNimbling(`nimbling-send-${origin}-${busy}`, origin, async (world, owner) => {
				const before = nimblingCalls(world, owner).length;
				const held = world.model.holdRequest(call => call.actorId === owner.actorId);
				try {
					if (busy) { await sendNimbling(world, owner, "BUSY NIMBLING", "busy-nimbling"); await held.entered; }
					const response = await sendNimbling(world, owner, "QUEUED ORIGINAL", "same-nimbling-id");
					expect(response.statusCode).toBe(200);
					const command = readCommandByClientIdSync(world.db, "same-nimbling-id");
					expect(command, "ordinary Nimbling Send must be a normalized command, not only an item_agent_direct Item").toMatchObject({ command_type: "ainode.send_message", target_conversation_id: owner.conversationId });
					const inputId = command!.input_item_id!;
					// Both pages must observe the held turn, rather than straddle its queued-to-running transition.
					await held.entered;
					const page = await readConversationPage(world.context, owner.conversationId);
					if (page?.status !== "ok") throw new Error(JSON.stringify(page));
					expect(page?.input_capabilities).toMatchObject({ send: { available: true } });
					const queuePage = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${owner.conversationId}` });
					expect(queuePage.http_status).toBe(200);
					if (queuePage.body.status !== "ok") throw new Error(JSON.stringify(queuePage.body));
					expect(queuePage.body.capabilities?.queue_scope).toBe(`conversation:${owner.conversationId}`);
					expect(queuePage.body.capabilities?.actions).toMatchObject(page?.input_capabilities ?? {});
					if (busy) expect(queuePage.body.items.find(row => row.command_id === command!.command_id)?.capabilities, JSON.stringify(queuePage.body.items.find(row => row.command_id === command!.command_id)?.capabilities)).toMatchObject({ snapshot_event_seq: queuePage.body.snapshot_event_seq, actions: { guide: { available: true } } });
					expect(JSON.parse(response.body).item_id).toBe(inputId);
					expect((await sendNimbling(world, owner, "QUEUED ORIGINAL", "same-nimbling-id")).statusCode).toBe(200);
					expect(JSON.parse((await sendNimbling(world, owner, "DIFFERENT INPUT", "same-nimbling-id")).body)).toMatchObject({ code: "idempotency_conflict" });
					expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id='same-nimbling-id'").get()).toEqual({ n: 1 });
					expect(world.db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_id GLOB 'item_agent_direct_*' AND text_body='QUEUED ORIGINAL'").all()).toEqual([]);
					held.release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
					const answered = world.db.sqlite.prepare("SELECT actor_id,parent_turn_id,input_item_id FROM turns WHERE input_item_id=?").all(inputId);
					expect(answered).toEqual([{ actor_id: owner.actorId, parent_turn_id: owner.originTurnId, input_item_id: inputId }]);
					expect(nimblingCalls(world, owner)).toHaveLength(before + (busy ? 2 : 1));
					world.assertSound();
				} finally { held.release(); }
			});
		});
	}
	for (const origin of ["sidebar", "background"] as const) {
		it(`${origin}: storage admission, FIFO, move, cancellation and Clear share the same queue and immutable inputs`, async () => {
			await withIdleNimbling(`nimbling-fifo-${origin}`, origin, async (world, owner) => {
				await heldSessionControl(world, "pause");
				try {
					expect(readQueueScopeOwnerSync(world.db, `conversation:${owner.conversationId}`)).toMatchObject({ kind: "ainode", actor_id: owner.actorId });
					const input = (id: string) => acceptedNimblingCommand(submitCommand(world.db, { command_type: "ainode.send_message", client_command_id: id, conversation_id: owner.conversationId, input: { text: id }, now: world.now() }));
					const a = input("A-NIMBLING"), b = input("B-NIMBLING"), c = input("C-NIMBLING");
					const snapshot = [a, b, c].map(command => world.db.sqlite.prepare("SELECT item_id,text_body FROM conversation_items WHERE item_id=?").get(command.input_item_id!) as { item_id: string; text_body: string });
					expect(nimblingQueue(world, owner).ordered_command_ids).toEqual([a.command_id, b.command_id, c.command_id]);
					acceptedNimblingCommand(manageNimblingQueue(world, owner, { command_type: "queue.item.move", target_command_id: c.command_id, before_command_id: a.command_id }));
					acceptedNimblingCommand(manageNimblingQueue(world, owner, { command_type: "queue.item.cancel", target_command_id: b.command_id }));
					expect(nimblingQueue(world, owner).ordered_command_ids).toEqual([c.command_id, a.command_id]);
					const before = nimblingCalls(world, owner).length;
					await heldSessionControl(world, "continue"); await world.waitForAgentsIdle();
					expect(nimblingCalls(world, owner).slice(before).map(call => call.request.input.filter(item => [a.input_item_id, c.input_item_id].includes(item.provenance?.ref ?? "")).at(-1)?.provenance?.ref)).toEqual([c.input_item_id, a.input_item_id]);
					for (const row of snapshot) expect(world.db.sqlite.prepare("SELECT item_id,text_body FROM conversation_items WHERE item_id=?").get(row.item_id!)).toEqual(row);
					await heldSessionControl(world, "pause"); const d = input("D-NIMBLING"), e = input("E-NIMBLING");
					acceptedNimblingCommand(manageNimblingQueue(world, owner, { command_type: "queue.clear" }));
					expect(nimblingQueue(world, owner).ordered_command_ids).toEqual([]);
					expect(world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id IN (?,?) ORDER BY queue_seq").all(d.command_id, e.command_id)).toEqual([{ status: "cancelled" }, { status: "cancelled" }]);
					world.assertSound();
				} finally { if (readSessionExecutionStateSync(world.db).status !== "running") await heldSessionControl(world, "continue"); }
			});
		});
		it(`${origin}: existing Hold keeps Send pending and the existing Release all path is sufficient`, async () => {
			await withIdleNimbling(`nimbling-hold-${origin}`, origin, async (world, owner) => {
				const scope = `conversation:${owner.conversationId}`, before = nimblingCalls(world, owner).length;
				const held = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: "hold" }, { client_command_id: "hold-nimbling", payload: { queue_scope: scope, expected_snapshot_event_seq: nimblingQueue(world, owner).snapshot_event_seq, requested_by: { actor_id: "actor_captain" } } });
				expect(held.body.status, JSON.stringify(held)).toBe("completed");
				await sendNimbling(world, owner, "HELD NIMBLING INPUT", "held-nimbling-input");
				await world.context.agentRuntime!.drainReadyTurns();
				expect(nimblingQueue(world, owner)).toMatchObject({ held: true, pending_count: 1 });
				expect(nimblingCalls(world, owner)).toHaveLength(before);
				const released = await releaseHeldQueues({ scopes: [scope], readSnapshotSeq: async () => nimblingQueue(world, owner).snapshot_event_seq, release: async (ignoredScope, seq) => {
					const response = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: "release" }, { client_command_id: "release-nimbling", payload: { queue_scope: scope, expected_snapshot_event_seq: seq, requested_by: { actor_id: "actor_captain" } } });
					expect(response.body.status).toBe("completed");
				} });
				expect(released).toEqual({ released: [scope], failed: [] });
				await world.waitForAgentsIdle(); expect(nimblingCalls(world, owner)).toHaveLength(before + 1);
				world.assertSound();
			});
		});
		it(`${origin}: ordered text/images survive command admission, cancellation of its neighbor and actual request assembly`, async () => {
			await withIdleNimbling(`nimbling-parts-${origin}`, origin, async (world, owner) => {
				await heldSessionControl(world, "pause");
				try {
					const content = await stageOrderedInputFixture(world.db);
					const request = { command_type: "ainode.send_message" as const, client_command_id: "nimbling-parts", conversation_id: owner.conversationId, input: { text: "unused transport placeholder" }, now: world.now() };
					const command = acceptedNimblingCommand(submitConversationInputCommand(world.db, request, content));
					expect(submitConversationInputCommand(world.db, request, content).kind).toBe("idempotent");
					const retained = readAcceptedInputContentSync(world.db, command.input_item_id!)!;
					expect(retained.parts.map(part => part.type)).toEqual(["text", "image", "text", "image"]);
					await sendNimbling(world, owner, "CANCEL NEIGHBOR", "cancel-neighbor");
					const neighbor = readCommandByClientIdSync(world.db, "cancel-neighbor")!;
					acceptedNimblingCommand(manageNimblingQueue(world, owner, { command_type: "queue.item.cancel", target_command_id: neighbor.command_id }));
					await heldSessionControl(world, "continue"); await world.waitForAgentsIdle();
					const call = nimblingCalls(world, owner).at(-1)!;
					expect(call.request.input.find(item => item.provenance?.ref === command.input_item_id)?.content).toEqual(retained.parts);
					expect(world.model.images[call.index]).toEqual([ORDERED_INPUT_PNG.toString("base64"), ORDERED_INPUT_PNG.toString("base64")]);
					expect(readAcceptedInputContentSync(world.db, command.input_item_id!)).toEqual(retained);
					expect(world.db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE input_item_id=?").get(command.input_item_id!)).toEqual({ parent_turn_id: owner.originTurnId });
					world.assertSound();
				} finally { if (readSessionExecutionStateSync(world.db).status !== "running") await heldSessionControl(world, "continue"); }
			}, { imageInput: true });
		});
	}
	it("a foreground delegated Nimbling retains Run now/Interrupt restrictions while accepting a queued follow-up", async () => {
		await withRunningNimbling("nimbling-foreground-authority", "foreground", async (world, owner, first, release) => {
			await sendNimbling(world, owner, "AFTER PARENT TASK", "after-foreground-task");
			const command = readCommandByClientIdSync(world.db, "after-foreground-task");
			expect(command).toMatchObject({ status: "queued", command_type: "ainode.send_message" });
			const page = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${owner.conversationId}` });
			expect(page.body.status).toBe("ok");
			if (page.body.status !== "ok") throw new Error("Queue unavailable");
			expect(page.body.execution_target?.available).toBe(false);
			release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			await waitUntil(() => nimblingCalls(world, owner).some(call => call.turnId !== first.turnId), "the queued follow-up after the delegated task");
			expect(world.db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE input_item_id=?").get(command!.input_item_id!)).toEqual({ parent_turn_id: first.turnId });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
			world.assertSound();
		});
	});
	it("duplicate IDs cannot publish a second Item when queue admission rolls back", async () => {
		await withIdleNimbling("nimbling-send-rollback", "sidebar", async (world, owner) => {
			expect(readQueueScopeOwnerSync(world.db, `conversation:${owner.conversationId}`), "rollback exercises an admitted Nimbling queue").toMatchObject({ kind: "ainode" });
			await heldSessionControl(world, "pause");
			try {
				const content = await stageOrderedInputFixture(world.db), before = world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items").get();
				const request = { command_type: "ainode.send_message" as const, client_command_id: "rolled-back-nimbling", conversation_id: owner.conversationId, input: { text: "ROLLBACK" } };
				const transaction = world.db.transactionImmediate!;
				world.db.transactionImmediate = fn => transaction(tx => {
					setArtifactStoreFailureInjectorForTesting(tx, point => { if (point === "after_rename_before_sql_commit") throw new Error("Nimbling publication rollback"); });
					return fn(tx);
				});
				try { expect(() => submitConversationInputCommand(world.db, request, content)).toThrow("Nimbling publication rollback"); }
				finally { world.db.transactionImmediate = transaction; }
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items").get()).toEqual(before);
				expect(readCommandByClientIdSync(world.db, request.client_command_id)).toBeNull();
				const accepted = acceptedNimblingCommand(submitConversationInputCommand(world.db, request, content));
				const count = world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items").get();
				expect(count).not.toEqual(before);
				expect(submitConversationInputCommand(world.db, request, { parts: [{ type: "text", text: "CONFLICT" }] }).kind).toBe("conflict");
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items").get()).toEqual(count);
				expect(nimblingQueue(world, owner).ordered_command_ids).toEqual([accepted.command_id]);
			} finally { if (readSessionExecutionStateSync(world.db).status !== "running") await heldSessionControl(world, "continue"); }
		});
	});
});
