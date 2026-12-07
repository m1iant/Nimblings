import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { readQueuedApplicationBlock } from "../../../../../storage/commands/commandQueueApplicationPolicy";
import { readFlowRunAdmissionBlock } from "../../../../../storage/agents/teammateRunAdmission";
import { isConversationReopenNoticePendingSync } from "../../../../../storage/conversations/conversationReopenPolicy";
import { TEAMMATE_ASSIGNMENT_ORIGINS, teammateAssignment } from "../../../../support/fixtures/storage/interruptAssignment.support";
import { makeScene, makeLaterReminderScene, queueNotice, latestNoticeCommand, reopenScene, type NoticeScene } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { addTeammate, addTurn, finishTurn, startTool, finishTool, CAPTAIN_HANDLE } from "../../../../support/fixtures/storage/teammateIdleFixture";

// Independent expectations for admission's opening cross-cells. The complete thirteen-row opening
// contract remains in conversation-user-opening.test.ts; assignments never speak for their recipient.
function interrupt(scene: NoticeScene) {
	const { world, owner } = scene;
	const result = storage.submitCommand(world.db, { command_type: "conversation.interrupt", client_command_id: "interrupt",
		conversation_id: owner.conversationId, expected_turn_id: scene.caller, now: world.tick() });
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	const terminal = world.db.sqlite.prepare("SELECT event_seq FROM events WHERE subject_kind='turn' AND subject_id=? AND event_type='turn.terminal'")
		.get(scene.caller) as { event_seq: number };
	return { command_id: result.command.command_id, turn_id: scene.caller, event_seq: terminal.event_seq };
}
function userMessage(scene: NoticeScene) {
	const result = storage.submitCommand(scene.world.db, { command_type: scene.receiver === "captain" ? "captain.send_message" : "ainode.send_message",
		client_command_id: "real_user", conversation_id: scene.owner.conversationId, input: { text: "continue" }, now: scene.world.tick() });
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	return result.command;
}
function openByMessage(scene: NoticeScene, command: storage.CommandRecord, pending: ReturnType<typeof interrupt>) {
	const { world, owner } = scene;
	const applied = storage.applyQueuedCommand(world.db, command.command_id, { turn_id: "user_opening" }, world.tick());
	expect({ status: applied.status, turn: applied.applied_turn_id }).toEqual({ status: "applied", turn: "user_opening" });
	storage.startTurn(world.db, "user_opening", world.tick());
	finishTurn(world, "user_opening", owner.conversationId);
	const ready = world.db.sqlite.prepare("SELECT ready_event_seq FROM turns WHERE turn_id='user_opening'").get() as { ready_event_seq: number };
	expect(storage.readTurnInterruptOpeningFactsSync(world.db, "user_opening")).toEqual([{ opening_turn_id: "user_opening",
		opening_event_seq: ready.ready_event_seq, opening_kind: "message", interrupt_command_id: pending.command_id,
		interrupted_turn_id: pending.turn_id, interrupt_event_seq: pending.event_seq }]);
}
function expectBusy(scene: NoticeScene, queued: boolean) {
	const { world, owner } = scene, command = queued ? latestNoticeCommand(scene) : undefined;
	const kind = queued ? "queued_command" : "notice_owed";
	const state = queued ? "ainode.send_message" : scene.source === "background_shell" ? "shell_exit" : scene.source === "spawn" ? "agent_spawn" : "reminder";
	const object = command?.command_id ?? scene.id;
	const description = queued
		? `Command ${object} (ainode.send_message) is accepted and queued; no Turn has been made from it yet.`
		: scene.source === "reminder" ? `Reminder ${scene.id.slice("reminder_".length)} came due and its notice ${scene.id} has not been delivered yet.`
		: scene.source === "spawn" ? `Background agent round ${scene.id} ended (completed) and its result has not been delivered yet.`
		: `Background shell process process_shell ended and its exit notice ${scene.id} has not been delivered yet.`;
	const reason = { kind, object_id: object, conversation_id: owner.conversationId, state,
		...(queued ? { queue_scope: `conversation:${owner.conversationId}` } : {}), description };
	expect([...storage.readTeammateBusyReasonsSync(world.db, [owner.teammateId], { heldProcessRefs: new Set() })]).toEqual([[owner.teammateId, [reason]]]);
	const { description: ignoredDescription, ...coordinates } = reason;
	expect(readFlowRunAdmissionBlock(world.db, [owner.teammateId], { heldProcessRefs: new Set() })).toEqual({
		code: "flow_teammates_busy", blockers: [{ teammate_id: owner.teammateId, ...coordinates }],
		message: `The Run was not started: 1 Teammate this Graph binds is not idle (${owner.teammateId}). No FlowRun was created.\n`
			+ `- Teammate ${owner.teammateId} | ${kind} | ${object} | ${description} To clear it: wait for its result to be delivered, then Run again.\n`
			+ "Wait until they are idle or clear the listed objects, then Run again. To retry later without polling, set a reminder.",
	});
}
function expectIdle(scene: NoticeScene) {
	expect([...storage.readTeammateBusyReasonsSync(scene.world.db, [scene.owner.teammateId], { heldProcessRefs: new Set() })]).toEqual([]);
	expect(readFlowRunAdmissionBlock(scene.world.db, [scene.owner.teammateId], { heldProcessRefs: new Set() })).toBeUndefined();
}

describe("Interrupt-held work does not block Graph admission until the recipient speaks", () => {
	for (const source of ["background_shell", "spawn", "reminder"] as const) for (const queued of [false, true])
		for (const mode of ["foreground", "background"] as const) for (const origin of TEAMMATE_ASSIGNMENT_ORIGINS)
			it(`${source}/${queued ? "queued" : "owed"}/${mode}/${origin}: a sender's origin never opens its recipient`, async () => {
				const scene = await makeScene(source, "teammate"), { world, owner } = scene;
				const pending = interrupt(scene);
				scene.end(); if (queued) queueNotice(scene);
				expectIdle(scene); // Also guards the six held busy cells without any intervening assignment.
				const { task } = teammateAssignment(scene, mode, origin);
				expect(storage.readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([pending]);
				expect(storage.readTurnInterruptOpeningFactsSync(world.db, task)).toEqual([]);
				expectIdle(scene);
				if (queued) expect(readQueuedApplicationBlock(world.db, latestNoticeCommand(scene))).toEqual({ kind: "wait" });
				const other = addTeammate(world, "other");
				const otherMessage = storage.submitCommand(world.db, { command_type: "ainode.send_message", client_command_id: "other_user",
					conversation_id: other.conversationId, input: { text: "user speaks elsewhere" }, now: world.tick() });
				if (otherMessage.kind !== "accepted") throw new Error(JSON.stringify(otherMessage));
				const otherApplied = storage.applyQueuedCommand(world.db, otherMessage.command.command_id, { turn_id: "other_opening" }, world.tick());
				expect({ status: otherApplied.status, turn: otherApplied.applied_turn_id }).toEqual({ status: "applied", turn: "other_opening" });
				storage.startTurn(world.db, "other_opening", world.tick()); finishTurn(world, "other_opening", other.conversationId);
				expect(storage.readTurnInterruptOpeningFactsSync(world.db, "other_opening")).toEqual([]);
				expect(storage.readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([pending]);
				expectIdle(scene); // Every owed-source filter and the queued-command filter are conversation-local.
				const user = userMessage(scene);
				// The user's own queued message is busy work; the held result must still be absent.
				expect([...storage.readTeammateBusyReasonsSync(world.db, [owner.teammateId], { heldProcessRefs: new Set() })]).toEqual([[owner.teammateId, [{
					kind: "queued_command", object_id: user.command_id, conversation_id: owner.conversationId,
					queue_scope: `conversation:${owner.conversationId}`, state: "ainode.send_message",
					description: `Command ${user.command_id} (ainode.send_message) is accepted and queued; no Turn has been made from it yet.`,
				}]]]);
				openByMessage(scene, user, pending);
				expect(storage.readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([]);
				expectBusy(scene, queued);
				if (queued) expect(readQueuedApplicationBlock(world.db, latestNoticeCommand(scene))).toBeNull();
			});
});

describe("notice application rechecks Interrupt and host reopen at the actual queue boundary", () => {
	for (const source of ["background_shell", "spawn", "reminder"] as const)
		it(`${source}: after reopening, a completed Captain assignment leaves the queued notice blocking Run with user-opening advice`, async () => {
			const scene = await makeScene(source, "teammate"), { world, owner } = scene;
			storage.prepareSessionRuntimeStartup(world.db, world.tick());
			scene.end(); finishTurn(world, scene.caller, owner.conversationId); queueNotice(scene);
			const notice = latestNoticeCommand(scene);
			storage.beginSessionRuntimeClose(world.db, world.tick());
			storage.completeSessionRuntimeClose(world.db, world.tick());
			await reopenScene(scene); storage.prepareSessionRuntimeStartup(world.db, world.tick());
			const before = readFlowRunAdmissionBlock(world.db, [owner.teammateId], { heldProcessRefs: new Set() });
			expect(before?.blockers.map(reason => [reason.kind, reason.object_id])).toEqual([["queued_command", notice.command_id]]);
			const parent = addTurn(world, CAPTAIN_HANDLE, "captain_assignment");
			const tool = startTool(world, parent, "captain_assignment", "tool:agent.spawn", { prompt: "Check your work", mode: "background", target: { kind: "teammate", teammate_id: owner.teammateId } });
			const child = storage.spawnAgentChild(world.db, { agent_spawn_id: tool, child_actor_id: owner.actorId,
				child_turn_id: "captain_assigned_task", child_input_item_id: "captain_assigned_input", input: { task: "Check your work" }, mode: "background", created_at: world.tick() });
			expect(child.kind).toBe("spawned");
			storage.startTurn(world.db, "captain_assigned_task", world.tick());
			finishTurn(world, "captain_assigned_task", owner.conversationId);
			finishTool(world, tool); finishTurn(world, parent, CAPTAIN_HANDLE.conversationId);
			expect(isConversationReopenNoticePendingSync(world.db, owner.conversationId)).toBe(true);
			expect(readQueuedApplicationBlock(world.db, notice)).toEqual({ kind: "wait" });
			const after = readFlowRunAdmissionBlock(world.db, [owner.teammateId], { heldProcessRefs: new Set() });
			expect(after).toEqual(before);
			expect(after?.message).toContain("its results are delivered when the user messages this Teammate; a task from you does not deliver them. Ask the user, or use another Teammate");
		});
	for (const receiver of ["captain", "teammate"] as const)
		for (const source of receiver === "captain" ? ["background_shell", "spawn", "reminder", "flow"] as const : ["background_shell", "spawn", "reminder"] as const)
			for (const reopened of [false, true])
				it(`${receiver}/${source}/reopened=${reopened}: queued input waits; applied user input releases it`, async () => {
					const scene = await makeScene(source, receiver), { world, owner } = scene;
					if (reopened) storage.prepareSessionRuntimeStartup(world.db, world.tick());
					const pending = interrupt(scene);
					scene.end(); queueNotice(scene);
					const notice = latestNoticeCommand(scene);
					if (reopened) {
						storage.beginSessionRuntimeClose(world.db, world.tick());
						storage.completeSessionRuntimeClose(world.db, world.tick());
						await reopenScene(scene);
						storage.prepareSessionRuntimeStartup(world.db, world.tick());
					}
					const deliveries = () => world.db.sqlite.prepare("SELECT delivery_id,item_id FROM " + (source === "flow" ? "captain_flow_terminal_deliveries" : source === "spawn" ? "agent_spawn_deliveries" : "captain_runtime_notice_deliveries") + " ORDER BY delivery_id").all();
					const originalDeliveries = deliveries();
					const held = () => {
						expect(storage.readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([pending]);
						expect(isConversationReopenNoticePendingSync(world.db, owner.conversationId)).toBe(reopened);
						expect(readQueuedApplicationBlock(world.db, notice)).toEqual({ kind: "wait" });
						const result = storage.applyQueuedCommand(world.db, notice.command_id, { turn_id: "must_not_start" }, world.tick());
						expect({ status: result.status, turn: result.applied_turn_id }).toEqual({ status: "queued", turn: null });
						expect(world.db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_id='must_not_start'").all()).toEqual([]);
					};
					held();
					const user = userMessage(scene);
					expect(storage.readCommandQueueStateSync(world.db, `conversation:${owner.conversationId}`).ordered_command_ids)
						.toEqual([notice.command_id, user.command_id]);
					held();
					expect(readQueuedApplicationBlock(world.db, user)).toBeNull();
					expect(storage.readAutomaticConversationInputCommandIdSync(world.db, `conversation:${owner.conversationId}`)).toBe(user.command_id);
					openByMessage(scene, user, pending);
					expect(storage.readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([]);
					expect(isConversationReopenNoticePendingSync(world.db, owner.conversationId)).toBe(false);
					expect(readQueuedApplicationBlock(world.db, notice)).toBeNull();
					expect(storage.readAutomaticConversationInputCommandIdSync(world.db, `conversation:${owner.conversationId}`)).toBe(notice.command_id);
					expect(storage.readCommandByIdSync(world.db, notice.command_id)).toEqual(notice);
					expect(deliveries()).toEqual(originalDeliveries);
					const applied = storage.applyQueuedCommand(world.db, notice.command_id, { turn_id: "notice_after_opening" }, world.tick());
					expect({ status: applied.status, turn: applied.applied_turn_id }).toEqual({ status: "applied", turn: "notice_after_opening" });
					expect(deliveries()).toEqual(originalDeliveries);
				});
	it("a reminder created after Stop contributes its full busy refusal", async () => {
		const scene = await makeLaterReminderScene("teammate");
		expectBusy(scene, false);
	});
});
