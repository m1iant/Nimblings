import { describe, expect, it } from "vitest";

import {
	cancelAgentSpawnNotifyChild,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createAINodeTurn,
	listOwedFlowRunTerminalNotices,
	readCountingFlowRunTerminalDeliveriesSync,
	readConversationInterruptTargetSync,
	readCaptainFlowRunWatchSync,
	readUndeliveredAgentSpawnNoticesForTurnSync,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	scheduleReminderInTx,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	terminalizeTurn,
	TURN_STOPPED_BY_ANCESTOR,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { submitTurnInterruptCommand } from "../../../../../storage/conversations/turnInterruptFactOwner";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	CAPTAIN_HANDLE,
	addTeammate,
	addTurn,
	endShell,
	finishTool,
	openIdleWorld,
	spawnChild,
	spawnNotifyChild,
	startAsyncShell,
	startTool,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// "Interrupt this conversation". The Interrupt of a Captain Turn and of a
// Teammate or direct chat end that exact Turn and what it waits for in the foreground (a foreground command, a spawn it
// waits for, a graph.run call). Background work it started (an async command, a notify Nimbling), its reminders and Flows
// are not touched. Every fact goes through the real storage writers; the clock starts in 2030.

const START = "2030-01-01T00:00:00.000Z";

type Row = Record<string, unknown>;
const one = (world: IdleWorld, sql: string, ...params: Array<string | number>) => world.db.sqlite.prepare(sql).get(...params) as Row | null;
const turnStatus = (world: IdleWorld, turnId: string) => (one(world, "SELECT status FROM turns WHERE turn_id=?", turnId) as { status: string }).status;
const operation = (world: IdleWorld, id: string) => one(world, "SELECT operation_status, outcome FROM operations WHERE operation_id=?", id);
const shellDiagnostics = (world: IdleWorld, ref: string) => (one(world, "SELECT diagnostics_json FROM shell_processes WHERE process_ref=?", ref) as { diagnostics_json: string | null }).diagnostics_json;
const reminderOutcomes = (world: IdleWorld) => world.db.sqlite.prepare("SELECT reminder_id, outcome FROM reminders WHERE outcome IS NOT NULL").all();

function interruptCaptainTurn(world: IdleWorld, turnId: string, id = "stop") {
	const result = submitCommand(world.db, {
		client_command_id: `${id}_${turnId}`,
		command_type: "conversation.interrupt",
		conversation_id: "conversation_captain",
		expected_turn_id: turnId,
		now: world.tick(),
	});
	expect(result.kind).toBe("accepted");
}

function interruptConversation(world: IdleWorld, conversationId: string, expectedTurnId: string) {
	return submitCommand(world.db, {
		client_command_id: `interrupt_${expectedTurnId}`,
		command_type: "conversation.interrupt",
		conversation_id: conversationId,
		expected_turn_id: expectedTurnId,
		now: world.tick(),
	});
}

function scheduleReminder(world: IdleWorld, turnId: string, tag: string) {
	const toolId = startTool(world, turnId, tag, "tool:captain.reminder_set", { delay_seconds: 600, note: tag });
	finishTool(world, toolId, { reminder_id: toolId });
	world.db.transaction((tx) => {
		const result = scheduleReminderInTx(tx, { reminder_id: toolId, conversation_id: "conversation_captain", turn_id: turnId, note: tag, delay_seconds: 600, now: world.tick() });
		expect(result.kind).toBe("scheduled");
	});
	return toolId;
}

function startRunningFlow(world: IdleWorld, flowRunId: string) {
	const graph = createGraphFixtureBuilder().start("start").end("end").edge("edge_start_end", "start", "end").build();
	createGraphWithSnapshot(world.db, {
		graph_id: `graph_${flowRunId}`, graph_snapshot_id: `snapshot_${flowRunId}`,
		graph_json: graphSnapshotDocument(graph), created_at: world.tick(),
	});
	createFlowRun(world.db, { flow_run_id: flowRunId, graph_snapshot_id: `snapshot_${flowRunId}`, created_at: world.tick() });
	markFlowRunRunning(world.db, flowRunId, world.tick());
}

/** A Captain Turn that started an async command (with an exit notice), a notify Nimbling (running) and a reminder, and is running again. */
async function captainWithBackgroundWork() {
	const world = await openIdleWorld(START);
	const turn = addTurn(world, CAPTAIN_HANDLE, "captain_bg");
	const shell = startAsyncShell(world, turn, "bg_shell");
	const nimbling = spawnNotifyChild(world, CAPTAIN_HANDLE, turn, "bg_nimbling");
	startTurn(world.db, nimbling.childTurnId, world.tick());
	const reminder = scheduleReminder(world, turn, "bg_reminder");
	return { world, turn, shell, nimbling, reminder: reminder };
}

describe("a local Interrupt of a Captain Turn stops that Turn and what it waits for, nothing else", () => {
	it("leaves its async command, notify Nimbling and reminder alone", async () => {
		const { world, turn, shell, nimbling, reminder: reminder } = await captainWithBackgroundWork();
		expect(turnStatus(world, turn)).toBe("running");
		interruptCaptainTurn(world, turn);
		expect(turnStatus(world, turn)).toBe("interrupted");
		// The async command is still running and carries no stop mark.
		expect(operation(world, shell.processRef)).toMatchObject({ operation_status: "running", outcome: null });
		expect(shellDiagnostics(world, shell.processRef)).toBeNull();
		// The Nimbling's round goes on.
		expect(turnStatus(world, nimbling.childTurnId)).toBe("running");
		// The reminder is still pending.
		expect(reminderOutcomes(world)).toEqual([]);
		expect(reminder).toBeTruthy();
	});

	it("still reports the async command and the Nimbling when they end later", async () => {
		const { world, turn, shell, nimbling } = await captainWithBackgroundWork();
		interruptCaptainTurn(world, turn);
		endShell(world, shell.processRef);
		terminalizeTurn(world.db, { turn_id: nimbling.childTurnId, status: "completed", terminal_at: world.tick() });
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").map((notice) => notice.source_kind)).toEqual(["shell_exit"]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
	});

	it("still reports a Nimbling the user stops on its own after the Turn was stopped", async () => {
		const { world, turn, nimbling } = await captainWithBackgroundWork();
		interruptCaptainTurn(world, turn);
		const stopped = cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: nimbling.agentSpawnId, terminal_at: world.tick(), stopped_by: { kind: "user" } });
		expect(stopped.kind).toBe("cancelled");
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
	});

	it("keeps the rule that a Nimbling the runtime ended together with a failed caller's whole scope reports nothing, and only that", async () => {
		const { world, turn, nimbling } = await captainWithBackgroundWork();
		terminalizeTurn(world.db, { turn_id: turn, status: "failed", terminal_at: world.tick() });
		// Only the ancestor mark says "ended together with the scope above it"; a bare system stop is reported.
		cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: nimbling.agentSpawnId, terminal_at: world.tick(), stopped_by: TURN_STOPPED_BY_ANCESTOR });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
	});

	it("stops the foreground command the Turn is waiting for", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_fg");
		const tool = startTool(world, turn, "fg", "tool:shell.exec", { command: "sleep 100", mode: "foreground" });
		interruptCaptainTurn(world, turn);
		expect(operation(world, tool)).toMatchObject({ operation_status: "finished", outcome: "interrupted" });
	});

	it("stops the spawn the Turn is waiting for and the child round", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_wait");
		const waited = spawnChild(world, CAPTAIN_HANDLE, turn, "wait_child", "foreground");
		interruptCaptainTurn(world, turn);
		expect(turnStatus(world, turn)).toBe("interrupted");
		expect(turnStatus(world, waited.childTurnId)).toBe("interrupted");
	});

	it("ends a waiting graph.run call and leaves the Flow running", async () => {
		const world = await openIdleWorld(START);
		startRunningFlow(world, "flow_waited");
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_run");
		const call = startTool(world, turn, "run", "tool:graph.run", { graph_id: "graph_flow_waited" });
		interruptCaptainTurn(world, turn);
		expect(operation(world, call)).toMatchObject({ operation_status: "finished", outcome: "interrupted" });
		expect(one(world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_waited'")).toEqual({ status: "running" });
	});

	it("still owes the end of a Flow that nothing watches when the Captain Turn is stopped", async () => {
		const world = await openIdleWorld(START);
		startRunningFlow(world, "flow_watched");
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_watch");
		expect(readCaptainFlowRunWatchSync(world.db, "flow_watched")).toMatchObject({ cursor: 0, live: false });
		interruptCaptainTurn(world, turn);
		// The Flow ends later: the owed fact remains readable (delivery admission owns the Interrupt hold).
		terminalizeFlowRun(world.db, { flow_run_id: "flow_watched", status: "succeeded", terminal_at: world.tick() });
		expect(listOwedFlowRunTerminalNotices(world.db).map((notice) => notice.flow_run_id)).toEqual(["flow_watched"]);
		expect(readCountingFlowRunTerminalDeliveriesSync(world.db, "flow_watched").length > 0).toBe(false);
	});
});

describe("the Interrupt of a Teammate or direct chat stops that Turn only", () => {
	it("leaves the Teammate's async command and notify Nimbling alone and stops its foreground work", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "chat");
		const shell = startAsyncShell(world, turn, "chat_shell");
		const nimbling = spawnNotifyChild(world, tester, turn, "chat_nimbling");
		startTurn(world.db, nimbling.childTurnId, world.tick());
		const waited = spawnChild(world, tester, turn, "chat_wait", "foreground");
		expect(interruptConversation(world, tester.conversationId, turn).kind).toBe("accepted");
		expect(turnStatus(world, turn)).toBe("interrupted");
		expect(turnStatus(world, waited.childTurnId)).toBe("interrupted");
		expect(operation(world, shell.processRef)).toMatchObject({ operation_status: "running", outcome: null });
		expect(shellDiagnostics(world, shell.processRef)).toBeNull();
		expect(turnStatus(world, nimbling.childTurnId)).toBe("running");
	});

	it("ends only the node Turn and keeps the Flow task open", async () => {
		const world = await openIdleWorld(START);
		const graph = createGraphFixtureBuilder().start("start").aiNode("ai", { context_mode: "fresh", initial_prompt: "Run" }).end("end")
			.edge("in", "start", "ai").edge("out", "ai", "end").build();
		createGraphWithSnapshot(world.db, { graph_id: "graph_node", graph_snapshot_id: "snapshot_node", graph_json: graphSnapshotDocument(graph), created_at: world.tick() });
		createFlowRun(world.db, { flow_run_id: "flow_node", graph_snapshot_id: "snapshot_node", created_at: world.tick() });
		markFlowRunRunning(world.db, "flow_node", world.tick());
		createNodeRun(world.db, { node_run_id: "node_ai", flow_run_id: "flow_node", graph_node_id: "ai", status: "ready" });
		startNodeRun(world.db, "node_ai");
		createAINodeTurn(world.db, { node_run_id: "node_ai", prompt: "Run", conversation_id: "conversation_ai", turn_id: "turn_ai" });
		expect(interruptConversation(world, "conversation_ai", "turn_ai").kind).toBe("accepted");
		expect(["pausing", "paused"]).not.toContain((one(world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_node'") as { status: string }).status);
		expect(turnStatus(world, "turn_ai")).toBe("interrupted");
		expect(one(world, "SELECT COUNT(*) AS count FROM node_results")).toEqual({ count: 0 });
	});

	it("makes a notify Nimbling's round stoppable on its own, and tells its caller", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "caller");
		const nimbling = spawnNotifyChild(world, tester, turn, "bg_work");
		startTurn(world.db, nimbling.childTurnId, world.tick());
		const nimblingConversation = "conversation_nimbling_bg_work";
		expect(readConversationInterruptTargetSync(world.db, nimblingConversation)).toMatchObject({ available: true, expected_turn_id: nimbling.childTurnId });
		expect(interruptConversation(world, nimblingConversation, nimbling.childTurnId).kind).toBe("accepted");
		expect(turnStatus(world, nimbling.childTurnId)).toBe("interrupted");
		// Its caller goes on, and hears how the round ended; it also hears it when its own Turn has ended meanwhile.
		expect(turnStatus(world, turn)).toBe("running");
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, turn).map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
		terminalizeTurn(world.db, { turn_id: turn, status: "failed", terminal_at: world.tick() });
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, turn).map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
	});

	it("says plainly that a round the caller waits for cannot be stopped from its own page", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "waiting_caller");
		const waited = spawnChild(world, tester, turn, "waited_work", "foreground");
		startTurn(world.db, waited.childTurnId, world.tick());
		expect(readConversationInterruptTargetSync(world.db, "conversation_nimbling_waited_work")).toEqual({ available: false, reason: "interrupt_owner_unavailable" });
	});
});

describe("broader stops keep their reach", () => {
	it("a replacing Interrupt (Send now) still stops the Turn together with its notify Nimbling and async command", async () => {
		const { world, turn, shell, nimbling } = await captainWithBackgroundWork();
		const result: { kind: string } = submitTurnInterruptCommand(world.db, {
			client_command_id: "replace_interrupt",
			conversation_id: "conversation_captain",
			expected_turn_id: turn,
			input_content: { parts: [{ type: "text" as const, text: "Replacement" }] },
			now: world.tick(),
		}, { runtimeAvailable: true });
		expect(JSON.stringify(result)).toContain("accepted");
		expect(turnStatus(world, turn)).toBe("interrupted");
		expect(turnStatus(world, nimbling.childTurnId)).toBe("interrupted");
		expect(operation(world, shell.processRef)).toMatchObject({ operation_status: "finished", outcome: "interrupted" });
	});

	it("stopping one Nimbling still stops the round it started in the foreground, and Stop FlowRun leaves Captain's background work alone", async () => {
		const { world, nimbling, shell } = await captainWithBackgroundWork();
		const stopped = cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: nimbling.agentSpawnId, terminal_at: world.tick(), stopped_by: { kind: "captain" } });
		expect(stopped.kind).toBe("cancelled");
		startRunningFlow(world, "flow_other");
		const result = submitCommand(world.db, { client_command_id: "stop_flow_other", command_type: "flow.stop", flow_run_id: "flow_other", now: world.tick() });
		expect(result.kind).toBe("accepted");
		expect(one(world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_other'")).toEqual({ status: "cancelled" });
		expect(operation(world, shell.processRef)).toMatchObject({ operation_status: "running", outcome: null });
		expect(reminderOutcomes(world)).toEqual([]);
	});
});


// The historical assertions above are migrated individually with D's implementation.
// These requests deliberately keep the retired wire name even after its TypeScript union is removed.
describe("retired turn.stop entry", () => {
	for (const owner of ["captain", "teammate"] as const) it(`${owner}: refuses the old command without any durable effect`, async () => {
		const world = await openIdleWorld(START), handle = owner === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "retired-stop");
		const turn = addTurn(world, handle, "retired_stop");
		const read = () => ({ commands: world.db.sqlite.prepare("SELECT * FROM commands ORDER BY queue_seq").all(),
			events: world.db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all(), turns: world.db.sqlite.prepare("SELECT * FROM turns ORDER BY turn_id").all() });
		const before = read();
		const result = submitCommand(world.db, { command_type: "turn.stop" as never, client_command_id: "obsolete", conversation_id: handle.conversationId, turn_id: turn, now: world.tick() });
		expect(result).toMatchObject({ kind: "rejected", code: expect.stringMatching(/invalid|unsupported|retired/), message: expect.any(String) });
		expect(read()).toEqual(before);
	});
});
