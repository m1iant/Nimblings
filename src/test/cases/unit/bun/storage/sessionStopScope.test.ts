import { describe, expect, it } from "vitest";

import { captainScheduledReminderNoticeId } from "../../../../../core";
import { deliverCaptainSpawnNotices, deliverCaptainRuntimeNotices } from "../../../../../execution";
import {
	deliverFlowRunTerminalAsCaptainInput,
	listOwedFlowRunTerminalNotices,
	readNoticeDeliveryStatusSync,
	readSessionExecutionStateSync,
	recordDueRemindersFiredSync,
} from "../../../../../storage";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import {
	cancelSessionKillRemindersInTx,
	completeSessionKillInTx,
	planSessionStopScopeSync,
	readSessionKillInProgressSync,
	readSessionStopActionSync,
	recordSessionStopStepInTx,
	submitSessionStop,
	type SessionStopRequest,
} from "../../../../../storage/sessions/sessionStopFactOwner";
import {
	addTurn,
	endChild,
	endShell,
	finishTurn,
	openIdleWorld,
	queueChatMessage,
	shellExitNoticeId,
	CAPTAIN_HANDLE,
	spawnNotifyChild,
	startAsyncShell,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import {
	all,
	interruptedFlowWithFailedNode,
	one,
	openStopWorld,
	operation,
	pauseSession,
	queueCaptainMessage,
	scheduleReminder,
	shellDiagnostics,
	STOP_CLOCK,
	terminalPayload,
	turnStatus,
	reminderOutcomes,
} from "../../../../support/fixtures/storage/sessionStopFixture";

// The storage side of the Session-wide Stop and Kill. Every fact is made by the product's
// own writers; the stop is the product's own transaction. The clock is 2030-01-01, so nothing depends on the real time.

let counter = 0;
function request(world: IdleWorld, kind: "stop" | "kill", clientCommandId = `cmd_${kind}_${(counter += 1)}`): SessionStopRequest {
	return { kind, client_command_id: clientCommandId, requested_by: { kind: "user" }, now: world.tick() };
}
function apply(world: IdleWorld, kind: "stop" | "kill", clientCommandId?: string) {
	return submitSessionStop(world.db, request(world, kind, clientCommandId));
}
function applied(world: IdleWorld, kind: "stop" | "kill") {
	const result = apply(world, kind);
	if (result.kind !== "applied") throw new Error(`expected an applied ${kind}, got ${JSON.stringify(result)}`);
	return result.action;
}
const actionRows = (world: IdleWorld) => (one(world, "SELECT COUNT(*) AS n FROM session_stop_actions") as { n: number }).n;
const queueHeld = (world: IdleWorld, scope: string) => readCommandQueueStateSync({ sqlite: world.db.sqlite } as never, scope).held;

describe("a Session-wide Stop", () => {
	it("ends every Agent's current Turn (a background Nimbling too) and the Flow, and keeps background commands and reminders", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const action = applied(world, "stop");
		expect(action).toMatchObject({ kind: "stop", phase: "completed", session_paused: false, requested_by: { kind: "user" } });
		for (const turn of [sw.captainTurn, sw.adaTurn, sw.captainNimbling.childTurnId]) {
			expect(turnStatus(world, turn)).toBe("cancelled");
			expect(terminalPayload(world, turn).stopped_by).toEqual({ kind: "user", reason: "session_stop", stop_action_id: action.stop_action_id });
		}
		expect(one(world, `SELECT status FROM flow_runs WHERE flow_run_id='${sw.flowRunId}'`)).toEqual({ status: "cancelled" });
		// Background commands are not part of a Stop, and nothing marks them as stopped; the reminder stays pending.
		for (const shell of [sw.captainShell, sw.adaShell]) {
			expect(operation(world, shell.processRef)).toMatchObject({ operation_status: "running", outcome: null });
			expect(shellDiagnostics(world, shell.processRef)).toBeNull();
		}
		expect(reminderOutcomes(world)).toEqual([]);
		// A Stop writes only its completion step; the Conversations whose notices it holds back are recorded.
		expect(action.steps.map((step) => [step.step_key, step.result])).toEqual([["complete", "completed"]]);
		expect(action.receivers.map((receiver) => receiver.conversation_id).sort())
			.toEqual([sw.ada.conversationId, "conversation_captain"].sort());
		expect(action.scope.retained).toEqual({ background_shells: 2, reminders: 1 });
		expect(action.scope.process_refs).toEqual([]);
		expect(action.scope.reminder_ids).toEqual([]);
		expect(readSessionKillInProgressSync(world.db)).toBeNull();
	});

	it("is previewed by the same plan the transaction runs", async () => {
		const sw = await openStopWorld();
		const plan = planSessionStopScopeSync(sw.world.db, "stop");
		expect(plan.turns.map((turn) => turn.turn_id).sort()).toEqual([sw.captainTurn, sw.adaTurn, sw.captainNimbling.childTurnId].sort());
		expect(plan.turns.find((turn) => turn.turn_id === sw.captainNimbling.childTurnId)).toMatchObject({ role: "nimbling", background: true });
		expect(plan.flow_run_ids).toEqual([sw.flowRunId]);
		expect(plan.process_refs).toEqual([]);
		expect(plan.counts).toMatchObject({ turns: 3, flows: 1, processes: 0, reminders: 0 });
		const action = applied(sw.world, "stop");
		expect([...action.scope.turn_ids].sort()).toEqual(plan.turns.map((turn) => turn.turn_id).sort());
		expect(action.scope.flow_run_ids).toEqual(plan.flow_run_ids);
		expect([...action.scope.receivers].sort()).toEqual([...plan.receivers].sort());
		// The preview of a Kill lists what a Stop keeps.
		const kill = planSessionStopScopeSync(sw.world.db, "kill");
		expect([...kill.process_refs].sort()).toEqual([sw.captainShell.processRef, sw.adaShell.processRef].sort());
		expect(kill.reminder_ids).toEqual([sw.reminderId]);
	});

	it("does not touch the Session's pause, and holds the queues that have a person's input waiting, not the empty ones", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const queued = queueCaptainMessage(world, "waiting_captain");
		pauseSession(world);
		const before = readSessionExecutionStateSync(world.db);
		expect(before.status).not.toBe("running");
		const action = applied(world, "stop");
		expect(action.session_paused).toBe(true);
		expect(readSessionExecutionStateSync(world.db)).toEqual(before);
		// Captain had a message waiting: held, message untouched. Ada's queue is empty: no hold.
		expect(queueHeld(world, "conversation:conversation_captain")).toBe(true);
		expect(queueHeld(world, `conversation:${sw.ada.conversationId}`)).toBe(false);
		expect(one(world, `SELECT status FROM commands WHERE command_id='${queued}'`)).toEqual({ status: "queued" });
		expect(action.scope.held_queues.map((held) => held.queue_scope)).toEqual(["conversation:conversation_captain"]);
		expect(action.held_queues).toMatchObject([{ queue_scope: "conversation:conversation_captain", hold_in_effect: true, queue_held_now: true }]);
		// No Stop or Kill went through the control queue.
		expect(all(world, "SELECT command_type FROM commands WHERE queue_scope='session:execution-control'").map((row) => row.command_type)).toEqual(["session.pause"]);
	});

	it("records the Session as not paused when it is not, and holds nothing when no queue has input waiting", async () => {
		const sw = await openStopWorld();
		const action = applied(sw.world, "stop");
		expect(action.session_paused).toBe(false);
		expect(action.scope.held_queues).toEqual([]);
		// After a Stop, a new message to a queue that was empty is not held: it runs.
		const queued = queueChatMessage(sw.world, sw.ada, "after_stop");
		const state = readCommandQueueStateSync({ sqlite: sw.world.db.sqlite } as never, `conversation:${sw.ada.conversationId}`);
		expect(state).toMatchObject({ held: false, automatic_head_command_id: queued });
	});

	it("leaves a queue the person held alone, and tells a control hold from a person's hold", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		queueChatMessage(world, sw.ada, "ada_waits");
		queueCaptainMessage(world, "captain_waits");
		// The person holds Ada's queue before the Stop.
		const adaScope = `conversation:${sw.ada.conversationId}`;
		const held = submitQueueManagementCommand(world.db, { command_type: "queue.hold", client_command_id: "person_hold", queue_scope: adaScope,
			expected_snapshot_event_seq: readCommandQueueStateSync({ sqlite: world.db.sqlite } as never, adaScope).snapshot_event_seq, now: world.tick() });
		expect(held.kind).toBe("accepted");
		const action = applied(world, "stop");
		expect(action.scope.held_queues.map((entry) => entry.queue_scope)).toEqual(["conversation:conversation_captain"]);
		expect(queueHeld(world, adaScope)).toBe(true);
		// The person releases the Captain queue: the Stop's hold is no longer in effect, the queue is not held.
		const captainScope = "conversation:conversation_captain";
		const release = submitQueueManagementCommand(world.db, { command_type: "queue.release", client_command_id: "person_release", queue_scope: captainScope,
			expected_snapshot_event_seq: readCommandQueueStateSync({ sqlite: world.db.sqlite } as never, captainScope).snapshot_event_seq, now: world.tick() });
		expect(release.kind).toBe("accepted");
		const dto = readSessionStopActionSync(world.db, action.stop_action_id);
		expect(dto?.held_queues).toMatchObject([{ queue_scope: captainScope, hold_in_effect: false, queue_held_now: false }]);
	});

	it("leaves an interrupted Flow with a failed node as it was: no recovery to cancel, its end is not written again", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_only");
		const flowRun = interruptedFlowWithFailedNode(world, "flow_recoverable");
		const plan = planSessionStopScopeSync(world.db, "stop");
		expect(plan.recovery_flow_run_ids).toEqual([]);
		expect(plan.flow_run_ids).toEqual([]);
		const action = applied(world, "stop");
		expect(turnStatus(world, turn)).toBe("cancelled");
		expect(one(world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_recoverable'")).toEqual({ status: "interrupted" });
		expect(all(world, `SELECT event_type FROM events WHERE subject_id='${flowRun.nodeRunId}' AND event_type='node_run.recovery_abandoned'`)).toEqual([]);
		expect(all(world, "SELECT event_type FROM events WHERE subject_id='flow_recoverable' AND event_type='flow_run.terminal'")).toHaveLength(1);
		expect(action.scope.recovery_flow_run_ids).toEqual([]);
		// Nothing is left to cancel.
		expect(planSessionStopScopeSync(world.db, "stop").recovery_flow_run_ids).toEqual([]);
	});

	it("returns nothing_to_stop and writes no row when nothing is left to stop, hold or fold", async () => {
		const empty = await openIdleWorld(STOP_CLOCK);
		expect(apply(empty, "stop")).toEqual({ kind: "nothing_to_stop", code: "nothing_to_stop" });
		expect(actionRows(empty)).toBe(0);
		const sw = await openStopWorld();
		applied(sw.world, "stop");
		// What a Stop keeps (background commands, the reminder) is not something to stop again.
		expect(apply(sw.world, "stop")).toEqual({ kind: "nothing_to_stop", code: "nothing_to_stop" });
		expect(actionRows(sw.world)).toBe(1);
	});

	it("folds the notices queued but not started into the summary, and counts them as handled", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		// Four sources: shell, reminder and Agent share an input; Flow termination keeps its own.
		const shellTurn = addTurn(world, CAPTAIN_HANDLE, "owed_shell");
		const shell = startAsyncShell(world, shellTurn, "owed_shell");
		const shellNotice = shellExitNoticeId(shell.toolInvocationId);
		endShell(world, shell.processRef);
		finishTurn(world, shellTurn, CAPTAIN_HANDLE.conversationId);
		const spawnTurn = addTurn(world, CAPTAIN_HANDLE, "owed_spawn");
		const nimbling = spawnNotifyChild(world, CAPTAIN_HANDLE, spawnTurn, "owed_nimbling");
		endChild(world, nimbling.childTurnId);
		finishTurn(world, spawnTurn, CAPTAIN_HANDLE.conversationId);
		const wakeTurn = addTurn(world, CAPTAIN_HANDLE, "owed_wake");
		const reminder = scheduleReminder(world, wakeTurn, "owed_wake", 1);
		finishTurn(world, wakeTurn, CAPTAIN_HANDLE.conversationId);
		expect(recordDueRemindersFiredSync(world.db, "2030-01-02T00:00:00.000Z")).toEqual([reminder]);
		endedFlow(world, "flow_owed");
		const queued = [
			...deliverCaptainRuntimeNotices(world.db, world.tick()),
			...deliverCaptainSpawnNotices(world.db, world.tick()),
		];
		expect(queued).toHaveLength(1);
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_owed", render: () => "Flow flow_owed ended.", now: world.tick() }).kind).toBe("queued");
		const open = addTurn(world, CAPTAIN_HANDLE, "captain_open");
		const message = queueCaptainMessage(world, "person_says");
		const noticeCommands = all(world, "SELECT command_id FROM commands WHERE queue_scope='conversation:conversation_captain' AND status='queued' AND command_id<>?", message).map((row) => row.command_id as string);
		expect(noticeCommands).toHaveLength(2);

		const action = applied(world, "stop");
		expect(turnStatus(world, open)).toBe("cancelled");
		// Every notice command is cancelled; the person's message is untouched and its queue held.
		for (const commandId of noticeCommands) expect(one(world, "SELECT status FROM commands WHERE command_id=?", commandId)).toEqual({ status: "cancelled" });
		expect(one(world, "SELECT status FROM commands WHERE command_id=?", message)).toEqual({ status: "queued" });
		expect(queueHeld(world, "conversation:conversation_captain")).toBe(true);
		const folded = action.scope.folded_notice_commands;
		expect([...new Set(folded.map((entry) => entry.command_id))].sort()).toEqual([...noticeCommands].sort());
		expect(new Set(folded.map((entry) => entry.kind))).toEqual(new Set(["runtime_notice", "agent_spawn_result", "flow_terminal"]));
		expect(folded.map((entry) => entry.source_id).sort()).toEqual([shellNotice, captainScheduledReminderNoticeId(reminder), nimbling.agentSpawnId, "flow_owed"].sort());
		expect(folded.every((entry) => entry.conversation_id === "conversation_captain")).toBe(true);
		// A cancelled notice counts as handled: each one still has a delivery that counts, so nothing is owed again and nothing is sent twice.
		expect(listOwedFlowRunTerminalNotices(world.db).map((owedEnd) => owedEnd.flow_run_id)).toEqual([]);
		expect(readNoticeDeliveryStatusSync(world.db, { kind: "runtime_notice", id: shellNotice })).toMatchObject({ counted: true, attempts: 1 });
		expect(readNoticeDeliveryStatusSync(world.db, { kind: "runtime_notice", id: captainScheduledReminderNoticeId(reminder) })).toMatchObject({ counted: true, attempts: 1 });
		expect(readNoticeDeliveryStatusSync(world.db, { kind: "agent_spawn", id: nimbling.agentSpawnId })).toMatchObject({ counted: true, attempts: 1 });
	});
});

describe("a Session-wide Kill", () => {
	it("also fences every background command, plans the reminders and cancels every Flow, in one transaction", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const plan = planSessionStopScopeSync(world.db, "kill");
		expect([...plan.process_refs].sort()).toEqual([sw.captainShell.processRef, sw.adaShell.processRef].sort());
		expect(plan.reminder_ids).toEqual([sw.reminderId]);
		const action = applied(world, "kill");
		expect(action.phase).toBe("recorded");
		expect(action.steps).toEqual([]);
		for (const turn of [sw.captainTurn, sw.adaTurn, sw.captainNimbling.childTurnId]) {
			expect(turnStatus(world, turn)).toBe("cancelled");
			expect(terminalPayload(world, turn).stopped_by).toEqual({ kind: "user", reason: "session_kill", stop_action_id: action.stop_action_id });
		}
		expect(one(world, `SELECT status FROM flow_runs WHERE flow_run_id='${sw.flowRunId}'`)).toEqual({ status: "cancelled" });
		for (const shell of [sw.captainShell, sw.adaShell]) {
			expect(operation(world, shell.processRef)).toMatchObject({ operation_status: "finished", outcome: "cancelled" });
			expect(shellDiagnostics(world, shell.processRef)).toMatchObject({ observation_kind: "stop_fence", cleanup_reason: "session_kill" });
		}
		expect([...action.scope.process_refs].sort()).toEqual([sw.captainShell.processRef, sw.adaShell.processRef].sort());
		expect(action.scope.reminder_ids).toEqual([sw.reminderId]);
		// The reminders are only fenced in this transaction; their removal is the last step of the cleanup, written once.
		expect(reminderOutcomes(world)).toEqual([]);
		expect(readSessionKillInProgressSync(world.db)).toMatchObject({ stop_action_id: action.stop_action_id });
		expect(recordDueRemindersFiredSync(world.db, "2031-01-01T00:00:00.000Z")).toEqual([]);

		world.db.transaction((tx) => {
			expect(cancelSessionKillRemindersInTx(tx, action.stop_action_id, world.tick())).toEqual({ cancelled: 1, already_decided: 0 });
			// Written once: asking again changes nothing.
			expect(cancelSessionKillRemindersInTx(tx, action.stop_action_id, world.tick())).toEqual({ cancelled: 0, already_decided: 0 });
		});
		expect(reminderOutcomes(world)).toEqual([{ reminder_id: sw.reminderId, outcome: "cancelled", cancelled_by_turn_id: null, cancelled_by_stop_action_id: action.stop_action_id }]);
	});

	it("is not held back by a pause, which it leaves as it was", async () => {
		const sw = await openStopWorld();
		pauseSession(sw.world);
		const before = readSessionExecutionStateSync(sw.world.db);
		const action = applied(sw.world, "kill");
		expect(action.session_paused).toBe(true);
		expect(readSessionExecutionStateSync(sw.world.db)).toEqual(before);
	});

	it("leaves an interrupted Flow with a failed node as it was when it kills, and writes no recovery Event", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		addTurn(world, CAPTAIN_HANDLE, "kill_captain");
		interruptedFlowWithFailedNode(world, "flow_kill_recoverable");
		const action = applied(world, "kill");
		expect(one(world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_kill_recoverable'")).toEqual({ status: "interrupted" });
		expect(action.scope.recovery_flow_run_ids).toEqual([]);
		expect(all(world, "SELECT 1 FROM events WHERE event_type='node_run.recovery_abandoned'")).toHaveLength(0);
	});

	it("is settled by the row update (WHERE outcome IS NULL) when a reminder comes due at the same time as the Kill removes it", async () => {
		// (a) The reminder fired before the Kill's cleanup got to it: the outcome stays fired, the Kill counts it as already decided.
		const first = await openStopWorld();
		const kill = applied(first.world, "kill");
		first.world.db.sqlite.prepare("UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=? AND outcome IS NULL")
			.run(first.world.tick(), first.reminderId);
		first.world.db.transaction((tx) => {
			expect(cancelSessionKillRemindersInTx(tx, kill.stop_action_id, first.world.tick())).toEqual({ cancelled: 0, already_decided: 1 });
		});
		expect(reminderOutcomes(first.world)).toEqual([{ reminder_id: first.reminderId, outcome: "fired", cancelled_by_turn_id: null, cancelled_by_stop_action_id: null }]);
		// (b) The Kill's cancel came first: a late fired write cannot make a second outcome.
		const second = await openStopWorld();
		const killed = applied(second.world, "kill");
		second.world.db.transaction((tx) => cancelSessionKillRemindersInTx(tx, killed.stop_action_id, second.world.tick()));
		expect(() => second.world.db.sqlite.prepare("UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=?")
			.run(second.world.tick(), second.reminderId)).toThrow();
		expect(second.world.db.sqlite.prepare("UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=? AND outcome IS NULL")
			.run(second.world.tick(), second.reminderId).changes).toBe(0);
		// (c) A reminder that fired before the Kill was asked is not part of its scope.
		const third = await openStopWorld();
		expect(recordDueRemindersFiredSync(third.world.db, "2030-01-02T00:00:00.000Z")).toEqual([third.reminderId]);
		expect(applied(third.world, "kill").scope.reminder_ids).toEqual([]);
	});

	it("leaves out of a Kill's scope a command that has already ended by itself", async () => {
		const sw = await openStopWorld();
		endShell(sw.world, sw.captainShell.processRef);
		const plan = planSessionStopScopeSync(sw.world.db, "kill");
		expect(plan.process_refs).toEqual([sw.adaShell.processRef]);
	});
});

describe("two pages asking for a Stop or a Kill", () => {
	it("gives the same answer to the same client command id, and refuses the same id used for something else", async () => {
		const sw = await openStopWorld();
		const first = apply(sw.world, "stop", "tab_stop");
		expect(first.kind).toBe("applied");
		const again = apply(sw.world, "stop", "tab_stop");
		expect(again).toMatchObject({ kind: "already_applied" });
		expect(again.kind === "already_applied" && first.kind === "applied" && again.action.stop_action_id === first.action.stop_action_id).toBe(true);
		expect(actionRows(sw.world)).toBe(1);
		expect(apply(sw.world, "kill", "tab_stop")).toMatchObject({ kind: "conflict" });
		expect(actionRows(sw.world)).toBe(1);
	});

	it("refuses a second Kill and a Stop while a Kill is under way, naming the first, and lets the same Kill's id through", async () => {
		const sw = await openStopWorld();
		const first = apply(sw.world, "kill", "tab_a_kill");
		if (first.kind !== "applied") throw new Error("first Kill not applied");
		expect(apply(sw.world, "kill", "tab_b_kill")).toEqual({ kind: "rejected", code: "session_kill_in_progress", stop_action_id: first.action.stop_action_id });
		expect(apply(sw.world, "stop", "tab_b_stop")).toEqual({ kind: "rejected", code: "session_kill_in_progress", stop_action_id: first.action.stop_action_id });
		expect(apply(sw.world, "kill", "tab_a_kill")).toMatchObject({ kind: "already_applied" });
		expect(actionRows(sw.world)).toBe(1);
		// Once the Kill's cleanup is done and its completion step written, the next one is just another request: here nothing is left, so it
		// says so and writes nothing.
		sw.world.db.transaction((tx) => {
			cancelSessionKillRemindersInTx(tx, first.action.stop_action_id, sw.world.tick());
			completeSessionKillInTx(tx, first.action.stop_action_id, sw.world.tick());
		});
		expect(apply(sw.world, "kill", "tab_b_kill_later")).toEqual({ kind: "nothing_to_stop", code: "nothing_to_kill" });
		expect(actionRows(sw.world)).toBe(1);
	});

	it("keeps both when a Stop is followed by a Kill, each with its own record and receivers", async () => {
		const sw = await openStopWorld();
		const stop = applied(sw.world, "stop");
		const kill = applied(sw.world, "kill");
		expect(actionRows(sw.world)).toBe(2);
		expect(stop.stop_action_id).not.toBe(kill.stop_action_id);
		// What the Stop kept, the Kill took.
		expect(kill.scope.process_refs).toHaveLength(2);
		expect(kill.scope.reminder_ids).toEqual([sw.reminderId]);
		expect(kill.scope.turn_ids).toEqual([]);
	});

	it("lets a Pause and a Stop both succeed: the control queue holds only the Pause", async () => {
		const sw = await openStopWorld();
		pauseSession(sw.world);
		expect(apply(sw.world, "stop").kind).toBe("applied");
		expect(all(sw.world, "SELECT command_type FROM commands WHERE queue_scope='session:execution-control'").map((row) => row.command_type)).toEqual(["session.pause"]);
		expect(readSessionExecutionStateSync(sw.world.db).status).not.toBe("running");
	});
});

describe("the action as the page reads it", () => {
	it("shows each step's latest attempt, each receiver's summary and the Kill's progress", async () => {
		const sw = await openStopWorld();
		const kill = applied(sw.world, "kill");
		const id = kill.stop_action_id;
		sw.world.db.transaction((tx) => {
			recordSessionStopStepInTx(tx, { stop_action_id: id, step_key: `process:${sw.captainShell.processRef}`, result: "failed", detail: { code: "shell_process_kill_failed" }, at: sw.world.tick() });
			recordSessionStopStepInTx(tx, { stop_action_id: id, step_key: `process:${sw.adaShell.processRef}`, result: "done", at: sw.world.tick() });
			recordSessionStopStepInTx(tx, { stop_action_id: id, step_key: "reminders", result: "done", at: sw.world.tick() });
			completeSessionKillInTx(tx, id, sw.world.tick());
		});
		let dto = readSessionStopActionSync(sw.world.db, id);
		expect(dto?.phase).toBe("completed_with_failures");
		expect(dto?.steps.map((step) => `${step.step_key}#${step.attempt}:${step.result}`)).toEqual([
			`process:${sw.captainShell.processRef}#1:failed`, `process:${sw.adaShell.processRef}#1:done`, "reminders#1:done", "complete#1:completed_with_failures",
		]);
		expect(dto?.receivers.every((receiver) => receiver.summary === "pending" && receiver.attempts === 0)).toBe(true);
		// The retry of the failed process is the next attempt and replaces it in the page's view.
		sw.world.db.transaction((tx) => recordSessionStopStepInTx(tx, { stop_action_id: id, step_key: `process:${sw.captainShell.processRef}`, result: "done", at: sw.world.tick() }));
		dto = readSessionStopActionSync(sw.world.db, id);
		expect(dto?.steps.find((step) => step.step_key === `process:${sw.captainShell.processRef}`)).toMatchObject({ attempt: 2, result: "done" });
	});
});
