import { afterEach, describe, expect, it } from "vitest";
import { applyHostModelLimits } from "../../../../../core";
import { buildContextCompactionRequestFrom } from "../../../../../turnLoop/contextCompaction";
import { estimateModelRequestInputTokens } from "../../../../../modelContext";
import { resolveDefaultProductModelRuntimeConfig } from "../../../../../config";
import { postSessionStopRoute } from "../../../../../server";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { handleAppServerHttpReadRequest } from "../../../../../server/http/readRouter";
import { postTurnSteerRoute } from "../../../../../server/conversations/steerCommandHandlers";
import { postQueueGuideRoute } from "../../../../../server/conversations/steerCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { authorizedConversationCommandRequester } from "../../../../../server/conversations/conversationCommandAuthority";
import { createActorConversation } from "../../../../../storage";
import { readAcceptedInputContentSync, readCommandByClientIdSync, readTurnSteersSync, submitTurnSteerActionCommand } from "../../../../../storage";
import { readTurnModelRetryStateSync } from "../../../../../storage/operations/modelRetryState";
import { wakeModelRetries } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { guideTeammate as guideTurn, STEER_TEAMMATE, steerTeammate } from "../../../../support/fixtures/server/agentTurnSteer.support";
import { acceptedNimblingCommand, manageNimblingQueue, nimblingCalls, nimblingQueue, sendNimbling, withRunningNimbling } from "../../../../support/fixtures/server/nimblingInteraction.support";
import { ORDERED_INPUT_PNG, stageOrderedInputFixture } from "../../../../support/fixtures/orderedInput.support";
import { waitUntil } from "../../../../support/common/wait";

afterEach(() => applyHostModelLimits(undefined));

// B tests reuse Teammate's public Guide/action path and normalized runtime. guideTurn
// is the existing helper: its target comes entirely from the actual request provenance.
describe("Nimbling Guide uses the shared same-Turn pipeline", () => {
	it("does not grant a parented ordinary child the Nimbling owner's authority", async () => {
		await withAsyncKeepWorld({ tag: "ordinary-not-nimbling-guide", script: () => ({ text: "DONE" }) }, async world => {
			const child = createActorConversation(world.db, { actor_kind: "ordinary", parent_actor_id: "actor_captain" });
			expect(authorizedConversationCommandRequester(world.context, { actor_id: child.actor_id, conversation_id: child.conversation_id }, `conversation:${child.conversation_id}`)).toBe(false);
		});
	});
	for (const origin of ["sidebar", "foreground", "background"] as const) {
		it(`${origin}: the page's exact Nimbling owner can Guide its queued input into the same Turn`, async () => {
			await withRunningNimbling(`nimbling-page-owner-guide-${origin}`, origin, async (world, owner, first, release) => {
				await sendNimbling(world, owner, "NIMBLING PAGE QUEUED GUIDE", "page-queued-guide");
				const source = readCommandByClientIdSync(world.db, "page-queued-guide")!;
				const page = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${owner.conversationId}` });
				expect(page.body.status).toBe("ok");
				if (page.body.status !== "ok") throw new Error(JSON.stringify(page));
				expect(page.body.items.find(row => row.command_id === source.command_id)?.capabilities?.actions.guide).toEqual({ available: true });
				const request = { client_command_id: "page-owner-guide", payload: {
					queue_scope: `conversation:${owner.conversationId}`, target_command_id: source.command_id,
					expected_input_item_id: source.input_item_id, expected_turn_id: first.turnId,
					expected_snapshot_event_seq: page.body.snapshot_event_seq,
					requested_by: { actor_id: owner.actorId, conversation_id: owner.conversationId },
				} };
				const foreign = postQueueGuideRoute(world.context, { sessionId: world.context.sessionId }, {
					...request, client_command_id: "wrong-owner-conversation", payload: { ...request.payload,
						requested_by: { actor_id: owner.actorId, conversation_id: "conversation_captain" } },
				});
				expect(foreign.body).toMatchObject({ status: "failed", error: { code: "steer_not_authorized" } });
				expect(readCommandByClientIdSync(world.db, "page-queued-guide")?.status).toBe("queued");
				const guided = postQueueGuideRoute(world.context, { sessionId: world.context.sessionId }, request);
				expect(guided.body.status, JSON.stringify(guided)).toBe("accepted");
				expect(postQueueGuideRoute(world.context, { sessionId: world.context.sessionId }, request).body).toEqual(guided.body);
				release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				const calls = nimblingCalls(world, owner);
				expect(calls).toHaveLength(2);
				expect(calls[1]!.turnId).toBe(first.turnId);
				expect(calls[1]!.request.input.filter(item => item.provenance?.ref === source.input_item_id && item.text === "NIMBLING PAGE QUEUED GUIDE")).toHaveLength(1);
				expect(readTurnSteersSync(world.db, first.turnId!)).toMatchObject([{ status: "applied", input_item_id: source.input_item_id }]);
				expect(readCommandByClientIdSync(world.db, "page-owner-guide")?.status).toBe("applied");
				// Promotion consumes the original queue command; its same Item belongs to the applied Guide.
				expect(readCommandByClientIdSync(world.db, "page-queued-guide")?.status).toBe("cancelled");
				expect(nimblingQueue(world, owner).pending_count).toBe(0);
			});
		});
	}
	for (const origin of ["sidebar", "foreground", "background"] as const) {
		it(`${origin}: ordered direct Guide is applied once after this round's answer, with stable parent and history`, async () => {
			await withRunningNimbling(`nimbling-guide-${origin}`, origin, async (world, owner, first, release) => {
				const a = guideTurn(world, first, "FIRST NIMBLING GUIDE", "first-guide");
				const b = guideTurn(world, first, "CANCELLED NIMBLING GUIDE");
				const c = guideTurn(world, first, "LAST NIMBLING GUIDE");
				expect(guideTurn(world, first, "FIRST NIMBLING GUIDE", "first-guide").input_item_id).toBe(a.input_item_id);
				acceptedNimblingCommand(submitTurnSteerActionCommand(world.db, { command_type: "steer.cancel", client_command_id: "cancel-middle", conversation_id: owner.conversationId, steer_command_id: b.steer_command_id, now: world.now() }));
				release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				const calls = nimblingCalls(world, owner); expect(calls).toHaveLength(2);
				expect(calls[1]!.turnId).toBe(first.turnId);
				const input = calls[1]!.request.input;
				expect(input.findIndex(item => item.text === "NIMBLING ANSWER 1")).toBeLessThan(input.findIndex(item => item.provenance?.ref === a.input_item_id));
				expect(input.findIndex(item => item.provenance?.ref === a.input_item_id)).toBeLessThan(input.findIndex(item => item.provenance?.ref === c.input_item_id));
				expect(JSON.stringify(input)).not.toContain("CANCELLED NIMBLING GUIDE");
				expect(readTurnSteersSync(world.db, first.turnId!).map(row => row.status)).toEqual(["applied", "cancelled", "applied"]);
				await sendNimbling(world, owner, "LATER NIMBLING MESSAGE"); await world.waitForAgentsIdle();
				expect(nimblingCalls(world, owner).at(-1)!.request.input.filter(item => item.provenance?.ref === a.input_item_id)).toHaveLength(1);
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: 2 });
				expect(world.db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE turn_id=?").get(first.turnId!)).toEqual({ parent_turn_id: origin === "sidebar" ? null : expect.any(String) });
				world.assertSound();
			});
		});
	}
	it("direct Guide preserves ordered image parts in the next actual same-Turn request and subsequent history", async () => {
		await withRunningNimbling("nimbling-direct-guide-images", "sidebar", async (world, owner, first, release) => {
			const response = postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: owner.conversationId }, {
				client_command_id: "direct-image-guide", payload: { expected_turn_id: first.turnId, input_content: await stageOrderedInputFixture(world.db), requested_by: { actor_id: "actor_captain" } },
			});
			expect(response.body.status, JSON.stringify(response)).toBe("accepted");
			const guide = readTurnSteersSync(world.db, first.turnId!)[0]!, original = readAcceptedInputContentSync(world.db, guide.input_item_id)!;
			release(); await world.waitForAgentsIdle();
			const next = nimblingCalls(world, owner)[1]!; expect(next.turnId).toBe(first.turnId);
			expect(next.request.input.filter(item => item.provenance?.ref === guide.input_item_id).map(item => item.content)).toEqual([original.parts]);
			expect(original.parts.map(part => part.type)).toEqual(["text", "image", "text", "image"]);
			expect(world.model.images[next.index]).toEqual([ORDERED_INPUT_PNG.toString("base64"), ORDERED_INPUT_PNG.toString("base64")]);
			await sendNimbling(world, owner, "AFTER IMAGE GUIDE"); await world.waitForAgentsIdle();
			expect(nimblingCalls(world, owner).at(-1)!.request.input.filter(item => item.provenance?.ref === guide.input_item_id).map(item => item.content)).toEqual([original.parts]);
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: 1 }); world.assertSound();
		}, { imageInput: true });
	});

	for (const winner of ["send", "cancel"] as const) for (const origin of ["sidebar", "background"] as const) {
		it(`${origin}: ${winner} wins retarget/cancel contention; held FIFO reuses the exact Guide Item and image parts`, async () => {
			await withRunningNimbling(`nimbling-retarget-${origin}-${winner}`, origin, async (world, owner, first, release) => {
				const response = postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: owner.conversationId }, {
					client_command_id: "parts-guide", payload: { expected_turn_id: first.turnId, input_content: await stageOrderedInputFixture(world.db), requested_by: { actor_id: "actor_captain" } },
				});
				expect(response.body.status, JSON.stringify(response)).toBe("accepted");
				const guide = readTurnSteersSync(world.db, first.turnId!)[0]!, retained = readAcceptedInputContentSync(world.db, guide.input_item_id)!;
				await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, { client_command_id: "stop-unused-guide", payload: { requested_by: { actor_id: "actor_captain" } } });
				release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("needs_retarget");
				acceptedNimblingCommand(manageNimblingQueue(world, owner, { command_type: "queue.hold" }));
				await sendNimbling(world, owner, "BEFORE RETARGET", "before-retarget");
				const action = (kind: "send" | "cancel", id: string) => ({ command_type: kind === "send" ? "steer.retarget_as_queue" as const : "steer.cancel" as const, client_command_id: id, conversation_id: owner.conversationId, steer_command_id: guide.steer_command_id, now: world.now() });
				const transaction = world.db.transactionImmediate!;
				world.db.transactionImmediate = fn => transaction(tx => { const result = fn(tx); throw new Error(`retarget rollback ${Boolean(result)}`); });
				try { expect(() => submitTurnSteerActionCommand(world.db, action(winner, "rolled-back-action"))).toThrow("retarget rollback"); }
				finally { world.db.transactionImmediate = transaction; }
				expect(readCommandByClientIdSync(world.db, "rolled-back-action")).toBeNull();
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("needs_retarget");
				const won = acceptedNimblingCommand(submitTurnSteerActionCommand(world.db, action(winner, "winner")));
				expect(submitTurnSteerActionCommand(world.db, action(winner, "winner")).kind).toBe("idempotent");
				expect(submitTurnSteerActionCommand(world.db, action(winner === "send" ? "cancel" : "send", "loser")).kind).toBe("rejected");
				await sendNimbling(world, owner, "AFTER RETARGET", "after-retarget");
				const before = readCommandByClientIdSync(world.db, "before-retarget")!, after = readCommandByClientIdSync(world.db, "after-retarget")!;
				expect(nimblingQueue(world, owner).ordered_command_ids).toEqual([before.command_id, ...(winner === "send" ? [won.command_id] : []), after.command_id]);
				if (winner === "send") expect(won.input_item_id).toBe(guide.input_item_id);
				await world.context.agentRuntime!.drainReadyTurns(); expect(nimblingCalls(world, owner)).toHaveLength(1);
				acceptedNimblingCommand(manageNimblingQueue(world, owner, { command_type: "queue.release" })); await world.context.agentRuntime!.drainReadyTurns(); await world.waitForAgentsIdle();
				const applied = world.db.sqlite.prepare("SELECT turn_id,parent_turn_id FROM turns WHERE input_item_id=?").all(guide.input_item_id);
				expect(applied).toHaveLength(winner === "send" ? 1 : 0);
				if (winner === "send") {
					const turnId = (applied[0] as { turn_id: string }).turn_id;
					const call = nimblingCalls(world, owner).find(call => call.turnId === turnId)!;
					expect(call.request.input.filter(item => item.provenance?.ref === guide.input_item_id).map(item => item.content)).toEqual([retained.parts]);
					expect(world.model.images[call.index]).toEqual([ORDERED_INPUT_PNG.toString("base64"), ORDERED_INPUT_PNG.toString("base64")]);
					expect(applied).toEqual([{ turn_id: turnId, parent_turn_id: owner.originTurnId }]);
				}
				expect(readAcceptedInputContentSync(world.db, guide.input_item_id)).toEqual(retained);
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE item_id=?").get(guide.input_item_id)).toEqual({ n: 1 });
				world.assertSound();
			}, { imageInput: true });
		});
	}
	for (const mode of ["foreground", "background"] as const) {
		it(`${mode}: parent handback waits for the guided answer and never publishes the old child result`, async () => {
			await withRunningNimbling(`nimbling-barrier-${mode}`, mode, async (world, owner, first, release) => {
				const second = world.model.holdRequest(call => call.actorId === owner.actorId && call.turnRequest === 2);
				try {
					guideTurn(world, first, "CHANGE CHILD RESULT"); release(); await second.entered;
					const earlyParent = world.model.requests.filter(call => call.actorId === "actor_captain" && call.index > first.index);
					// Background spawn admission may already have an acknowledgement; its task result must still wait.
					if (mode === "foreground") expect(earlyParent).toEqual([]);
					expect(JSON.stringify(earlyParent.map(call => call.request.input))).not.toMatch(/OLD CHILD RESULT|GUIDED CHILD RESULT/);
					expect(world.db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
					second.release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
					const received = world.model.requests.filter(call => call.actorId === "actor_captain" && call.index > first.index).map(call => JSON.stringify(call.request.input)).join("\n");
					expect(received).toContain("GUIDED CHILD RESULT"); expect(received).not.toContain("OLD CHILD RESULT");
					expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 }); world.assertSound();
				} finally { second.release(); }
			}, { script: call => ({ text: call.turnRequest === 1 ? "OLD CHILD RESULT" : "GUIDED CHILD RESULT" }) });
		});
		it(`${mode}: Session Stop with pending Guide does not revive the child or finish its parent twice`, async () => {
			await withRunningNimbling(`nimbling-stop-parent-${mode}`, mode, async (world, owner, first, release) => {
				guideTurn(world, first, "MUST NOT REVIVE");
				await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, { client_command_id: "stop-parent", payload: { requested_by: { actor_id: "actor_captain" } } });
				release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(nimblingCalls(world, owner)).toHaveLength(1);
				expect((await world.turns(owner.conversationId))[0]!.status).toBe("cancelled");
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("needs_retarget"); world.assertSound();
			});
		});
	}
	it("rebuilds an actual provider retry with new Guide once without reapplying its first input", async () => {
		await withRunningNimbling("nimbling-guide-provider-retry", "sidebar", async (world, owner, first, release) => {
			const old = guideTurn(world, first, "BEFORE RETRY"); release();
			await waitUntil(() => readTurnModelRetryStateSync(world.db, first.turnId!)?.phase === "waiting", "the actual failed provider call enters retry");
			guideTurn(world, first, "DURING RETRY"); wakeModelRetries({ turn_id: first.turnId! }, "manual"); await world.waitForAgentsIdle();
			const calls = nimblingCalls(world, owner); expect(calls).toHaveLength(3);
			for (const text of ["BEFORE RETRY", "DURING RETRY"]) expect(calls[2]!.request.input.filter(item => item.text === text)).toHaveLength(1);
			expect(readTurnSteersSync(world.db, first.turnId!).find(row => row.steer_command_id === old.steer_command_id)!.application?.model_call_id).toBeTruthy(); world.assertSound();
		}, { script: call => call.turnRequest === 2 ? { events: [{ kind: "failed", error: { code: "provider_unavailable", message: "manual retry", retryable: true } }] } : { text: "ANSWER" }, contextOptions: { modelRuntimeConfig: { ...resolveDefaultProductModelRuntimeConfig(), providers: {}, retry: { policy: { base_delay_ms: 60_000, max_delay_ms: 60_000 } } } } });
	});
	for (const path of ["threshold", "budget", "provider"] as const) it(`${path}: real compaction keeps selected Guide and applies Guide accepted during its wait on the next work request`, async () => {
		const model = `nimbling-guide-compact-${path}`;
		await withRunningNimbling(model, "sidebar", async (world, owner, first, release) => {
			guideTurn(world, first, "GUIDE BEFORE COMPACTION");
			const compact = world.model.holdRequest(call => call.actorId === owner.actorId && call.request.input.some(item => item.provenance?.ref === "context-compaction-request"));
			try {
				// Real shell output creates history; only the provider and host limits are controlled.
				release(); const request = await compact.entered;
				guideTurn(world, request, "GUIDE DURING COMPACTION"); compact.release(); await world.waitForAgentsIdle();
				const calls = nimblingCalls(world, owner), work = calls.filter(call => !call.request.input.some(item => item.provenance?.ref === "context-compaction-request"));
				expect(work.at(-1)!.request.input.filter(item => item.text === "GUIDE DURING COMPACTION")).toHaveLength(1);
				expect(readTurnSteersSync(world.db, first.turnId!).map(row => row.status)).toEqual(["applied", "applied"]);
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: 2 }); world.assertSound();
			} finally { compact.release(); }
		}, { script: call => {
			if (call.request.input.some(item => item.provenance?.ref === "context-compaction-request")) return { text: "CHECKPOINT BEFORE THE LATER GUIDE" };
			if (call.turnRequest === 2 && path !== "provider") {
				const window = path === "budget" ? estimateModelRequestInputTokens(buildContextCompactionRequestFrom(call.request)) + 128 + 256 : 100_000;
				applyHostModelLimits({ [model]: { context_window: window, usable_percent: 100, max_output_tokens: 128, compact_percent: path === "threshold" ? 2 : 99 } });
			}
			if (call.turnRequest <= 2) return { tools: [{ tool_call_id: `seed_${call.turnRequest}`, tool_id: "tool:shell.exec", arguments_json: { command: "printf 'NIMBLING-COMPACT-%08000d' 42 > history-seed.txt && dd if=history-seed.txt bs=16384 2>/dev/null" } }] };
			if (path === "provider" && call.turnRequest === 3) return { fail: { code: "provider_context_length", message: "Compact the actual Nimbling request" } };
			return { text: "DONE AFTER CHECKPOINT" };
		} });
	});
	it("a model context budget failure retains the original Guide for retarget instead of silently dropping it", async () => {
		const model = "nimbling-guide-budget-failure";
		await withRunningNimbling(model, "sidebar", async (world, owner, first, release) => {
			guideTurn(world, first, "GUIDE TOO LARGE ".repeat(1000));
			applyHostModelLimits({ [model]: { context_window: 512, usable_percent: 100, max_output_tokens: 128, compact_percent: 99 } });
			release(); await world.waitForAgentsIdle();
			expect((await world.turns(owner.conversationId))[0]!.status).toBe("failed");
			expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("needs_retarget");
			expect(nimblingCalls(world, owner)).toHaveLength(1); world.assertSound();
		});
	});
	it("a Nimbling below a node ancestor remains ineligible for direct Guide", async () => {
		await withAsyncKeepWorld({ tag: "nimbling-node-guide-refused", script: call => call.request.provenance.node_run_id && call.turnRequest === 1
			? { tools: [{ tool_call_id: "node_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "NODE CHILD", target: { kind: "new" } } }] }
			: call.request.provenance.node_run_id ? { tools: [{ tool_call_id: "done", tool_id: "tool:ai_node.complete", arguments_json: { text: "DONE" } }] } : { text: "CHILD DONE" } }, async world => {
			const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").aiNode("node", { context_mode: "fresh", initial_prompt: "DELEGATE" }).end("end").edge("in", "start", "node").edge("out", "node", "end").build());
			const child = world.model.holdRequest(call => call.actorId !== "actor_captain" && !call.request.provenance.node_run_id);
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "nimbling-node-run", requestedBy: { actorId: "actor_captain" } });
			const running = world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId! });
			try {
				const call = await child.entered;
				const response = postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: call.request.provenance.conversation_id! }, { client_command_id: "node-no-guide", payload: { expected_turn_id: call.turnId, message_text: "REFUSED", requested_by: { actor_id: "actor_captain" } } });
				expect(response.body.status).toBe("failed"); expect(readTurnSteersSync(world.db, call.turnId!)).toEqual([]);
			} finally { child.release(); await running; }
		});
	});
	it("delegated Teammate turn defaults to Guide via POST /agent-messages (guide_delegation + command_result) before its next model request", async () => {
		let spawned = false;
		await withAsyncKeepWorld({
			tag: "delegated-teammate-default-guide",
			teammates: [steerTeammate()],
			script: (call) => {
				if (call.actorId === "actor_captain") {
					if (!spawned) {
						spawned = true;
						return {
							tools: [{
								tool_call_id: "spawn_tm",
								tool_id: "tool:agent.spawn",
								arguments_json: { prompt: "DELEGATED TEAMMATE WORK", mode: "foreground", target: { kind: "teammate", teammate_id: STEER_TEAMMATE } },
							}],
						};
					}
					return { text: "CAPTAIN RECEIVED GUIDED TEAMMATE RESULT" };
				}
				if (call.turnRequest === 1) {
					return { tools: [{ tool_call_id: "step_1", tool_id: "tool:shell.exec", arguments_json: { command: "echo delegated-step" } }] };
				}
				return { text: "TEAMMATE DONE AFTER DELEGATED GUIDE" };
			},
		}, async (world) => {
			const held = world.model.holdRequest((call) => call.actorId !== "actor_captain");
			const parent = world.sendCaptain("Delegate to reviewer");
			try {
				const first = await held.entered;
				const conversationId = first.request.provenance.conversation_id!;
				const post = await handleAppServerHttpMutationRequest(world.context, {
					method: "POST",
					path: `/sessions/${world.context.sessionId}/conversations/${conversationId}/agent-messages`,
					body: JSON.stringify({
						client_command_id: "delegated-tm-guide-1",
						payload: {
							input_content: { parts: [{ type: "text", text: "GUIDANCE FOR DELEGATED TEAMMATE" }] },
							command_result: true,
							guide_delegation: true,
							expected_turn_id: first.turnId,
						},
					}),
				});
				expect(post.statusCode).toBe(200);
				const body = JSON.parse(post.body);
				expect(body).toMatchObject({ status: "accepted", command_type: "turn.steer" });
				expect(typeof body.command_id).toBe("string");
				// Retrying the same client_command_id against a different expected_turn_id reports conflict.
				const mismatchedRetry = await handleAppServerHttpMutationRequest(world.context, {
					method: "POST",
					path: `/sessions/${world.context.sessionId}/conversations/${conversationId}/agent-messages`,
					body: JSON.stringify({
						client_command_id: "delegated-tm-guide-1",
						payload: {
							input_content: { parts: [{ type: "text", text: "GUIDANCE FOR DELEGATED TEAMMATE" }] },
							command_result: true,
							guide_delegation: true,
							expected_turn_id: "turn_other_delegation",
						},
					}),
				});
				expect(mismatchedRetry.statusCode).toBe(409);
				expect(JSON.parse(mismatchedRetry.body)).toMatchObject({ status: "command_conflict" });
				// Missing expected_turn_id is rejected with 400; stale expected_turn_id is rejected with 409 delegation_target_stale.
				const missingTurn = await handleAppServerHttpMutationRequest(world.context, {
					method: "POST",
					path: `/sessions/${world.context.sessionId}/conversations/${conversationId}/agent-messages`,
					body: JSON.stringify({
						client_command_id: "delegated-tm-guide-missing-turn",
						payload: {
							input_content: { parts: [{ type: "text", text: "MISSING TURN" }] },
							command_result: true,
							guide_delegation: true,
						},
					}),
				});
				expect(missingTurn.statusCode).toBe(400);
				expect(JSON.parse(missingTurn.body)).toMatchObject({ code: "expected_turn_id_required" });
				const staleTurn = await handleAppServerHttpMutationRequest(world.context, {
					method: "POST",
					path: `/sessions/${world.context.sessionId}/conversations/${conversationId}/agent-messages`,
					body: JSON.stringify({
						client_command_id: "delegated-tm-guide-stale-turn",
						payload: {
							input_content: { parts: [{ type: "text", text: "STALE TURN GUIDANCE" }] },
							command_result: true,
							guide_delegation: true,
							expected_turn_id: "turn_previous_task_ended",
						},
					}),
				});
				expect(staleTurn.statusCode).toBe(409);
				expect(JSON.parse(staleTurn.body)).toMatchObject({
					status: "failed",
					error: { code: "delegation_target_stale" },
				});
				const receipt = await handleAppServerHttpReadRequest(world.context, {
					method: "GET",
					path: `/sessions/${world.context.sessionId}/commands/by-client/delegated-tm-guide-1?conversation_id=${encodeURIComponent(conversationId)}`,
				});
				expect(receipt.statusCode).toBe(200);
				expect(JSON.parse(receipt.body)).toMatchObject({
					status: "found",
					command: { command_id: body.command_id, command_type: "turn.steer", target: { conversation_id: conversationId } },
				});
				held.release();
				await parent;
				await world.waitForAgentsIdle();
				const tmCalls = world.model.requests.filter((call) => call.actorId === first.actorId);
				expect(tmCalls).toHaveLength(2);
				expect(tmCalls[1]!.request.input.some((item) => item.text === "GUIDANCE FOR DELEGATED TEAMMATE")).toBe(true);
				expect(readTurnSteersSync(world.db, first.turnId!).map((row) => row.status)).toEqual(["applied"]);
				world.assertSound();
			} finally {
				held.release();
			}
		});
	});
	it("delegated foreground Nimbling defaults to Guide via POST /agent-messages (guide_delegation + command_result), whereas normal sidebar Nimbling still defaults to Queue", async () => {
		await withRunningNimbling("delegated-fg-default-guide", "foreground", async (world, owner, first, release) => {
			const post = await handleAppServerHttpMutationRequest(world.context, {
				method: "POST",
				path: `/sessions/${world.context.sessionId}/conversations/${owner.conversationId}/agent-messages`,
				body: JSON.stringify({
					client_command_id: "delegated-fg-guide-1",
					payload: {
						input_content: { parts: [{ type: "text", text: "GUIDE DELEGATED NIMBLING" }] },
						command_result: true,
						guide_delegation: true,
						expected_turn_id: first.turnId,
					},
				}),
			});
			expect(post.statusCode).toBe(200);
			const body = JSON.parse(post.body);
			expect(body).toMatchObject({ status: "accepted", command_type: "turn.steer" });
			release();
			await world.waitForAgentsIdle();
			const calls = nimblingCalls(world, owner);
			expect(calls).toHaveLength(2);
			expect(calls[1]!.request.input.some((item) => item.text === "GUIDE DELEGATED NIMBLING")).toBe(true);
			expect(readTurnSteersSync(world.db, first.turnId!).map((row) => row.status)).toEqual(["applied"]);
			world.assertSound();
		}, {
			script: (call) =>
				call.turnRequest === 1
					? { tools: [{ tool_call_id: "fg_tool", tool_id: "tool:shell.exec", arguments_json: { command: "echo fg-step" } }] }
					: { text: "DELEGATED NIMBLING DONE" },
		});

		await withRunningNimbling("sidebar-nimbling-still-queues", "sidebar", async (world, owner, first, release) => {
			const post = await handleAppServerHttpMutationRequest(world.context, {
				method: "POST",
				path: `/sessions/${world.context.sessionId}/conversations/${owner.conversationId}/agent-messages`,
				body: JSON.stringify({
					client_command_id: "sidebar-queue-1",
					payload: {
						input_content: { parts: [{ type: "text", text: "NEXT TURN FOR SIDEBAR NIMBLING" }] },
						command_result: true,
					},
				}),
			});
			expect(post.statusCode).toBe(200);
			const body = JSON.parse(post.body);
			expect(body).toMatchObject({ status: "accepted", command_type: "ainode.send_message" });
			expect(typeof body.command_id).toBe("string");
			expect(readTurnSteersSync(world.db, first.turnId!)).toEqual([]);
			release();
			await world.waitForAgentsIdle();
			const turns = await world.turns(owner.conversationId);
			expect(turns).toHaveLength(2);
			const calls = nimblingCalls(world, owner);
			expect(calls.some((call) => call.turnId !== first.turnId && call.request.input.some((item) => item.text === "NEXT TURN FOR SIDEBAR NIMBLING"))).toBe(true);
			world.assertSound();
		}, {
			script: (call) =>
				call.turnRequest === 1 && call.turnId
					? { text: `SIDEBAR REPLY ${call.turnId}` }
					: { text: "SIDEBAR NEXT" },
		});
	});
});
