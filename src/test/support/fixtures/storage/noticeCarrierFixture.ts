import {
	createFlowRun, createGraphWithSnapshot, markFlowRunRunning, submitCommand, terminalizeTurn, type SessionDbHandle,
} from "../../../../storage";
import { terminalizeFlowRun } from "./flowRunTerminalFixture";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../index";
import { appendAcceptedItemInTx } from "../../../../storage/conversations/conversationItemWriter";
import {
	addTurn,
	endShell,
	finishTurn,
	modelToolCall,
	shellExitNoticeId,
	startAsyncShell,
	type TeammateHandle,
	type IdleWorld,
} from "./teammateIdleFixture";

/**
 * Facts for the delivery rules: a notice source that ended, and the Items that could carry it to its caller. Every
 * Item is written by the product's own functions; only the delivery rows are inserted as SQL, because the test is about what the
 * delivery triggers accept. Clocks start at 2030-01-01 so no test depends on the real time.
 */
export const CLOCK_START = "2030-01-01T00:00:00.000Z";

/** A world over a database a test opened or seeded itself (the Captain Actor and Conversation exist). */
export function worldOver(db: SessionDbHandle, startIso = CLOCK_START): IdleWorld {
	let second = 0;
	return { db, tick: () => new Date(Date.parse(startIso) + (second += 1) * 1000).toISOString() };
}

/**
 * A Turn of `handle` that started an async Shell command asking for a notice; the command has ended and the Turn is completed (one
 * Actor has one live Turn at a time, so later carrier Turns can start).
 */
export function endedShellNotice(world: IdleWorld, handle: TeammateHandle, tag: string): { turnId: string; noticeId: string; processRef: string; toolInvocationId: string } {
	const turnId = addTurn(world, handle, tag);
	const shell = startAsyncShell(world, turnId, tag);
	const noticeId = shellExitNoticeId(shell.toolInvocationId);
	endShell(world, shell.processRef);
	finishTurn(world, turnId, handle.conversationId);
	return { turnId, noticeId, processRef: shell.processRef, toolInvocationId: shell.toolInvocationId };
}

/**
 * A Turn of `handle` and a system Item it produced while running (how a notice reaches a Turn that is running), then the Turn's end:
 *  - "running": the Turn goes on;
 *  - "completed";
 *  - "failed": it fails before any model answer, so the Item no longer reaches later model requests;
 *  - "failed_after_answer": a model call answered, then it failed, so the Item still reaches later requests.
 */
export function systemCarrier(world: IdleWorld, handle: TeammateHandle, tag: string, end: "running" | "completed" | "failed" | "failed_after_answer" = "running"): { turnId: string; itemId: string } {
	const turnId = addTurn(world, handle, `carrier_${tag}`);
	if (end === "failed_after_answer") modelToolCall(world, turnId, `${tag}_answer`, "tool:test", { x: 1 });
	const itemId = moreSystemItem(world, handle, turnId, tag);
	if (end !== "running") terminalizeTurn(world.db, { turn_id: turnId, status: end === "completed" ? "completed" : "failed", terminal_at: world.tick() });
	return { turnId, itemId };
}

/** One more system Item produced by a Turn that is still running. */
export function moreSystemItem(world: IdleWorld, handle: TeammateHandle, turnId: string, tag: string): string {
	return world.db.transaction((tx) => appendAcceptedItemInTx(tx, {
		item_id: `item_system_${tag}`, conversation_id: handle.conversationId, item_kind: "system", text_body: `notice ${tag}`,
		producer_turn_id: turnId, created_at: world.tick(),
	})).item_id;
}

/** The Turn of a carrier made with end "running" fails before any model answer. */
export function failTurn(world: IdleWorld, turnId: string): void {
	terminalizeTurn(world.db, { turn_id: turnId, status: "failed", terminal_at: world.tick() });
}

/** A user_input Item of `conversationId`: how a notice reaches a notice Turn (the input of a queued command). */
export function inputCarrier(world: IdleWorld, conversationId: string, tag: string): string {
	return world.db.transaction((tx) => appendAcceptedItemInTx(tx, {
		item_id: `item_input_${tag}`, conversation_id: conversationId, item_kind: "user_input", text_body: `notice input ${tag}`, created_at: world.tick(),
	})).item_id;
}

export function insertRuntimeDelivery(db: SessionDbHandle, noticeId: string, itemId: string | null, createdAt: string): void {
	db.sqlite.prepare("INSERT INTO captain_runtime_notice_deliveries (notice_id, item_id, created_at) VALUES (?, ?, ?)").run(noticeId, itemId, createdAt);
}

/** Delivers the exit notice of an ended background command into a completed Turn of `handle`, so the notice no longer counts as owed. */
export function deliverShellNotice(world: IdleWorld, handle: TeammateHandle, tag: string, toolInvocationId: string): void {
	const carrier = systemCarrier(world, handle, `shell_${tag}`, "completed");
	insertRuntimeDelivery(world.db, shellExitNoticeId(toolInvocationId), carrier.itemId, world.tick());
}

export function insertSpawnDelivery(db: SessionDbHandle, agentSpawnId: string, itemId: string | null, createdAt: string): void {
	db.sqlite.prepare("INSERT INTO agent_spawn_deliveries (agent_spawn_id, item_id, created_at) VALUES (?, ?, ?)").run(agentSpawnId, itemId, createdAt);
}

/** The input of a Turn of `handle` that is running (item `item_<tag>`); the Turn then ends as `end`. A Turn that ends unanswered leaves its input out of later requests. */
export function noticeTurn(world: IdleWorld, handle: TeammateHandle, tag: string, end: "running" | "failed" | "completed" = "failed"): { turnId: string; itemId: string } {
	const turnId = addTurn(world, handle, tag);
	if (end !== "running") terminalizeTurn(world.db, { turn_id: turnId, status: end, terminal_at: world.tick() });
	return { turnId, itemId: `item_${tag}` };
}

/** A queued `captain.send_message` (Captain must have a live Turn so the input stays queued): the command that carries a notice Turn's input. */
export function queueCaptainInput(world: IdleWorld, tag: string): { commandId: string; itemId: string } {
	const result = submitCommand(world.db, {
		client_command_id: `client_${tag}`, command_type: "captain.send_message", conversation_id: "conversation_captain",
		input: { text: `Notice ${tag}` }, server_ids: { command_id: `command_${tag}`, input_item_id: `item_${tag}` }, now: world.tick(),
	});
	if (result.kind !== "accepted") throw new Error(`queued input ${tag} not accepted: ${result.kind}`);
	return { commandId: result.command.command_id, itemId: `item_${tag}` };
}

export function failQueuedCommand(world: IdleWorld, commandId: string): void {
	const at = world.tick();
	world.db.sqlite.prepare("UPDATE commands SET status='failed', failure_code='test_failure', failure_json='{}', updated_at=?, terminal_at=? WHERE command_id=? AND status='queued'").run(at, at, commandId);
}

export function cancelQueuedCommand(world: IdleWorld, commandId: string): void {
	const at = world.tick();
	world.db.sqlite.prepare("UPDATE commands SET status='cancelled', updated_at=?, terminal_at=? WHERE command_id=? AND status='queued'").run(at, at, commandId);
}

/** A Flow that ran and succeeded (one Flow at a time: call after the one before ended). The graph is made on first use. */
export function endedFlow(world: IdleWorld, flowRunId: string): void {
	const at = world.tick();
	if (!world.db.sqlite.prepare("SELECT 1 FROM graphs WHERE graph_id='graph_carrier'").get()) {
		createGraphWithSnapshot(world.db, {
			graph_id: "graph_carrier", graph_snapshot_id: "snapshot_carrier",
			graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("start").end("end").edge("edge_start_end", "start", "end").build()),
			created_at: at,
		});
	}
	createFlowRun(world.db, { flow_run_id: flowRunId, graph_snapshot_id: "snapshot_carrier", created_at: at });
	markFlowRunRunning(world.db, flowRunId, at);
	terminalizeFlowRun(world.db, { flow_run_id: flowRunId, status: "succeeded", terminal_at: world.tick() });
}

/** A delivery of the end of `flowRunId` on `channel` carried by `itemId` (a notice_turn / in_turn Item). */
export function insertFlowDelivery(db: SessionDbHandle, flowRunId: string, channel: "notice_turn" | "in_turn", itemId: string, createdAt: string): void {
	db.sqlite.prepare(`INSERT INTO captain_flow_terminal_deliveries (flow_run_id, terminal_event_seq, channel, item_id, created_at)
		SELECT subject_id, event_seq, ?, ?, ? FROM events WHERE event_type='flow_run.terminal' AND subject_id=?`).run(channel, itemId, createdAt, flowRunId);
}
