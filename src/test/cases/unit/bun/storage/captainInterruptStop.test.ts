import { describe, expect, it } from "vitest";

import {
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	readConversationInterruptTargetSync,
	readConversationLocalStopSync,
	readUndeliveredAgentSpawnNoticesForTurnSync,
	scheduleReminderInTx,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	CAPTAIN_HANDLE,
	addTeammate,
	addTurn,
	openIdleWorld,
	spawnChild,
	spawnNotifyChild,
	startAsyncShell,
	finishTool,
	startTool,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// The Interrupt beside Captain's Send box. Its stored effect is the narrowed local
// stop: this Captain Turn and what it waits for in the foreground. The clock starts in 2030.

const START = "2030-01-01T00:00:00.000Z";

type Row = Record<string, unknown>;
const one = (world: IdleWorld, sql: string, ...params: Array<string | number>) => world.db.sqlite.prepare(sql).get(...params) as Row | null;
const turnStatus = (world: IdleWorld, turnId: string) => (one(world, "SELECT status FROM turns WHERE turn_id=?", turnId) as { status: string }).status;
const operation = (world: IdleWorld, id: string) => one(world, "SELECT operation_status, outcome FROM operations WHERE operation_id=?", id);

function interrupt(world: IdleWorld, conversationId: string, expectedTurnId: string | undefined, id = "interrupt") {
	return submitCommand(world.db, {
		client_command_id: `${id}_${conversationId}_${expectedTurnId ?? "none"}`,
		command_type: "conversation.interrupt",
		conversation_id: conversationId,
		...(expectedTurnId ? { expected_turn_id: expectedTurnId } : {}),
		now: world.tick(),
	});
}

function pauseSession(world: IdleWorld) {
	const result = submitCommand(world.db, { command_type: "session.pause", client_command_id: "pause_session", expected_control_sequence: 0, now: world.tick() });
	expect(result.kind).toBe("accepted");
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

function startNodeConversation(world: IdleWorld) {
	const graph = createGraphFixtureBuilder().start("start").aiNode("ai", { context_mode: "fresh", initial_prompt: "Run" }).end("end")
		.edge("in", "start", "ai").edge("out", "ai", "end").build();
	createGraphWithSnapshot(world.db, { graph_id: "graph_node", graph_snapshot_id: "snapshot_node", graph_json: graphSnapshotDocument(graph), created_at: world.tick() });
	createFlowRun(world.db, { flow_run_id: "flow_node", graph_snapshot_id: "snapshot_node", created_at: world.tick() });
	markFlowRunRunning(world.db, "flow_node", world.tick());
	createNodeRun(world.db, { node_run_id: "node_ai", flow_run_id: "flow_node", graph_node_id: "ai", status: "ready" });
	startNodeRun(world.db, "node_ai");
	createAINodeTurn(world.db, { node_run_id: "node_ai", prompt: "Run", conversation_id: "conversation_ai", turn_id: "turn_ai" });
}

// A running foreground shell.exec has no shell_processes row: the table only accepts a process for a call that finished with its launcher
// result (the process is recorded when the call is handed to the background). So the foreground "shell" case below can only assert the
// call's operation; whether the real OS process exits is the supervisor's business and is tested with real processes elsewhere.

/** A Captain Turn with background work it started (async command, notify Nimbling, reminder, a running Flow) and then a blocking foreground call. */
async function captainBlockedOn(blocker: "shell" | "spawn" | "graph_run", ownerKind: "captain" | "teammate" = "captain") {
	const world = await openIdleWorld(START);
	startRunningFlow(world, "flow_background");
	const owner: TeammateHandle = ownerKind === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "tester");
	const turn = addTurn(world, owner, "captain_busy");
	const shell = startAsyncShell(world, turn, "bg_shell");
	const nimbling = spawnNotifyChild(world, owner, turn, "bg_nimbling");
	startTurn(world.db, nimbling.childTurnId, world.tick());
	const reminderTool = startTool(world, turn, "wake", "tool:captain.reminder_set", { delay_seconds: 600, note: "later" });
	finishTool(world, reminderTool, { reminder_id: reminderTool });
	world.db.transaction((tx) => {
		const result = scheduleReminderInTx(tx, { reminder_id: reminderTool, conversation_id: owner.conversationId, turn_id: turn, note: "later", delay_seconds: 600, now: world.tick() });
		expect(result.kind).toBe("scheduled");
	});
	const foreground = blocker === "shell"
		? { operationId: startTool(world, turn, "fg", "tool:shell.exec", { command: "sleep 100", mode: "foreground" }) }
		: blocker === "graph_run"
			? { operationId: startTool(world, turn, "run", "tool:graph.run", { graph_id: "graph_flow_background" }) }
			: { childTurnId: spawnChild(world, owner, turn, "wait_child", "foreground").childTurnId };
	return { world, turn, shell, nimbling, foreground, owner };
}

describe("Interrupt beside Captain's Send box stops this Captain reply only", () => {
	it.each(["shell", "spawn", "graph_run"] as const)("ends the Turn and the foreground %s it waits for, and leaves every background object running (stored facts only: no OS process is started or checked)", async (blocker) => {
		const { world, turn, shell, nimbling, foreground } = await captainBlockedOn(blocker);
		expect(interrupt(world, "conversation_captain", turn).kind).toBe("accepted");

		expect(turnStatus(world, turn)).toBe("interrupted");
		if ("operationId" in foreground) expect(operation(world, foreground.operationId as string)).toMatchObject({ operation_status: "finished", outcome: "interrupted" });
		else expect(turnStatus(world, foreground.childTurnId as string)).toBe("interrupted");
		// Background: the Flow, the async command, the notify Nimbling and the reminder are untouched.
		expect(one(world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_background'")).toEqual({ status: "running" });
		expect(operation(world, shell.processRef)).toMatchObject({ operation_status: "running", outcome: null });
		expect(one(world, "SELECT diagnostics_json FROM shell_processes WHERE process_ref=?", shell.processRef)).toEqual({ diagnostics_json: null });
		expect(turnStatus(world, nimbling.childTurnId)).toBe("running");
		expect(one(world, "SELECT 1 AS found FROM reminders WHERE outcome IS NOT NULL")).toBeNull();
		// The Nimbling's caller is still owed the Nimbling's end.
		terminalizeTurn(world.db, { turn_id: nimbling.childTurnId, status: "completed", terminal_at: world.tick() });
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, turn).map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
	});

	// What the Interrupt button's hint promises, for both kinds of conversation outside a node: the Turn and what it waits for
	// in the foreground end; a background command, a background Agent, a reminder and a Flow keep running. A Flow is never
	// part of a Turn's scope, so even a foreground graph.run (Captain only, above) ends only the wait for the Flow.
	it.each(["shell", "spawn"] as const)("does the same for a Teammate's direct chat reply: the foreground %s ends, nothing in the background does (stored facts only: a running foreground call has no process record to check, and no OS process exists)", async (blocker) => {
		const { world, turn, shell, nimbling, foreground, owner } = await captainBlockedOn(blocker, "teammate");
		expect(interrupt(world, owner.conversationId, turn).kind).toBe("accepted");

		expect(turnStatus(world, turn)).toBe("interrupted");
		if ("operationId" in foreground) expect(operation(world, foreground.operationId as string)).toMatchObject({ operation_status: "finished", outcome: "interrupted" });
		else expect(turnStatus(world, foreground.childTurnId as string)).toBe("interrupted");
		expect(one(world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_background'")).toEqual({ status: "running" });
		expect(operation(world, shell.processRef)).toMatchObject({ operation_status: "running", outcome: null });
		expect(turnStatus(world, nimbling.childTurnId)).toBe("running");
		expect(one(world, "SELECT 1 AS found FROM reminders WHERE outcome IS NOT NULL")).toBeNull();
	});

	it("is idempotent for the same command and refuses a second Interrupt once the Turn is over", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_twice");
		expect(interrupt(world, "conversation_captain", turn).kind).toBe("accepted");
		expect(interrupt(world, "conversation_captain", turn).kind).toBe("idempotent");
		expect(turnStatus(world, turn)).toBe("interrupted");
		const again = interrupt(world, "conversation_captain", turn, "second_click");
		expect(again).toMatchObject({ kind: "rejected", code: "interrupt_turn_unavailable" });
		const stale = interrupt(world, "conversation_captain", undefined, "no_target");
		expect(stale).toMatchObject({ kind: "rejected", code: "interrupt_turn_unavailable" });
	});

	it("rejects an Interrupt aimed at a Turn that is no longer the running one", async () => {
		const world = await openIdleWorld(START);
		addTurn(world, CAPTAIN_HANDLE, "captain_current");
		expect(interrupt(world, "conversation_captain", "turn_not_current", "stale")).toMatchObject({ kind: "rejected", code: "interrupt_target_stale" });
	});
});

describe("the read model says whether Interrupt can be pressed, and why not", () => {
	it("is available with the exact Turn while Captain works, and names the reason when nothing runs", async () => {
		const world = await openIdleWorld(START);
		const idle = world.db.transaction((tx) => readConversationLocalStopSync(tx, "conversation_captain"));
		expect(idle).toEqual({ available: false, reason: "interrupt_turn_unavailable" });
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_reading");
		expect(world.db.transaction((tx) => readConversationLocalStopSync(tx, "conversation_captain"))).toEqual({ available: true, expected_turn_id: turn });
		interrupt(world, "conversation_captain", turn);
		expect(world.db.transaction((tx) => readConversationLocalStopSync(tx, "conversation_captain"))).toEqual({ available: false, reason: "interrupt_turn_unavailable" });
	});

	it("stays available for Captain and direct chat while the Session is paused, and is unavailable inside a node room", async () => {
		const world = await openIdleWorld(START);
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_paused_session");
		const tester = addTeammate(world, "tester");
		const chatTurn = addTurn(world, tester, "chat_paused_session");
		startNodeConversation(world);
		pauseSession(world);
		const read = (conversationId: string) => world.db.transaction((tx) => readConversationLocalStopSync(tx, conversationId));
		expect(read("conversation_captain")).toEqual({ available: true, expected_turn_id: captainTurn });
		expect(read(tester.conversationId)).toEqual({ available: true, expected_turn_id: chatTurn });
		expect(read("conversation_ai")).toEqual({ available: false, reason: "interrupt_session_paused" });
		// Send now keeps refusing in a paused Session: only the local stop is widened.
		expect(world.db.transaction((tx) => readConversationInterruptTargetSync(tx, "conversation_captain"))).toEqual({ available: false, reason: "interrupt_session_paused" });
	});

	it("stops the Captain Turn and a direct chat reply during a Session pause, but refuses a node conversation", async () => {
		const world = await openIdleWorld(START);
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_stopped_in_pause");
		const tester = addTeammate(world, "tester");
		const chatTurn = addTurn(world, tester, "chat_stopped_in_pause");
		startNodeConversation(world);
		pauseSession(world);
		expect(interrupt(world, "conversation_captain", captainTurn).kind).toBe("accepted");
		expect(turnStatus(world, captainTurn)).toBe("interrupted");
		expect(interrupt(world, tester.conversationId, chatTurn).kind).toBe("accepted");
		expect(turnStatus(world, chatTurn)).toBe("interrupted");
		expect(interrupt(world, "conversation_ai", "turn_ai")).toMatchObject({ kind: "rejected", code: "interrupt_session_paused" });
		expect(one(world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_node'")).toEqual({ status: "running" });
	});
});
