import { describe, expect, it } from "vitest";
import { postConversationPauseRoute, postSessionStopRoute } from "../../../../../server";
import { postTurnSteerRoute } from "../../../../../server/conversations/steerCommandHandlers";
import { readSteerTargetSync, readTurnSteersSync } from "../../../../../storage/conversations/turnSteerState";
import { readTeammateNoticeTurnBudgetSync, readConversationInterruptNoticeFactsSync } from "../../../../../storage";
import { submitTurnSteerActionCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import { heldQueueControl, heldSessionControl, withInterruptHeldNotice } from "../../../../support/fixtures/server/interruptHeldNotice.support";
import { teammateOwner, teammateQueue, guideTeammate, guideQueuedTeammate, STEER_TEAMMATE, steerTeammate, withRunningSteerTeammate } from "../../../../support/fixtures/server/agentTurnSteer.support";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import type { JsonValue } from "../../../../../core";
import { createGraphFixtureBuilder } from "../../../../support";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";

describe("Graph-external Teammate Guide admission and controls", () => {
	it("rejects a grandchild Teammate whose node ancestor is above its immediate Teammate parent", async () => {
		let reviewerId = "";
		await withAsyncKeepWorld({ tag: "guide-recursive-node", teammates: [steerTeammate(), { ...steerTeammate(), id: "leaf", name: "Leaf" }], script: call => {
			if (call.request.provenance.node_run_id && call.turnRequest === 1) return { tools: [{ tool_call_id: "review", tool_id: "tool:agent.spawn", arguments_json: { prompt: "REVIEW", target: { kind: "teammate", teammate_id: STEER_TEAMMATE } } }] };
			if (call.actorId === reviewerId && call.turnRequest === 1) return { tools: [{ tool_call_id: "leaf", tool_id: "tool:agent.spawn", arguments_json: { prompt: "LEAF", target: { kind: "teammate", teammate_id: "leaf" } } }] };
			if (call.request.provenance.node_run_id) return { tools: [{ tool_call_id: "complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "DONE" } }] };
			return { text: "DONE" };
		} }, async world => {
			reviewerId = teammateOwner(world).actorId;
			const saved = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: STEER_TEAMMATE }, { teammateId: "leaf" }] } }).start("start")
				.aiNode("node", { context_mode: "fresh", initial_prompt: "DELEGATE" }).end("end").edge("in", "start", "node").edge("out", "node", "end").build());
			const held = world.model.holdRequest(call => call.actorId === world.teammates.get("leaf")!.actorId);
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "node-run", requestedBy: { actorId: "actor_captain" } });
			const running = world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId! });
			try {
				const leaf = await held.entered;
				expect(readSteerTargetSync(world.db, leaf.request.provenance.conversation_id!, leaf.turnId!)).toBeNull();
				const result = postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: leaf.request.provenance.conversation_id! }, { client_command_id: "node-no-guide", payload: { expected_turn_id: leaf.turnId, message_text: "REFUSED", requested_by: { actor_id: "actor_captain" } } });
				expect(result.body.status).toBe("failed");
			} finally { held.release(); await running; }
		});
	});

	it("orders a real automatic reminder notice before Guide once, without resetting automatic-turn credit", async () => {
		let first = true;
		await withAsyncKeepWorld({ tag: "teammate-guide-notice", teammates: [steerTeammate()], script: () => {
			if (first) { first = false; return { tools: [{ tool_call_id: "reminder", tool_id: "tool:captain.reminder_set", arguments_json: { note: "AUTOMATIC NOTICE", delay_seconds: 60 } }] }; }
			return { text: "ACK" };
		} }, async world => {
			await world.sendTeammate(STEER_TEAMMATE, "SET REMINDER"); await world.waitForAgentsIdle();
			const held = world.model.holdRequest(call => call.actorId === teammateOwner(world).actorId);
			try {
				world.clock.advanceBy(120_000); checkCaptainReminders(world.context);
				const automatic = await held.entered;
				const before = readTeammateNoticeTurnBudgetSync(world.db, teammateOwner(world).conversationId);
				expect(before.used).toBeGreaterThan(0);
				guideTeammate(world, automatic, "GUIDE AUTOMATIC NOTICE"); held.release(); await world.waitForAgentsIdle();
				expect(readTeammateNoticeTurnBudgetSync(world.db, teammateOwner(world).conversationId)).toEqual(before);
				const input = world.model.requests.at(-1)!.request.input;
				const notice = input.findIndex(item => item.text.includes("AUTOMATIC NOTICE"));
				expect(notice).toBeGreaterThan(-1);
				expect(notice).toBeLessThan(input.findIndex(item => item.text === "GUIDE AUTOMATIC NOTICE"));
				expect(input.filter(item => !item.tool_result && item.text.includes("AUTOMATIC NOTICE") && item.text !== "GUIDE AUTOMATIC NOTICE")).toHaveLength(1);
			} finally { held.release(); }
		});
	});
	it("guides the started T1 while T2 is queued; stale Guide leaves its queue input intact", async () => {
		await withRunningSteerTeammate("teammate-guide-queue", async (world, first, release) => {
			await world.sendTeammate(STEER_TEAMMATE, "QUEUED CORRECTION", "queue-correction");
			const queue = teammateQueue(world);
			expect(queue.guide_target).toMatchObject({ available: true, kind: "agent", expected_turn_id: first.turnId });
			const queued = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id='queue-correction'").get() as { command_id: string };
			expect(guideQueuedTeammate(world, queued.command_id, first.turnId!).body.status).toBe("accepted");
			release(); await world.waitForAgentsIdle();
			expect(world.model.requests).toHaveLength(2);
			expect(world.model.requests[1]!.turnId).toBe(first.turnId);
			expect(world.model.requests[1]!.request.input.filter(item => item.text === "QUEUED CORRECTION")).toHaveLength(1);
			await heldQueueControl(world, teammateOwner(world).conversationId, "hold");
			await world.sendTeammate(STEER_TEAMMATE, "KEEP STALE INPUT", "stale-input");
			const stale = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id='stale-input'").get() as { command_id: string };
			const result = guideQueuedTeammate(world, stale.command_id, first.turnId!);
			expect(JSON.stringify(result)).toContain("steer_target_stale");
			expect(world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(stale.command_id)).toEqual({ status: "queued" });
		});
	});

	it.each(["interrupt", "stop", "kill", "pause"] as const)("keeps Guide ownership through %s and never lets a late answer resurrect it", async action => {
		await withRunningSteerTeammate(`teammate-guide-${action}`, async (world, first, release) => {
			const guide = guideTeammate(world, first, "PENDING CONTROL GUIDE", "accepted-guide");
			if (action === "pause") {
				await heldSessionControl(world, "pause");
				expect(guideTeammate(world, first, "PENDING CONTROL GUIDE", "accepted-guide").steer_command_id).toBe(guide.steer_command_id);
				const refused = postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: teammateOwner(world).conversationId }, {
					client_command_id: "paused-new-guide", payload: { expected_turn_id: first.turnId, message_text: "REFUSE WHILE PAUSED", requested_by: { actor_id: "actor_captain" } },
				});
				expect(refused.body.status).toBe("failed");
				release();
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("pending");
				await heldSessionControl(world, "continue"); await world.waitForAgentsIdle();
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("applied");
			} else {
				if (action === "interrupt") expect((await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: teammateOwner(world).conversationId }, {
					client_command_id: "interrupt", payload: { expected_turn_id: first.turnId, requested_by: { actor_id: "actor_captain" } },
				})).body.status).toBe("completed");
				else await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action }, action === "kill" ? killBody(world.ids.next("kill")) : {
					client_command_id: "stop", payload: { requested_by: { actor_id: "actor_captain" } },
				});
				release(); await world.waitForAgentsIdle();
				expect(world.model.requests).toHaveLength(1);
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("needs_retarget");
				await heldQueueControl(world, teammateOwner(world).conversationId, "hold");
				const retarget = { command_type: "steer.retarget_as_queue" as const, client_command_id: "retarget", conversation_id: teammateOwner(world).conversationId, steer_command_id: guide.steer_command_id, now: world.now() };
				const sent = submitTurnSteerActionCommand(world.db, retarget);
				expect(sent.kind).toBe("accepted");
				if (sent.kind !== "accepted") throw new Error("No retarget");
				expect(sent.command.input_item_id).toBe(guide.input_item_id);
				expect(submitTurnSteerActionCommand(world.db, retarget).kind).toBe("idempotent");
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("retargeted");
				await world.sendTeammate(STEER_TEAMMATE, "LATER QUEUED INPUT", "later-input");
				await world.context.agentRuntime!.drainReadyTurns();
				expect(world.model.requests).toHaveLength(1);
				await heldQueueControl(world, teammateOwner(world).conversationId, "release"); await world.waitForAgentsIdle();
				expect(world.model.requests).toHaveLength(3);
				expect(world.model.requests[1]!.turnId).not.toBe(first.turnId);
				expect(world.model.requests[1]!.request.input.filter(item => item.provenance?.ref === guide.input_item_id && item.text === "PENDING CONTROL GUIDE")).toHaveLength(1);
				expect(world.model.requests[1]!.request.input.some(item => item.text === "LATER QUEUED INPUT")).toBe(false);
				expect(world.model.requests[2]!.request.input.some(item => item.text === "LATER QUEUED INPUT")).toBe(true);
			}
		});
	});

	it("allows a Captain-spawned Teammate or Nimbling Guide without Interrupt/Run now permission", async () => {
		for (const kind of ["teammate", "new"] as const) await withAsyncKeepWorld({ tag: `guide-owner-${kind}`, teammates: [steerTeammate()], script: call => call.actorId === "actor_captain" && call.turnRequest === 1
			? { tools: [{ tool_call_id: "spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD TASK", target: (kind === "teammate" ? { kind, teammate_id: STEER_TEAMMATE } : { kind }) as JsonValue } }] }
			: { text: "DONE" } }, async world => {
			const hold = world.model.holdRequest(call => call.actorId !== "actor_captain");
			const running = world.sendCaptain("SPAWN CHILD");
			try {
				const child = await hold.entered;
				const target = readSteerTargetSync(world.db, child.request.provenance.conversation_id!, child.turnId!);
				expect(target?.kind).toBe("agent");
				guideTeammate(world, child, "CHILD GUIDE");
				expect((await world.conversation(child.request.provenance.conversation_id!)).turn_interrupt?.available).toBe(false);
			} finally { hold.release(); await running; }
		});
	});

	it("does not clear Interrupt-held notices or reset 24-turn credit when Guide reaches an automatic task", async () => {
		let assigned = false;
		await withInterruptHeldNotice({ reply: call => {
			if (call.actorId === "actor_captain" && !assigned) { assigned = true; return { tools: [{ tool_call_id: "new_task", tool_id: "tool:agent.spawn", arguments_json: { prompt: "AUTOMATIC TASK", target: { kind: "teammate", teammate_id: STEER_TEAMMATE } } }] }; }
		} }, async ({ world, owner, marker, interruptedTurnId }) => {
			const oldNotices = world.db.sqlite.prepare(`SELECT reminder.reminder_id, delivery.notice_id, delivery.item_id, command.command_id
				FROM reminders reminder JOIN captain_runtime_notice_deliveries delivery ON delivery.notice_id='reminder_' || reminder.reminder_id
				JOIN commands command ON command.input_item_id=delivery.item_id
				WHERE reminder.created_turn_id=? AND reminder.note=?`).all(interruptedTurnId, marker) as Array<{ reminder_id: string; notice_id: string; item_id: string; command_id: string }>;
			expect(oldNotices).toHaveLength(1);
			const oldNotice = oldNotices[0]!;
			const held = world.model.holdRequest(call => call.actorId === owner.actorId);
			const running = world.sendCaptain("ASSIGN WITHOUT REOPENING");
			try {
				const current = await held.entered;
				const budget = readTeammateNoticeTurnBudgetSync(world.db, owner.conversationId);
				const guide = guideTeammate(world, current, "GUIDE IS NOT AN OPENING");
				held.release(); await running; await world.waitForAgentsIdle();
				await world.waitForCaptainIdle(); await world.context.agentRuntime!.drainReadyTurns(); await world.waitForAgentsIdle();
				const continuations = world.model.requests.filter(call => call.turnId === current.turnId && call.index > current.index);
				expect(continuations).toHaveLength(1);
				for (const call of continuations) {
					expect(call.request.input.filter(item => item.provenance?.ref === guide.input_item_id && item.text === "GUIDE IS NOT AN OPENING")).toHaveLength(1);
					// Original reminder_set arguments are legitimate history. Identify the delivered notice
					// by its exact Item, or by the runtime envelope naming this actual reminder source.
					const leaked = call.request.input.filter(item => item.provenance?.ref === oldNotice.item_id || item.provenance?.ref === oldNotice.notice_id
						|| item.text.includes("[Runtime notice, not a user message]") && item.text.includes(oldNotice.reminder_id) && item.text.includes(marker));
					expect(leaked, "actual continuation request must exclude the Interrupt-held notice").toEqual([]);
				}
				expect((await world.turns(owner.conversationId)).map(turn => ({ id: turn.turn_id, status: turn.status }))).toEqual([
					{ id: interruptedTurnId, status: "interrupted" }, { id: current.turnId, status: "completed" },
				]);
				expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toHaveLength(1);
				expect(world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(oldNotice.command_id)).toEqual({ status: "queued" });
				expect(readTeammateNoticeTurnBudgetSync(world.db, owner.conversationId)).toEqual(budget);
			} finally { held.release(); await running; }
		});
	});

	it("converts an explicit graph-external notice row to Guide without duplicate delivery", async () => {
		let assigned = false;
		await withInterruptHeldNotice({ reply: call => {
			if (call.actorId === "actor_captain" && !assigned) { assigned = true; return { tools: [{ tool_call_id: "task", tool_id: "tool:agent.spawn", arguments_json: { prompt: "NEW TASK", target: { kind: "teammate", teammate_id: STEER_TEAMMATE } } }] }; }
		} }, async ({ world, owner, marker }) => {
			const held = world.model.holdRequest(call => call.actorId === owner.actorId);
			const running = world.sendCaptain("ASSIGN FOR EXPLICIT NOTICE GUIDE");
			try {
				const call = await held.entered;
				const notice = teammateQueue(world).items.find(row => row.kind === "input");
				if (!notice || notice.kind !== "input") throw new Error("Expected an actual queued runtime notice");
				expect(guideQueuedTeammate(world, notice.command_id, call.turnId!).body.status).toBe("accepted");
				held.release(); await running; await world.waitForAgentsIdle();
				expect(world.model.requests.filter(request => request.actorId === owner.actorId).at(-1)!.request.input.filter(item => !item.tool_result && item.text.includes(marker))).toHaveLength(1);
				expect(teammateQueue(world).pending_count).toBe(0);
			} finally { held.release(); await running; }
		});
	});
});
