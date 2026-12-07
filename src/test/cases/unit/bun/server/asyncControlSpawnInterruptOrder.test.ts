import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { interruptConversationCommand } from "../../../../../server";
import { readBackgroundNoticeFactsSync, readConversationInterruptNoticeFactsSync } from "../../../../../storage";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { keepRequestText, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { heldQueuePage, withInterruptHeldNotice } from "../../../../support/fixtures/server/interruptHeldNotice.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

// REFACTOR-ASYNC-20261113 / WP22 / I-1. Only provider replies are scripted. The actual child shell returns after Interrupt,
// so runtime transitions move ready_event_seq across the boundary without changing when the spawn was established.
describe("Interrupt orders background Nimblings by dispatch, not their latest ready transition", () => {
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: an old Nimbling becoming ready after Interrupt stays queued until the user's message, which names background agents`, async () => {
		let ownerActor = "";
		let launched = false;
		const marker = "CHILD_RESULT_AFTER_INTERRUPT";
		await withAsyncKeepWorld({ tag: `spawn-interrupt-order-${receiver}`, teammates: [teammateDefinition("reviewer", "Reviewer")], script: call => {
			if (call.actorId === ownerActor) {
				if (!launched) {
					launched = true;
					return { tools: [{ tool_call_id: "old_spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Run the child shell, then report", mode: "background" } }] };
				}
				return { text: "OWNER_ACK" };
			}
			return call.turnRequest === 1 ? { tools: [{ tool_call_id: "child_shell", tool_id: "tool:shell.exec", arguments_json: {
				command: "touch child-started; while [ ! -f child-release ]; do sleep 0.02; done; printf CHILD_SHELL_DONE", mode: "foreground",
			} }] } : { text: marker };
		} }, async world => {
			const owner = receiver === "captain" ? { actorId: "actor_captain", conversationId: "conversation_captain" } : world.teammates.get("reviewer")!;
			ownerActor = owner.actorId;
			const held = world.model.holdRequest(call => call.actorId === ownerActor && call.turnRequest === 2);
			try {
				const sent = receiver === "captain" ? world.sendCaptain("Start background work and keep working") : world.sendTeammate("reviewer", "Start background work and keep working");
				const active = await held.entered;
				await waitUntil(() => existsSync(join(world.db.session.project_root, "child-started")), "the real child shell is waiting");
				const child = world.db.sqlite.prepare(`SELECT spawn.agent_spawn_id, child.turn_id, child.ready_event_seq, started.event_seq AS dispatched
					FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
					JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'`).get() as {
					agent_spawn_id: string; turn_id: string; ready_event_seq: number; dispatched: number;
				};
				expect(await interruptConversationCommand(world.context, { conversationId: owner.conversationId, clientCommandId: "interrupt_parent",
					expectedTurnId: active.turnId!, requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
				const interrupt = readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)[0]!;
				expect(child.dispatched).toBeLessThan(interrupt.event_seq);
				expect(child.ready_event_seq).toBeLessThan(interrupt.event_seq);
				held.release();
				await sent;
				writeFileSync(join(world.db.session.project_root, "child-release"), "go");
				await waitUntil(() => !!world.db.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id=? AND status='completed'").get(child.turn_id), "the child completes after the shell really returns");
				await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				const ready = world.db.sqlite.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?").get(child.turn_id) as { ready_event_seq: number };
				expect(ready.ready_event_seq).toBeGreaterThan(interrupt.event_seq);
				expect.soft((await world.turns(owner.conversationId)).map(turn => turn.status)).toEqual(["interrupted"]);
				expect.soft(world.model.requests.filter(call => call.actorId === ownerActor)).toHaveLength(2);
				expect.soft(readBackgroundNoticeFactsSync(world.db).find(fact => fact.source_id === child.agent_spawn_id)).toMatchObject({
					state: "queued", reasons: expect.arrayContaining([expect.objectContaining({ kind: "interrupt", command_id: interrupt.command_id })]),
				});
				const opening = receiver === "captain" ? world.sendCaptain("USER_OPENS_AFTER_CHILD") : world.sendTeammate("reviewer", "USER_OPENS_AFTER_CHILD");
				await opening; await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				const later = world.model.requests.filter(call => call.actorId === ownerActor && call.index > active.index);
				expect.soft(later[0]!.request.input.some(item => item.text.includes("USER_OPENS_AFTER_CHILD"))).toBe(true);
				const report = later.find(call => call.request.input.some(item => item.text.includes("USER_OPENS_AFTER_CHILD")))!
					.request.input.filter(item => item.provenance?.ref === interrupt.command_id);
				expect.soft(report).toHaveLength(1);
				expect.soft(report[0]?.text).toContain("Interrupt did not stop the background agents that Turn had started.");
				const notices = world.db.sqlite.prepare(`SELECT delivery_id FROM agent_spawn_deliveries
					WHERE agent_spawn_id=? ORDER BY delivery_id`).all(child.agent_spawn_id);
				expect(notices).toHaveLength(1);
				expect(later.some(call => call.request.input.some(item => item.text.includes(marker)))).toBe(true);
				world.assertSound();
			} finally {
				held.release();
				writeFileSync(join(world.db.session.project_root, "child-release"), "go");
			}
		});
	}, testTime(30_000));

	it("a Teammate's new Nimbling dispatched after Interrupt is delivered without releasing the older notice", async () => {
		let actorId = "", assigned = false, launched = false;
		await withInterruptHeldNotice({ reply: call => {
			if (call.actorId === "actor_captain" && !assigned) {
				assigned = true;
				return { tools: [{ tool_call_id: "post_interrupt_task", tool_id: "tool:agent.spawn", arguments_json: {
					prompt: "Start a NEW_CHILD_AFTER_INTERRUPT", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" },
				} }] };
			}
			if (call.actorId === actorId && keepRequestText(call).includes("NEW_CHILD_AFTER_INTERRUPT") && !launched) {
				launched = true;
				return { tools: [{ tool_call_id: "new_spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "New child", mode: "background" } }] };
			}
			if (call.actorId !== actorId && call.actorId !== "actor_captain") return { text: "NEW_NIMBLING_FINISHED" };
		} }, async ({ world, owner }) => {
			actorId = owner.actorId;
			const interrupt = readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)[0]!;
			await world.sendCaptain("Give reviewer a new task");
			await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			const child = world.db.sqlite.prepare(`SELECT spawn.agent_spawn_id, started.event_seq FROM agent_spawns spawn
				JOIN turns child ON child.turn_id=spawn.child_turn_id JOIN actors actor ON actor.actor_id=child.actor_id
				JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'
				WHERE actor.actor_kind='nimbling'`).get() as { agent_spawn_id: string; event_seq: number };
			expect(child.event_seq).toBeGreaterThan(interrupt.event_seq);
			expect(world.model.requests.filter(call => call.actorId === actorId).some(call => call.request.input.some(item =>
				item.text.includes("[Runtime notice, not a user message]") && item.text.includes("NEW_NIMBLING_FINISHED")))).toBe(true);
			expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([interrupt]);
			expect(heldQueuePage(world, owner.conversationId).pending_count).toBe(1);
			world.assertSound();
		});
	}, testTime(30_000));
});
