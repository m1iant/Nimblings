import {
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	scheduleReminderInTx,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	prepareSessionRuntimeStartup,
} from "../../../../storage";
import { interruptSettledFlowRun } from "./flowRunTerminalFixture";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../index";
import {
	addTeammate,
	addTurn,
	finishTool,
	openIdleWorld,
	shellExitNoticeId,
	CAPTAIN_HANDLE,
	spawnNotifyChild,
	startAsyncShell,
	startTool,
	type TeammateHandle,
	type IdleWorld,
} from "./teammateIdleFixture";

/**
 * Facts for the Session-wide Stop and Kill tests, written through the real storage
 * writers. The clock is 2030-01-01, so nothing depends on the real time.
 */
export const STOP_CLOCK = "2030-01-01T00:00:00.000Z";

type Row = Record<string, unknown>;
export const one = (world: IdleWorld, sql: string, ...params: Array<string | number>) => world.db.sqlite.prepare(sql).get(...params) as Row | null;
export const all = (world: IdleWorld, sql: string, ...params: Array<string | number>) => world.db.sqlite.prepare(sql).all(...params) as Row[];
export const turnStatus = (world: IdleWorld, turnId: string) => (one(world, "SELECT status FROM turns WHERE turn_id=?", turnId) as { status: string }).status;
export const operation = (world: IdleWorld, id: string) => one(world, "SELECT operation_status, outcome FROM operations WHERE operation_id=?", id);
export const shellDiagnostics = (world: IdleWorld, ref: string) => {
	const text = (one(world, "SELECT diagnostics_json FROM shell_processes WHERE process_ref=?", ref) as { diagnostics_json: string | null }).diagnostics_json;
	return text === null ? null : (JSON.parse(text) as Record<string, unknown>);
};
export const terminalPayload = (world: IdleWorld, turnId: string) => {
	const row = one(world, "SELECT payload_json FROM events WHERE subject_kind='turn' AND subject_id=? AND event_type='turn.terminal' ORDER BY event_seq DESC LIMIT 1", turnId) as { payload_json: string };
	return JSON.parse(row.payload_json) as { status: string; stopped_by?: { kind: string; reason?: string; stop_action_id?: string } };
};
export const reminderOutcomes = (world: IdleWorld) => all(world, "SELECT reminder_id, outcome, cancelled_by_turn_id, cancelled_by_stop_action_id FROM reminders WHERE outcome IS NOT NULL ORDER BY reminder_id");

export function scheduleReminder(world: IdleWorld, turnId: string, tag: string, delaySeconds = 600): string {
	const toolId = startTool(world, turnId, tag, "tool:captain.reminder_set", { delay_seconds: delaySeconds, note: tag });
	finishTool(world, toolId, { reminder_id: toolId });
	world.db.transaction((tx) => {
		const result = scheduleReminderInTx(tx, { reminder_id: toolId, conversation_id: "conversation_captain", turn_id: turnId, note: tag, delay_seconds: delaySeconds, now: world.tick() });
		if (result.kind !== "scheduled") throw new Error(`reminder ${tag} not scheduled: ${result.kind}`);
	});
	return toolId;
}

/** A Flow that runs (a Start and an End), not finished. */
export function startRunningFlow(world: IdleWorld, flowRunId: string): void {
	const graph = createGraphFixtureBuilder().start("start").end("end").edge("edge_start_end", "start", "end").build();
	createGraphWithSnapshot(world.db, {
		graph_id: `graph_${flowRunId}`, graph_snapshot_id: `snapshot_${flowRunId}`,
		graph_json: graphSnapshotDocument(graph), created_at: world.tick(),
	});
	createFlowRun(world.db, { flow_run_id: flowRunId, graph_snapshot_id: `snapshot_${flowRunId}`, created_at: world.tick() });
	markFlowRunRunning(world.db, flowRunId, world.tick());
}

/** A Flow that ended `interrupted` with one failed AINode: the current state a Stop or Kill finds, with no recovery Event. */
export function interruptedFlowWithFailedNode(world: IdleWorld, flowRunId: string): { nodeRunId: string } {
	const graph = createGraphFixtureBuilder().start("start").aiNode("ai", { context_mode: "fresh", initial_prompt: "Run" }).end("end")
		.edge("in", "start", "ai").edge("out", "ai", "end").build();
	createGraphWithSnapshot(world.db, {
		graph_id: `graph_${flowRunId}`, graph_snapshot_id: `snapshot_${flowRunId}`,
		graph_json: graphSnapshotDocument(graph), created_at: world.tick(),
	});
	createFlowRun(world.db, { flow_run_id: flowRunId, graph_snapshot_id: `snapshot_${flowRunId}`, created_at: world.tick() });
	markFlowRunRunning(world.db, flowRunId, world.tick());
	const nodeRunId = `node_${flowRunId}`;
	createNodeRun(world.db, { node_run_id: nodeRunId, flow_run_id: flowRunId, graph_node_id: "ai", status: "ready" });
	startNodeRun(world.db, nodeRunId);
	const turnId = `turn_${flowRunId}`;
	createAINodeTurn(world.db, { node_run_id: nodeRunId, prompt: "Run", conversation_id: `conversation_${flowRunId}`, turn_id: turnId });
	// A failed AINode Turn is normally written by the Flow runtime's atomic owner; this test only needs the settled facts it leaves.
	world.db.sqlite.prepare("UPDATE turns SET status='failed', terminal_at=? WHERE turn_id=?").run(world.tick(), turnId);
	world.db.sqlite.prepare("UPDATE node_runs SET status='failed', error_json='{\"code\":\"x\"}', terminal_at=? WHERE node_run_id=?").run(world.tick(), nodeRunId);
	interruptSettledFlowRun(world.db, { flow_run_id: flowRunId, terminal_at: world.tick() });
	return { nodeRunId };
}

export type StopWorld = {
	world: IdleWorld;
	captainTurn: string;
	ada: TeammateHandle;
	adaTurn: string;
	captainShell: { processRef: string; toolInvocationId: string };
	captainNoticeId: string;
	captainNimbling: { agentSpawnId: string; childTurnId: string };
	adaShell: { processRef: string; toolInvocationId: string };
	reminderId: string;
	flowRunId: string;
};

/**
 * A busy Session: a running Captain Turn with a background command (it asked for an exit notice), a background Nimbling and one
 * reminder; a Teammate "ada" with a running direct-chat Turn and a background command of hers; a running Flow.
 */
export async function openStopWorld(options: { runtimeStarted?: boolean } = {}): Promise<StopWorld> {
	const world = await openIdleWorld(STOP_CLOCK);
	if (options.runtimeStarted) prepareSessionRuntimeStartup(world.db, world.tick());
	const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_main");
	const captainShell = startAsyncShell(world, captainTurn, "captain_bg_shell");
	const captainNoticeId = shellExitNoticeId(captainShell.toolInvocationId);
	const captainNimbling = spawnNotifyChild(world, CAPTAIN_HANDLE, captainTurn, "captain_bg_nimbling");
	startTurn(world.db, captainNimbling.childTurnId, world.tick());
	const reminderId = scheduleReminder(world, captainTurn, "captain_bg_reminder");
	const ada = addTeammate(world, "ada");
	const adaTurn = addTurn(world, ada, "ada_chat");
	const adaShell = startAsyncShell(world, adaTurn, "ada_bg_shell");
	startRunningFlow(world, "flow_main");
	return { world, captainTurn: captainTurn, ada, adaTurn, captainShell, captainNoticeId, captainNimbling, adaShell, reminderId: reminderId, flowRunId: "flow_main" };
}

/** Accepts a message into Captain's queue while Captain is busy: a queued command, no Turn yet. */
export function queueCaptainMessage(world: IdleWorld, tag: string): string {
	const result = submitCommand(world.db, {
		client_command_id: `client_${tag}`, command_type: "captain.send_message", conversation_id: "conversation_captain",
		input: { text: `Message ${tag}` }, server_ids: { command_id: `command_${tag}`, input_item_id: `item_${tag}` }, now: world.tick(),
	});
	if (result.kind !== "accepted") throw new Error(`message ${tag} not accepted: ${result.kind}`);
	return result.command.command_id;
}

/** Pauses the Session the way the page does. */
export function pauseSession(world: IdleWorld): void {
	const state = world.db.sqlite.prepare(`SELECT COALESCE(MAX(queue_seq), 0) AS seq FROM commands WHERE queue_scope='session:execution-control' AND status='applied'`).get() as { seq: number };
	const result = submitCommand(world.db, { client_command_id: `pause_${state.seq + 1}`, command_type: "session.pause", expected_control_sequence: state.seq, now: world.tick() });
	if (result.kind !== "accepted") throw new Error(`pause not accepted: ${result.kind}`);
}
