import { describe, expect, it } from "vitest";
import { postSessionStopRoute } from "../../../../../server";
import { readConversationInterruptNoticeFactsSync, readTurnInterruptOpeningFactsSync } from "../../../../../storage";
import { heldQueueControl, heldQueuePage, heldSessionControl, withInterruptHeldNotice } from "../../../../support/fixtures/server/interruptHeldNotice.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

describe("behavior 6: controls and Captain assignments do not reopen a directly interrupted conversation", () => {
	for (const receiver of ["captain", "teammate"] as const) {
		it(`${receiver}: Queue Release and Session Continue leave the old notice held until an actual user input`, async () => {
			await withInterruptHeldNotice({ receiver }, async ({ world, owner }) => {
				const before = heldQueuePage(world, owner.conversationId).items.map(item => item.command_id);
				for (const control of ["queue", "session"] as const) {
					if (control === "queue") { await heldQueueControl(world, owner.conversationId, "hold"); await heldQueueControl(world, owner.conversationId, "release"); }
					else { await heldSessionControl(world, "pause"); await heldSessionControl(world, "continue"); }
					await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
					expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toHaveLength(1);
					expect((await world.turns(owner.conversationId)).map(turn => turn.status)).toEqual(["interrupted"]);
					expect(heldQueuePage(world, owner.conversationId).items.map(item => item.command_id)).toEqual(before);
				}
				if (receiver === "captain") await world.sendCaptain("USER_REOPENS_AFTER_CONTROLS");
				else await world.sendTeammate("reviewer", "USER_REOPENS_AFTER_CONTROLS");
				await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([]);
				world.assertSound();
			});
		});
		it(`${receiver}: an applied Session Stop and then nothing_to_stop preserve Interrupt independently of the summary hold`, async () => {
			await withInterruptHeldNotice({ receiver }, async ({ world, owner }) => {
				const stop = () => postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, {
					client_command_id: world.ids.next("stop"), payload: { requested_by: { actor_id: "actor_captain" } },
				});
				expect((await stop()).body.status).toBe("applied");
				expect((await stop()).body.status).toBe("nothing_to_stop");
				expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toHaveLength(1);
				expect((await world.turns(owner.conversationId)).map(turn => turn.status)).toEqual(["interrupted"]);
				expect(heldQueuePage(world, owner.conversationId).pending_count).toBe(0); // Stop folds/cancels; I itself does not.
				if (receiver === "captain") await world.sendCaptain("USER_REOPENS_AFTER_STOP");
				else await world.sendTeammate("reviewer", "USER_REOPENS_AFTER_STOP");
				await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([]);
				world.assertSound();
			});
		});
	}
	for (const mode of ["background", "foreground"] as const) it(`Captain's new ${mode} task actually runs but leaves the old notice held and assigns no opening explanation`, async () => {
		let assigned = false;
		await withInterruptHeldNotice({ reply: call => {
			if (call.actorId !== "actor_captain" || assigned) return;
			assigned = true;
			return { tools: [{
			tool_call_id: "new_task", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CAPTAIN_ASSIGNMENT_AFTER_INTERRUPT", mode,
				target: { kind: "teammate", teammate_id: "reviewer" } },
		}] };
		} }, async ({ world, owner }) => {
			const before = heldQueuePage(world, owner.conversationId).items.map(item => item.command_id);
			const interrupted = readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)[0]!;
			await world.sendCaptain("Give reviewer a task after Interrupt");
			await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			const tasks = world.db.sqlite.prepare(`SELECT child.turn_id,child.status FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
				WHERE child.conversation_id=? ORDER BY child.ready_event_seq`).all(owner.conversationId) as Array<{ turn_id: string; status: string }>;
			expect(tasks).toHaveLength(1); expect(tasks[0]!.status).toBe("completed");
			const taskRequests = world.model.requests.filter(call => call.turnId === tasks[0]!.turn_id);
			expect(taskRequests.length).toBeGreaterThan(0);
			expect.soft(taskRequests.every(call => !call.request.input.some(item => item.provenance?.ref === interrupted.command_id))).toBe(true);
			expect.soft(readTurnInterruptOpeningFactsSync(world.db, tasks[0]!.turn_id)).toEqual([]);
			expect.soft(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toHaveLength(1);
			expect.soft(heldQueuePage(world, owner.conversationId).items.map(item => item.command_id)).toEqual(before);
			expect.soft((await world.turns(owner.conversationId)).map(turn => turn.status)).toEqual(["interrupted", "completed"]);
			await world.sendTeammate("reviewer", "USER_OPENS_AFTER_CAPTAIN_TASK"); await world.waitForAgentsIdle();
			expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([]);
			const opening = (await world.turns(owner.conversationId)).find(turn => turn.input_item?.body.kind === "text" && turn.input_item.body.text.includes("USER_OPENS_AFTER_CAPTAIN_TASK"))!;
			expect(readTurnInterruptOpeningFactsSync(world.db, opening.turn_id)).toHaveLength(1);
			expect(world.model.requests.find(call => call.turnId === opening.turn_id)!.request.input.some(item => item.provenance?.ref === interrupted.command_id)).toBe(true);
			world.assertSound();
		});
	});
});

describe("behavior 8: a Teammate's task is not the user reopening the recipient", () => {
	for (const mode of ["foreground", "background"] as const) it(`${mode}: a user-started Teammate delegates real work, but only the user's message to the recipient supplies the first-opening explanation`, async () => {
		let assigned = false;
		await withInterruptHeldNotice({ extraTeammates: [teammateDefinition("planner", "Planner")], reply: call => {
			if (!call.request.input.some(item => JSON.stringify(item).includes("USER_TO_PLANNER")) || assigned) return;
			assigned = true;
			return { tools: [{ tool_call_id: "teammate_assignment", tool_id: "tool:agent.spawn", arguments_json: {
				prompt: "TEAMMATE_TASK_AFTER_INTERRUPT", mode, target: { kind: "teammate", teammate_id: "reviewer" },
			} }] };
		} }, async ({ world, owner, marker }) => {
			const before = heldQueuePage(world, owner.conversationId).items;
			const interrupted = readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)[0]!;
			await world.sendTeammate("planner", "USER_TO_PLANNER: ask reviewer for work");
			await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			const tasks = world.db.sqlite.prepare(`SELECT child.turn_id,child.status,parent.actor_id,parent.parent_turn_id
				FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
				JOIN turns parent ON parent.turn_id=child.parent_turn_id
				WHERE child.conversation_id=? ORDER BY child.ready_event_seq`).all(owner.conversationId) as Array<{
				turn_id: string; status: string; actor_id: string; parent_turn_id: string | null;
			}>;
			expect(tasks).toHaveLength(1);
			expect(tasks[0]).toMatchObject({ status: "completed", actor_id: world.teammates.get("planner")!.actorId, parent_turn_id: null });
			const requests = world.model.requests.filter(call => call.turnId === tasks[0]!.turn_id);
			expect(requests.length).toBeGreaterThan(0);
			expect.soft(requests.every(call => !call.request.input.some(item => item.provenance?.ref === interrupted.command_id))).toBe(true);
			// The old reminder_set arguments remain valid history; only an actual notice Item is held.
			const includesOldNotice = (call: typeof requests[number]) => call.request.input.some(item => item.text.includes("[Runtime notice, not a user message]") && item.text.includes(marker));
			expect.soft(requests.some(includesOldNotice)).toBe(false);
			expect.soft(readTurnInterruptOpeningFactsSync(world.db, tasks[0]!.turn_id)).toEqual([]);
			expect.soft(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([interrupted]);
			// The pending facts stay identical. The delegated Turn has ended, so there is nothing to
			// Interrupt in either mode; Send now still follows the newest Turn's owner, and a
			// foreground delegated Turn belongs to its caller, not to this direct conversation.
			const expected = before.map(item => {
				const capabilities = item.capabilities!;
				for (const action of ["interrupt", "run_now"] as const)
					expect(capabilities.actions[action]).toEqual({ available: false, reason: "interrupt_turn_unavailable" });
				const runNowReason = mode === "foreground" ? "interrupt_owner_unavailable" : "interrupt_turn_unavailable";
				return { ...item, capabilities: { ...capabilities, actions: { ...capabilities.actions,
					interrupt: { available: false, reason: "interrupt_turn_unavailable" },
					run_now: { available: false, reason: runNowReason },
				} } };
			});
			expect.soft(heldQueuePage(world, owner.conversationId).items).toEqual(expected);
			expect.soft((await world.turns(owner.conversationId)).map(turn => turn.status)).toEqual(["interrupted", "completed"]);
			await world.sendTeammate("reviewer", "USER_OPENS_AFTER_TEAMMATE_TASK");
			await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([]);
			const opening = (await world.turns(owner.conversationId)).find(turn => turn.input_item?.body.kind === "text" && turn.input_item.body.text.includes("USER_OPENS_AFTER_TEAMMATE_TASK"))!;
			expect(readTurnInterruptOpeningFactsSync(world.db, opening.turn_id)).toMatchObject([{ opening_kind: "message", interrupt_command_id: interrupted.command_id }]);
			expect(world.model.requests.filter(call => call.turnId === opening.turn_id).some(call => call.request.input.some(item => item.provenance?.ref === interrupted.command_id))).toBe(true);
			expect(world.model.requests.some(call => call.actorId === owner.actorId && includesOldNotice(call) && call.turnId !== tasks[0]!.turn_id)).toBe(true);
			expect(heldQueuePage(world, owner.conversationId).pending_count).toBe(0);
			world.assertSound();
		});
	});
});
