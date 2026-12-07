import { describe, expect, it, vi } from "vitest";
import {
	applyQueuedCommand, readCommandByIdSync, readCommandQueueStateSync, startTurn, submitCommand, readTeammateBusyReasonsSync,
	readAutomaticConversationInputCommandIdSync, readConversationInterruptNoticeFactsSync, readNoticeCommandInterruptBlockSync,
	deliverNoticeSourcesAsInputBatch, deliverRuntimeNoticeAsInput,
	startModelCall, completeModelCall,
	submitQueueManagementCommand,
	createGraphWithSnapshot, createFlowRun, markFlowRunRunning,
	readTurnInterruptOpeningFactsSync,
	readBackgroundNoticeFactsSync, deliverAgentSpawnNoticesIntoTurn,
	spawnAgentChild,
	readTeammateNoticeTurnBudgetSync,
	submitSessionStop,
} from "../../../../../storage";
import { captainScheduledReminderNoticeId, captainShellExitNoticeId } from "../../../../../core";
import { readQueuedApplicationBlock } from "../../../../../storage/sessions/runtimeAdmissionRules";
import { finishTurn, startTool, finishTool, startAsyncShell, endShell, spawnNotifyChild, endChild, addTeammate, addTurn, CAPTAIN_HANDLE } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { addNodeTurn } from "../../../../support/fixtures/storage/nodeTurnFixture";
import { scheduleReminderInTx, recordDueRemindersFiredSync } from "../../../../../storage/notices/reminderFactOwner";
import { submitQueueRunNowCommand } from "../../../../../storage/conversations/turnInterruptFactOwner";
import { interruptSettledTurnForRecovery } from "../../../../../storage/conversations/turnWriter";
import { checkAsyncInvariants } from "../../../../../storage/sessions/asyncInvariantCheck";
import { makeScene, finishCaller, latestNoticeCommand, queueNotice, reopenScene, type NoticeScene } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { readTurnInterruptOpening } from "../../../../../execution/control/turnInterruptOpening";
import { readLastRealInputSync } from "../../../../../storage/conversations/conversationInputBudget";
import { TEAMMATE_ASSIGNMENT_ORIGINS, teammateAssignment } from "../../../../support/fixtures/storage/interruptAssignment.support";
import { attachStopSummaryForTurn, isConversationDeferredSync } from "../../../../../storage/sessions/sessionStopFactOwner";

// Counterexamples disable only the two production gates. All source/command/Turn writes remain real;
// the independent checker must find the resulting wrong automatic start without calling this mocked rule.
const mutant = vi.hoisted(() => ({ release: false }));
vi.mock("../../../../../storage/conversations/conversationInterruptNoticePolicy", async (original) => {
	const actual = await original<typeof import("../../../../../storage/conversations/conversationInterruptNoticePolicy")>();
	return { ...actual, readNoticeCommandInterruptBlockSync: (...args: Parameters<typeof actual.readNoticeCommandInterruptBlockSync>) =>
		mutant.release ? undefined : actual.readNoticeCommandInterruptBlockSync(...args) };
});

describe("I-1: a child's later ready transition does not re-establish its spawn", () => {
	for (const receiver of ["captain", "teammate"] as const) for (const queued of [false, true]) {
		it(`${receiver}/${queued ? "queued" : "owed"}: inventory, busy and application use the original dispatch event`, async () => {
			const scene = await makeScene("spawn", receiver), { world, owner } = scene, db = world.db;
			const child = db.sqlite.prepare(`SELECT child.turn_id, child.conversation_id, child.ready_event_seq, started.event_seq AS dispatched
				FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
				JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'
				WHERE spawn.agent_spawn_id=?`).get(scene.id) as { turn_id: string; conversation_id: string; ready_event_seq: number; dispatched: number };
			startTurn(db, child.turn_id, world.tick());
			const tool = startTool(world, child.turn_id, "child_before_interrupt", "tool:file.read", { path: "README.md" });
			interrupt(scene);
			const boundary = readConversationInterruptNoticeFactsSync(db, owner.conversationId)[0]!;
			finishTool(world, tool); // The real dependency writer queues the child again, with a newer ready seq.
			finishTurn(world, child.turn_id, child.conversation_id);
			const latest = db.sqlite.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?").get(child.turn_id) as { ready_event_seq: number };
			expect(child.dispatched).toBeLessThan(boundary.event_seq);
			expect(child.ready_event_seq).toBeLessThan(boundary.event_seq);
			expect(latest.ready_event_seq).toBeGreaterThan(boundary.event_seq);
			if (queued) queueNotice(scene);
			expect(readBackgroundNoticeFactsSync(db).filter(fact => fact.source_id === scene.id)).toMatchObject([{
				state: queued ? "queued" : "owed", reasons: expect.arrayContaining([expect.objectContaining({ kind: "interrupt", command_id: boundary.command_id })]),
			}]);
			if (receiver === "teammate") {
				expect(readTeammateBusyReasonsSync(db, [owner.teammateId!], { heldProcessRefs: new Set() })).toEqual(new Map());
				if (!queued) teammateAssignment(scene, "background", "message", task => {
					// A real assigned task is not consent: even an explicit inline write cannot swallow this old result.
					expect(deliverAgentSpawnNoticesIntoTurn(db, { turn_id: task, notices: [{ agent_spawn_id: scene.id, text: "old child" }], at: world.tick() })).toEqual([]);
				});
			}
			if (queued) expect(block(scene, latestNoticeCommand(scene).command_id)).toEqual({ kind: "wait" });
			const message = userMessage(scene, "user_after_child_ready");
			expect(applyQueuedCommand(db, message.command_id, { turn_id: "user_after_child" }, world.tick()).status).toBe("applied");
			startTurn(db, "user_after_child", world.tick()); finishTurn(world, "user_after_child", owner.conversationId);
			if (queued) expect(block(scene, latestNoticeCommand(scene).command_id)).toBeNull();
			else expect(readBackgroundNoticeFactsSync(db).find(fact => fact.source_id === scene.id)?.reasons.some(reason => reason.kind === "interrupt")).toBe(false);
			expect(checkAsyncInvariants(db).violations).toEqual([]);
		});
	}
});

// WP22 behavior 4. Only real storage owners produce sources, interruptions, inputs and delivery facts.
// Captain dispatcher / wake wiring belongs to the runtime squad; this file exercises the real application transaction.
const sources = ["background_shell", "spawn", "reminder"] as const;
function interrupt(scene: NoticeScene, turn = scene.caller, id = "interrupt") {
	const result = submitCommand(scene.world.db, { command_type: "conversation.interrupt", client_command_id: id,
		conversation_id: scene.owner.conversationId, expected_turn_id: turn, now: scene.world.tick() });
	expect(result.kind, JSON.stringify(result)).toBe("accepted");
	return result;
}
function userMessage(scene: NoticeScene, id: string) {
	const result = submitCommand(scene.world.db, { command_type: scene.receiver === "captain" ? "captain.send_message" : "ainode.send_message",
		client_command_id: id, conversation_id: scene.owner.conversationId, input: { text: id }, now: scene.world.tick() });
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	return result.command;
}
const block = (scene: NoticeScene, id: string) => scene.world.db.transaction(tx => readQueuedApplicationBlock(tx, readCommandByIdSync(tx, id)!));
function captainTaskAfterInterrupt(scene: NoticeScene, mode: "foreground" | "background", work?: (turnId: string) => void) {
	const { world, owner } = scene;
	const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_assigns");
	const tool = startTool(world, captainTurn, "captain_task", "tool:agent.spawn", { prompt: "work without reopening", mode, target: { kind: "teammate", teammate_id: owner.teammateId } });
	const task = spawnAgentChild(world.db, { agent_spawn_id: tool, child_actor_id: owner.actorId,
		child_turn_id: "captain_assignment", child_input_item_id: "captain_assignment_input", input: { task: "Captain assignment" }, mode, created_at: world.tick() });
	if (task.kind !== "spawned") throw new Error(JSON.stringify(task));
	startTurn(world.db, task.child_turn_id, world.tick());
	work?.(task.child_turn_id);
	finishTurn(world, task.child_turn_id, owner.conversationId);
	finishTool(world, tool, { done: true }); finishTurn(world, captainTurn, CAPTAIN_HANDLE.conversationId);
	return task.child_turn_id;
}
function runNow(scene: NoticeScene, commandId: string) {
	const scope = `conversation:${scene.owner.conversationId}`;
	const result = submitQueueRunNowCommand(scene.world.db, { client_command_id: `run_${commandId}`, queue_scope: scope,
		target_command_id: commandId, expected_snapshot_event_seq: readCommandQueueStateSync(scene.world.db, scope).snapshot_event_seq,
		expected_turn_id: null, now: scene.world.tick() }, { runtimeAvailable: true });
	expect(result.kind, JSON.stringify(result)).toBe("accepted");
	const id = readCommandByIdSync(scene.world.db, commandId)?.applied_turn_id;
	if (!id) throw new Error(JSON.stringify(result));
	startTurn(scene.world.db, id, scene.world.tick());
	return id;
}

describe("user Interrupt holds automatic notice application until an actual input, without hiding the queue", () => {
	for (const mode of ["foreground", "background"] as const) it(`behavior 8/${mode}: the Teammate task still carries a full Stop summary without reopening Interrupt`, async () => {
		const scene = await makeScene("reminder", "teammate"), { world, owner } = scene;
		interrupt(scene); scene.end(); queueNotice(scene);
		const pending = readConversationInterruptNoticeFactsSync(world.db, owner.conversationId);
		expect(submitSessionStop(world.db, { kind: "stop", client_command_id: "stop_before_assignment", requested_by: { kind: "user" }, now: world.tick() }).kind).toBe("applied");
		expect(isConversationDeferredSync(world.db, owner.conversationId)).toBe(true);
		teammateAssignment(scene, mode, "message", task => {
			expect(attachStopSummaryForTurn(world.db, task, world.tick()).kind).toBe("attached");
			expect(isConversationDeferredSync(world.db, owner.conversationId)).toBe(false);
			expect(readTurnInterruptOpeningFactsSync(world.db, task)).toEqual([]);
		});
		expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual(pending);
		expect(isConversationDeferredSync(world.db, owner.conversationId)).toBe(false);
		expect(checkAsyncInvariants(world.db).violations).toEqual([]);
	});
	for (const source of sources) for (const queued of [false, true]) for (const mode of ["foreground", "background"] as const) for (const origin of TEAMMATE_ASSIGNMENT_ORIGINS) {
		it(`behavior 8/${source}/${queued ? "queued" : "owed"}/${mode}/${origin}: sender origin never consents for the recipient, without changing its budget`, async () => {
			const scene = await makeScene(source, "teammate"), { world, owner } = scene;
			interrupt(scene); scene.end(); if (queued) queueNotice(scene);
			const pending = readConversationInterruptNoticeFactsSync(world.db, owner.conversationId);
			const before = readCommandQueueStateSync(world.db, `conversation:${owner.conversationId}`);
			const { task } = teammateAssignment(scene, mode, origin);
			expect(readTurnInterruptOpeningFactsSync(world.db, task)).toEqual([]);
			expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual(pending);
			expect(readCommandQueueStateSync(world.db, `conversation:${owner.conversationId}`)).toEqual(before);
			if (queued) expect(block(scene, latestNoticeCommand(scene).command_id)).toEqual({ kind: "wait" });
			expect(readTeammateBusyReasonsSync(world.db, [owner.teammateId], { heldProcessRefs: new Set() }).get(owner.teammateId) ?? []).toEqual([]);
			const automatic = origin === "notice" || origin === "teammate-task";
			expect(readLastRealInputSync(world.db, owner.conversationId)?.turn_id).toBe(automatic ? scene.caller : task);
			expect(readTeammateNoticeTurnBudgetSync(world.db, owner.conversationId).used).toBe((automatic ? 1 : 0) + (queued ? 1 : 0));
			expect(checkAsyncInvariants(world.db).violations).toEqual([]);
		});
	}
	for (const mode of ["foreground", "background"] as const) it(`behavior 8/${mode}: an intervening user-started Teammate task cannot legalize an actual wrong notice start, even after a later message`, async () => {
		const scene = await makeScene("reminder", "teammate"), { world, owner } = scene;
		interrupt(scene); scene.end(); queueNotice(scene);
		teammateAssignment(scene, mode, "message");
		mutant.release = true;
		try { expect(applyQueuedCommand(world.db, latestNoticeCommand(scene).command_id, { turn_id: "bad_after_teammate_task" }, world.tick()).status).toBe("applied"); }
		finally { mutant.release = false; }
		startTurn(world.db, "bad_after_teammate_task", world.tick()); finishTurn(world, "bad_after_teammate_task", owner.conversationId);
		expect(checkAsyncInvariants(world.db).violations.map(finding => finding.code)).toEqual(["automatic_notice_started_after_user_interrupt"]);
		const message = userMessage(scene, "later_real_user");
		expect(applyQueuedCommand(world.db, message.command_id, { turn_id: "later_real_user" }, world.tick()).status).toBe("applied");
		expect(checkAsyncInvariants(world.db).violations.map(finding => finding.code)).toEqual(["automatic_notice_started_after_user_interrupt"]);
	});
	it("behavior 6: a held old reminder adds no notice-limit reason, but a newer owed source still does at 24 Turns", async () => {
		const scene = await makeScene("reminder", "teammate"), { world, owner } = scene;
		interrupt(scene);
		const shells: ReturnType<typeof startAsyncShell>[] = [];
		captainTaskAfterInterrupt(scene, "background", turn => {
			for (let n = 0; n < 24; n++) shells.push(startAsyncShell(world, turn, `new_source_${n}`));
		});
		let latest: ReturnType<typeof startAsyncShell> | undefined;
		for (const [index, shell] of shells.entries()) {
			endShell(world, shell.processRef);
			expect(deliverRuntimeNoticeAsInput(world.db, { notice_id: captainShellExitNoticeId(shell.toolInvocationId), conversation_id: owner.conversationId,
				render: () => "newer source", now: world.tick() }).kind).toBe("queued");
			const commandId = readCommandQueueStateSync(world.db, `conversation:${owner.conversationId}`).head_command_id!;
			const turnId = `new_notice_${index}`;
			expect(applyQueuedCommand(world.db, commandId, { turn_id: turnId }, world.tick()).status).toBe("applied");
			startTurn(world.db, turnId, world.tick());
			if (index === 23) {
				expect(readTeammateNoticeTurnBudgetSync(world.db, owner.conversationId)).toMatchObject({ used: 24, reached: true });
				scene.end();
				expect.soft(readTeammateBusyReasonsSync(world.db, [owner.teammateId!], { heldProcessRefs: new Set() }).get(owner.teammateId!)?.map(reason => reason.kind)).toEqual(["turn_running"]);
				latest = startAsyncShell(world, turnId, "new_at_limit");
			}
			finishTurn(world, turnId, owner.conversationId);
		}
		endShell(world, latest!.processRef);
		expect.soft(readTeammateBusyReasonsSync(world.db, [owner.teammateId!], { heldProcessRefs: new Set() }).get(owner.teammateId!)?.map(reason => [reason.kind, reason.object_id]))
			.toEqual([["notice_owed", captainShellExitNoticeId(latest!.toolInvocationId)], ["notice_turn_limit", owner.conversationId]]);
	});
	for (const mode of ["foreground", "background"] as const) it(`behavior 6: an applied Captain ${mode} task is not consent and cannot legalize a later automatic notice`, async () => {
		const scene = await makeScene("reminder", "teammate");
		interrupt(scene); scene.end(); queueNotice(scene);
		const notice = latestNoticeCommand(scene), task = captainTaskAfterInterrupt(scene, mode);
		expect.soft(readTurnInterruptOpeningFactsSync(scene.world.db, task)).toEqual([]);
		expect.soft(readConversationInterruptNoticeFactsSync(scene.world.db, scene.owner.conversationId)).toHaveLength(1);
		expect.soft(block(scene, notice.command_id)).toEqual({ kind: "wait" });
		// A worker-local bad gate lets a real queued command create a Turn. The independent oracle
		// must reject it even though a real Captain assignment intervened; a later user's message cannot excuse it.
		mutant.release = true;
		try { expect(applyQueuedCommand(scene.world.db, notice.command_id, { turn_id: "bad_after_captain_task" }, scene.world.tick()).status).toBe("applied"); }
		finally { mutant.release = false; }
		startTurn(scene.world.db, "bad_after_captain_task", scene.world.tick()); finishTurn(scene.world, "bad_after_captain_task", scene.owner.conversationId);
		expect(checkAsyncInvariants(scene.world.db).violations.map(finding => finding.code)).toEqual(["automatic_notice_started_after_user_interrupt"]);
	});
	it("first-opening facts exclude other conversations and same-Teammate node visits", async () => {
		const scene = await makeScene("reminder", "teammate");
		interrupt(scene);
		const other = addTeammate(scene.world, "other");
		const unrelated = addTurn(scene.world, other, "unrelated");
		const node = addNodeTurn(scene.world, scene.owner.teammateId);
		expect(node.teammate.conversationId).toBe(scene.owner.conversationId);
		expect(readTurnInterruptOpeningFactsSync(scene.world.db, unrelated)).toEqual([]);
		expect(readTurnInterruptOpeningFactsSync(scene.world.db, node.turnId)).toEqual([]);
		expect(readConversationInterruptNoticeFactsSync(scene.world.db, scene.owner.conversationId)).toHaveLength(1);
	});
	for (const receiver of ["captain", "teammate"] as const) for (const source of receiver === "captain" ? [...sources, "flow"] as const : sources) {
		it(`${receiver}/${source}: the queued result stays visible; a message skips it, opens the conversation and then it can run`, async () => {
			const scene = await makeScene(source, receiver);
			interrupt(scene);
			scene.end();
			// DONE-3-6: the retained I-held source is visible in the queue, but is not busy work.
			if (receiver === "teammate") expect(readTeammateBusyReasonsSync(scene.world.db, [scene.owner.teammateId], { heldProcessRefs: new Set() }).get(scene.owner.teammateId) ?? []).toEqual([]);
			queueNotice(scene);
			const notice = latestNoticeCommand(scene);
			const scope = `conversation:${scene.owner.conversationId}`;
			expect(readCommandQueueStateSync(scene.world.db, scope).ordered_command_ids).toEqual([notice.command_id]);
			if (receiver === "teammate") expect(readTeammateBusyReasonsSync(scene.world.db, [scene.owner.teammateId], { heldProcessRefs: new Set() }).get(scene.owner.teammateId) ?? []).toEqual([]);
			expect.soft(block(scene, notice.command_id)).toEqual({ kind: "wait" });
			expect.soft(applyQueuedCommand(scene.world.db, notice.command_id, { turn_id: "notice_must_wait" }, scene.world.tick()).status).toBe("queued");
			expect.soft(scene.world.db.sqlite.prepare("SELECT turn_id FROM turns WHERE input_item_id=?").all(notice.input_item_id)).toEqual([]);
			// Queued by the person is not yet speaking. Application, not Item creation, opens the conversation.
			const message = userMessage(scene, "continue");
			expect.soft(block(scene, notice.command_id)).toEqual({ kind: "wait" });
			expect(applyQueuedCommand(scene.world.db, message.command_id, { turn_id: "user_opens" }, scene.world.tick())).toMatchObject({ status: "applied", applied_turn_id: "user_opens" });
			startTurn(scene.world.db, "user_opens", scene.world.tick());
			finishTurn(scene.world, "user_opens", scene.owner.conversationId);
			expect(block(scene, notice.command_id)).toBeNull();
			expect(applyQueuedCommand(scene.world.db, notice.command_id, { turn_id: "notice_after_message" }, scene.world.tick()).status).toBe("applied");
		});
	}
	for (const receiver of ["captain", "teammate"] as const) {
		it(`${receiver}: first-opening facts remain assigned to the exact applied Turn across later openings and restart`, async () => {
			const scene = await makeScene("reminder", receiver);
			const waiting = userMessage(scene, "accepted_before_interrupt");
			interrupt(scene);
			const firstI = readConversationInterruptNoticeFactsSync(scene.world.db, scene.owner.conversationId)[0]!;
			const facts = (id: string) => readTurnInterruptOpeningFactsSync(scene.world.db, id);
			expect(facts(scene.caller)).toEqual([]);
			expect(facts("missing")).toEqual([]);
			expect(applyQueuedCommand(scene.world.db, waiting.command_id, { turn_id: "first_opening" }, scene.world.tick()).status).toBe("applied");
			const seq = (id: string) => (scene.world.db.sqlite.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?").get(id) as { ready_event_seq: number }).ready_event_seq;
			const expected = [{ opening_turn_id: "first_opening", opening_event_seq: seq("first_opening"), opening_kind: "message",
				interrupt_command_id: firstI.command_id, interrupted_turn_id: scene.caller, interrupt_event_seq: firstI.event_seq }];
			expect(facts("first_opening")).toEqual(expected); // Applied, not yet running, is already an opening.
			expect(readTurnInterruptOpening(scene.world.db, "first_opening")[0]?.text).toMatch(/Follow the user's current message\.$/);
			startTurn(scene.world.db, "first_opening", scene.world.tick());
			finishTurn(scene.world, "first_opening", scene.owner.conversationId);
			const later = userMessage(scene, "later");
			expect(applyQueuedCommand(scene.world.db, later.command_id, { turn_id: "later" }, scene.world.tick()).status).toBe("applied");
			startTurn(scene.world.db, "later", scene.world.tick());
			expect(facts("later")).toEqual([]);
			interrupt(scene, "later", "second_interrupt");
			const secondI = readConversationInterruptNoticeFactsSync(scene.world.db, scene.owner.conversationId)[0]!;
			const third = userMessage(scene, "third");
			expect(applyQueuedCommand(scene.world.db, third.command_id, { turn_id: "third" }, scene.world.tick()).status).toBe("applied");
			expect(facts("third")).toEqual([{ opening_turn_id: "third", opening_event_seq: seq("third"), opening_kind: "message",
				interrupt_command_id: secondI.command_id, interrupted_turn_id: "later", interrupt_event_seq: secondI.event_seq }]);
			await reopenScene(scene);
			const before = scene.world.db.sqlite.prepare("SELECT count(*) AS count FROM events").get();
			expect(facts("first_opening")).toEqual(expected);
			expect(facts("first_opening")).toEqual(expected);
			expect(scene.world.db.sqlite.prepare("SELECT count(*) AS count FROM events").get()).toEqual(before);
		});
		it(`${receiver}: an already queued notice is rechecked after Interrupt; an earlier accepted message still opens next`, async () => {
			const scene = await makeScene("reminder", receiver);
			finishCaller(scene); scene.end();
			let activeTurn: string;
			if (receiver === "captain") {
				queueNotice(scene);
				expect(block(scene, latestNoticeCommand(scene).command_id)).toBeNull();
				activeTurn = runNow(scene, userMessage(scene, "active").command_id);
			} else {
				// Teammate idle Run now is unavailable in the existing product. Let its user message enter
				// before the result is queued; the lane, then I, must keep the same actual notice waiting.
				const active = userMessage(scene, "active");
				expect(applyQueuedCommand(scene.world.db, active.command_id, { turn_id: "active_turn" }, scene.world.tick()).status).toBe("applied");
				activeTurn = "active_turn"; startTurn(scene.world.db, activeTurn, scene.world.tick());
				queueNotice(scene);
				expect(block(scene, latestNoticeCommand(scene).command_id)).toEqual({ kind: "wait" });
			}
			const notice = latestNoticeCommand(scene);
			const waiting = userMessage(scene, "already_waiting");
			interrupt(scene, activeTurn);
			expect.soft(block(scene, notice.command_id)).toEqual({ kind: "wait" });
			expect.soft(applyQueuedCommand(scene.world.db, notice.command_id, { turn_id: "stale_read_must_wait" }, scene.world.tick()).status).toBe("queued");
			expect.soft(applyQueuedCommand(scene.world.db, waiting.command_id, { turn_id: "earlier_message_opens" }, scene.world.tick()).status).toBe("applied");
		});
		it(`${receiver}: Interrupt of a notice Turn does not establish the hold`, async () => {
			const scene = await makeScene("reminder", receiver);
			finishCaller(scene); scene.end(); queueNotice(scene);
			const first = latestNoticeCommand(scene);
			expect(applyQueuedCommand(scene.world.db, first.command_id, { turn_id: "notice_cut" }, scene.world.tick()).status).toBe("applied");
			startTurn(scene.world.db, "notice_cut", scene.world.tick());
			interrupt(scene, "notice_cut");
			queueNotice(scene);
			const second = latestNoticeCommand(scene);
			expect(second.command_id).not.toBe(first.command_id);
			expect(block(scene, second.command_id)).toBeNull();
			expect(applyQueuedCommand(scene.world.db, second.command_id, { turn_id: "notice_again" }, scene.world.tick()).status).toBe("applied");
		});
	}
	it("Flow order uses creation, including a pre-Interrupt queued Flow started afterwards and a newer Flow in the same millisecond", async () => {
		const scene = await makeScene("reminder", "captain"), db = scene.world.db;
		const fixed = "2031-01-01T00:00:00.000Z";
		scene.world.tick = () => fixed;
		createGraphWithSnapshot(db, { graph_id: "graph_flow_order", graph_snapshot_id: "snapshot_flow_order",
			graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("start").end("end").edge("next", "start", "end").build()), created_at: fixed });
		createFlowRun(db, { flow_run_id: "old_flow", graph_snapshot_id: "snapshot_flow_order", created_at: fixed });
		interrupt(scene);
		const endFlow = (id: string) => {
			markFlowRunRunning(db, id, fixed);
			expect(submitCommand(db, { command_type: "flow.stop", client_command_id: `stop_${id}`, flow_run_id: id, now: fixed }).kind).toBe("accepted");
			const flowScene = { ...scene, source: "flow" as const, id };
			queueNotice(flowScene);
			return latestNoticeCommand(flowScene);
		};
		const old = endFlow("old_flow");
		createFlowRun(db, { flow_run_id: "new_flow", graph_snapshot_id: "snapshot_flow_order", created_at: fixed });
		const newer = endFlow("new_flow");
		const event = (type: string, id: string) => (db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type=? AND subject_id=?").get(type, id) as { event_seq: number }).event_seq;
		const interrupted = event("turn.terminal", scene.caller);
		expect(event("flow_run.created", "old_flow")).toBeLessThan(interrupted);
		expect(event("flow_run.running", "old_flow")).toBeGreaterThan(interrupted);
		expect(event("flow_run.created", "new_flow")).toBeGreaterThan(interrupted);
		expect(readCommandQueueStateSync(db, `conversation:${scene.owner.conversationId}`).ordered_command_ids).toEqual([old.command_id, newer.command_id]);
		expect(block(scene, old.command_id)).toEqual({ kind: "wait" });
		expect(block(scene, newer.command_id)).toBeNull();
		expect(applyQueuedCommand(db, newer.command_id, { turn_id: "new_flow_notice" }, fixed).status).toBe("applied");
		startTurn(db, "new_flow_notice", fixed); finishTurn(scene.world, "new_flow_notice", scene.owner.conversationId);
		expect(block(scene, old.command_id)).toEqual({ kind: "wait" });
		expect(readConversationInterruptNoticeFactsSync(db, scene.owner.conversationId)).toHaveLength(1);
		const message = userMessage(scene, "open_after_new_flow");
		expect(applyQueuedCommand(db, message.command_id, { turn_id: "user_after_flow" }, fixed).status).toBe("applied");
		startTurn(db, "user_after_flow", fixed); finishTurn(scene.world, "user_after_flow", scene.owner.conversationId);
		expect(block(scene, old.command_id)).toBeNull();
		expect(checkAsyncInvariants(db).violations).toEqual([]);
	});
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: reopening the database preserves the hold and Resume of the interrupted input opens it`, async () => {
		const scene = await makeScene("reminder", receiver);
		interrupt(scene); scene.end(); queueNotice(scene);
		await reopenScene(scene);
		const pendingI = readConversationInterruptNoticeFactsSync(scene.world.db, scene.owner.conversationId)[0]!;
		const notice = latestNoticeCommand(scene);
		expect(block(scene, notice.command_id)).toEqual({ kind: "wait" });
		const refused = submitCommand(scene.world.db, { command_type: "turn.retry_interrupted", client_command_id: "not_retryable",
			conversation_id: scene.owner.conversationId, turn_id: scene.caller, now: scene.world.tick() });
		expect(refused).toMatchObject({ kind: "rejected", code: "retry_boundary_missing" });
		expect(block(scene, notice.command_id)).toEqual({ kind: "wait" });
		// Resume is available at a real recovery boundary, not on an ordinary user Interrupt. Run now the
		// notice, then let its real unknown model call establish that boundary through its owner.
		let recoverNotice: string;
		if (receiver === "captain") recoverNotice = runNow(scene, notice.command_id);
		else {
			// Teammate Run now requires a replaceable current execution. Use a genuinely newer
			// source instead: it may start without releasing the old I, then establish its own retry boundary.
			let newer!: ReturnType<typeof startAsyncShell>;
			captainTaskAfterInterrupt(scene, "background", turn => { newer = startAsyncShell(scene.world, turn, "newer_retry_source"); });
			endShell(scene.world, newer.processRef);
			expect(deliverRuntimeNoticeAsInput(scene.world.db, { notice_id: captainShellExitNoticeId(newer.toolInvocationId),
				conversation_id: scene.owner.conversationId, render: () => "newer source", now: scene.world.tick() }).kind).toBe("queued");
			const newerCommand = readAutomaticConversationInputCommandIdSync(scene.world.db, `conversation:${scene.owner.conversationId}`)!;
			expect(newerCommand).not.toBe(notice.command_id);
			recoverNotice = "newer_notice_to_resume";
			expect(applyQueuedCommand(scene.world.db, newerCommand, { turn_id: recoverNotice }, scene.world.tick()).status).toBe("applied");
			startTurn(scene.world.db, recoverNotice, scene.world.tick());
		}
		expect(readTurnInterruptOpeningFactsSync(scene.world.db, recoverNotice)).toEqual([]);
		startModelCall(scene.world.db, { model_call_id: "unknown", turn_id: recoverNotice, provider_id: "fixture", model_id: "deterministic", created_at: scene.world.tick() });
		completeModelCall(scene.world.db, { model_call_id: "unknown", outcome: "unknown", terminal_at: scene.world.tick() });
		interruptSettledTurnForRecovery(scene.world.db, { turn_id: recoverNotice, terminal_at: scene.world.tick() });
		queueNotice(scene);
		const replacement = latestNoticeCommand(scene);
		expect(readNoticeCommandInterruptBlockSync(scene.world.db, replacement)).toBeDefined();
		const resumed = submitCommand(scene.world.db, { command_type: "turn.retry_interrupted", client_command_id: "resume",
			conversation_id: scene.owner.conversationId, turn_id: recoverNotice, now: scene.world.tick() });
		expect(resumed).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		if (resumed.kind !== "accepted" || !resumed.command.applied_turn_id) throw new Error(JSON.stringify(resumed));
		const openingId = resumed.command.applied_turn_id;
		const ready = scene.world.db.sqlite.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?").get(openingId) as { ready_event_seq: number };
		expect(readTurnInterruptOpeningFactsSync(scene.world.db, openingId)).toEqual([{ opening_turn_id: openingId, opening_kind: "resume",
			opening_event_seq: ready.ready_event_seq, interrupt_command_id: pendingI.command_id,
			interrupted_turn_id: scene.caller, interrupt_event_seq: pendingI.event_seq }]);
		const reports = readTurnInterruptOpening(scene.world.db, openingId);
		expect(reports).toHaveLength(1);
		expect(reports[0]!.text).toContain(`The user interrupted your earlier Turn ${scene.caller}.`);
		expect(reports[0]!.text).toMatch(/The user chose to resume that request; continue it\.$/);
		expect(reports[0]!.text).not.toContain("Follow the user's current message.");
		expect(reports[0]!.text).not.toContain("allows those notices to be delivered");
		expect(readConversationInterruptNoticeFactsSync(scene.world.db, scene.owner.conversationId)).toEqual([]);
		// The running resumed Turn still owns the lane; consent is not a bypass of ordinary application gates.
		expect(block(scene, replacement.command_id)).toEqual({ kind: "wait" });
	});
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: an Interrupt-held Agent never joins a newer Agent's eligible input`, async () => {
		const scene = await makeScene("spawn", receiver), { world, owner } = scene;
		const older = spawnNotifyChild(world, owner, scene.caller, "held_agent");
		interrupt(scene); scene.end();
		expect(deliverNoticeSourcesAsInputBatch(world.db, { sources: [{ kind: "agent_spawn", id: scene.id }], conversation_id: owner.conversationId, render: notice => notice.notice_id, render_agent_spawn: () => "first result", label_sources: true, now: world.tick() })).toMatchObject({ kind: "queued" });
		let newer!: ReturnType<typeof spawnNotifyChild>;
		if (receiver === "captain") {
			const manualTurn = runNow(scene, latestNoticeCommand(scene).command_id);
			newer = spawnNotifyChild(world, owner, manualTurn, "eligible_agent");
			finishTurn(world, manualTurn, owner.conversationId);
		} else {
			// A Captain assignment creates newer work without opening the Teammate's held old results.
			captainTaskAfterInterrupt(scene, "foreground", turn => { newer = spawnNotifyChild(world, owner, turn, "eligible_agent"); });
		}
		endChild(world, older.childTurnId); endChild(world, newer.childTurnId);
		queueNotice(scene);
		const oldCommand = latestNoticeCommand({ ...scene, id: older.agentSpawnId });
		const newCommand = latestNoticeCommand({ ...scene, id: newer.agentSpawnId });
		expect(oldCommand.input_item_id).not.toBe(newCommand.input_item_id);
		expect(block(scene, oldCommand.command_id)).toEqual({ kind: "wait" });
		expect(block(scene, newCommand.command_id)).toBeNull();
		expect(readCommandQueueStateSync(world.db, `conversation:${owner.conversationId}`).pending_count).toBe(receiver === "captain" ? 2 : 3);
		expect(readAutomaticConversationInputCommandIdSync(world.db, `conversation:${owner.conversationId}`)).toBe(newCommand.command_id);
		expect(checkAsyncInvariants(world.db).violations).toEqual([]);
	});
	it("an explicitly selected old notice does not open the conversation for another old notice; newer sources pass in the same millisecond", async () => {
		const scene = await makeScene("reminder", "captain");
		const fixed = "2031-01-01T00:00:00.000Z";
		scene.world.tick = () => fixed;
		// Two old sources, established before I. Complete one now, leaving the other for the mixed batch later.
		const tool2 = startTool(scene.world, scene.caller, "old2", "tool:captain.reminder_set", { note: "old2", delay_seconds: 60 });
		scene.world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool2, conversation_id: scene.owner.conversationId,
			turn_id: scene.caller, note: "old2", delay_seconds: 60, now: fixed }));
		finishTool(scene.world, tool2, {});
		const tool3 = startTool(scene.world, scene.caller, "old3", "tool:captain.reminder_set", { note: "old3", delay_seconds: 60 });
		scene.world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool3, conversation_id: scene.owner.conversationId,
			turn_id: scene.caller, note: "old3", delay_seconds: 60, now: fixed }));
		finishTool(scene.world, tool3, {});
		interrupt(scene); scene.end();
		deliverRuntimeNoticeAsInput(scene.world.db, { conversation_id: scene.owner.conversationId, notice_id: scene.id, render: notice => notice.notice_id, now: fixed });
		const first = latestNoticeCommand(scene);
		const manualNotice = runNow(scene, first.command_id);
		const newer = startTool(scene.world, manualNotice, "new", "tool:captain.reminder_set", { note: "new", delay_seconds: 60 });
		scene.world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: newer, conversation_id: scene.owner.conversationId,
			turn_id: manualNotice, note: "new", delay_seconds: 60, now: fixed }));
		finishTool(scene.world, newer, {});
		finishTurn(scene.world, manualNotice, scene.owner.conversationId);
		// The clock did not advance between I and the new source. Event sequence decides their order.
		recordDueRemindersFiredSync(scene.world.db, "2032-01-01T00:00:00.000Z");
		const oldId = captainScheduledReminderNoticeId(tool2), newId = captainScheduledReminderNoticeId(newer), oldId3 = captainScheduledReminderNoticeId(tool3);
		const snapshot = () => ({ commands: scene.world.db.sqlite.prepare("SELECT command_id FROM commands ORDER BY queue_seq,command_id").all(),
			deliveries: scene.world.db.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all() });
		const before = snapshot();
		expect(() => deliverNoticeSourcesAsInputBatch(scene.world.db, { conversation_id: scene.owner.conversationId,
			sources: [oldId, newId, oldId3].map(id => ({ kind: "runtime_notice" as const, id })), label_sources: true, render: notice => { if (notice.notice_id === newId) throw new Error("split batch rollback"); return notice.notice_id; }, now: fixed })).toThrow("split batch rollback");
		expect(snapshot()).toEqual(before);
		deliverNoticeSourcesAsInputBatch(scene.world.db, { conversation_id: scene.owner.conversationId,
			sources: [oldId, newId, oldId3].map(id => ({ kind: "runtime_notice" as const, id })), label_sources: true, render: notice => notice.notice_id, now: fixed });
		const rows = scene.world.db.sqlite.prepare(`SELECT d.notice_id,c.command_id FROM captain_runtime_notice_deliveries d
			JOIN commands c ON c.input_item_id=d.item_id WHERE d.notice_id IN (?,?,?) ORDER BY d.delivery_id`).all(oldId, newId, oldId3) as Array<{ notice_id: string; command_id: string }>;
		expect(rows.map(row => row.notice_id)).toEqual([oldId, newId, oldId3]);
		expect(rows[0]!.command_id).not.toBe(rows[1]!.command_id);
		expect(rows[1]!.command_id).not.toBe(rows[2]!.command_id);
		expect(block(scene, rows[0]!.command_id)).toEqual({ kind: "wait" });
		expect(block(scene, rows[2]!.command_id)).toEqual({ kind: "wait" });
		expect(block(scene, rows[1]!.command_id)).toBeNull();
		expect(readAutomaticConversationInputCommandIdSync(scene.world.db, `conversation:${scene.owner.conversationId}`)).toBe(rows[1]!.command_id);
		expect(applyQueuedCommand(scene.world.db, rows[1]!.command_id, { turn_id: "new_source_notice" }, fixed).status).toBe("applied");
		startTurn(scene.world.db, "new_source_notice", fixed); finishTurn(scene.world, "new_source_notice", scene.owner.conversationId);
		expect(block(scene, rows[0]!.command_id)).toEqual({ kind: "wait" });
		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
	});
	for (const source of ["background_shell", "flow"] as const) it(`${source}: the independent invariant accepts a queued carrier but catches release of the automatic application gate`, async () => {
		const scene = await makeScene(source, "captain");
		interrupt(scene); scene.end(); queueNotice(scene);
		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
		const notice = latestNoticeCommand(scene);
		try {
			mutant.release = true;
			expect(applyQueuedCommand(scene.world.db, notice.command_id, { turn_id: "bad_automatic" }, scene.world.tick()).status).toBe("applied");
		} finally { mutant.release = false; }
		expect(checkAsyncInvariants(scene.world.db).violations).toMatchObject([{
			invariant: 3, code: "automatic_notice_started_after_user_interrupt", subject_id: "bad_automatic",
		}]);
		// A later valid opening cannot retroactively erase the earlier violation.
		startTurn(scene.world.db, "bad_automatic", scene.world.tick()); finishTurn(scene.world, "bad_automatic", scene.owner.conversationId);
		const message = userMessage(scene, "after_bad");
		applyQueuedCommand(scene.world.db, message.command_id, { turn_id: "late_opening" }, scene.world.tick());
		expect(checkAsyncInvariants(scene.world.db).violations.map(f => f.code)).toEqual(["automatic_notice_started_after_user_interrupt"]);
	});
	for (const source of sources) it(`${source}: work actually established after I in an explicit notice Turn runs without reopening older work`, async () => {
		const scene = await makeScene(source, "captain");
		interrupt(scene); scene.end(); queueNotice(scene);
		const manual = runNow(scene, latestNoticeCommand(scene).command_id);
		let id: string, end: () => void;
		if (source === "background_shell") {
			const shell = startAsyncShell(scene.world, manual, "after_interrupt");
			id = captainShellExitNoticeId(shell.toolInvocationId); end = () => endShell(scene.world, shell.processRef);
		} else if (source === "spawn") {
			const child = spawnNotifyChild(scene.world, scene.owner, manual, "after_interrupt");
			id = child.agentSpawnId; end = () => endChild(scene.world, child.childTurnId);
		} else {
			const tool = startTool(scene.world, manual, "after_interrupt", "tool:captain.reminder_set", { note: "after", delay_seconds: 60 });
			const scheduled = scene.world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool,
				conversation_id: scene.owner.conversationId, turn_id: manual, note: "after", delay_seconds: 60, now: scene.world.tick() }));
			if (scheduled.kind !== "scheduled") throw new Error(JSON.stringify(scheduled));
			finishTool(scene.world, tool, {});
			id = scheduled.notice_id;
			end = () => recordDueRemindersFiredSync(scene.world.db, "2031-01-01T00:00:00.000Z");
		}
		finishTurn(scene.world, manual, scene.owner.conversationId); end();
		const newer = { ...scene, caller: manual, id };
		queueNotice(newer);
		const command = latestNoticeCommand(newer);
		expect(block(scene, command.command_id)).toBeNull();
		expect(applyQueuedCommand(scene.world.db, command.command_id, { turn_id: "new_work" }, scene.world.tick()).status).toBe("applied");
		expect(readConversationInterruptNoticeFactsSync(scene.world.db, scene.owner.conversationId)).toHaveLength(1);
		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
	});
	it("the effective head does not bypass ordinary Queue Hold or Session Pause for the following user message", async () => {
		const scene = await makeScene("reminder", "captain"), db = scene.world.db;
		interrupt(scene); scene.end(); queueNotice(scene);
		const message = userMessage(scene, "continue"), scope = `conversation:${scene.owner.conversationId}`;
		const manage = (commandType: "queue.hold" | "queue.release") => submitQueueManagementCommand(db, {
			command_type: commandType, client_command_id: commandType, queue_scope: scope,
			expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq, now: scene.world.tick(),
		});
		expect(manage("queue.hold").kind).toBe("accepted");
		expect(readAutomaticConversationInputCommandIdSync(db, scope)).toBeUndefined();
		expect(applyQueuedCommand(db, message.command_id, {}, scene.world.tick()).status).toBe("queued");
		expect(manage("queue.release").kind).toBe("accepted");
		expect(submitCommand(db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: 0, now: scene.world.tick() }).kind).toBe("accepted");
		expect(applyQueuedCommand(db, message.command_id, {}, scene.world.tick()).status).toBe("queued");
		expect(readConversationInterruptNoticeFactsSync(db, scene.owner.conversationId)).toHaveLength(1);
	});
});
