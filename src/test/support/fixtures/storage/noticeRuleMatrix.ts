/** REFACTOR-ASYNC-20261113 / 2-1-1. Facts are written only by product owners. */
import * as storage from "../../../../storage";
import * as handover from "../../../../storage/notices/captainFlowTerminalDeliveryFactOwner";
import { scheduleReminderInTx, recordDueRemindersFiredSync } from "../../../../storage/notices/reminderFactOwner";
import { recordToolDetachmentInTx } from "../../../../storage/operations/toolDetachmentFactOwner";
import { transitionOperationRunningInTx } from "../../../../storage/operations/operationWriter";
import { deliverRuntimeNoticesForTurn } from "../../../../execution/agents/captainRuntimeNotices";
import { deliverAgentSpawnNoticesForTurn } from "../../../../execution/agents/agentSpawnNotices";
import { deliverCaptainRuntimeNotices, deliverTeammateRuntimeNotices, deliverCaptainSpawnNotices, deliverTeammateAgentSpawnNotices } from "../../../../execution/agents/queuedNoticeInputs";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../index";
import { openTempSessionDb, reopenTempSessionDb } from "../../storage/tempSessionDbHooks";
import {
	CAPTAIN_HANDLE, addTeammate, addTurn, finishTurn, startAsyncShell, endShell,
	startTool, finishTool, spawnNotifyChild, endChild,
	type IdleWorld, type TeammateHandle,
} from "./teammateIdleFixture";

export const SOURCES = ["background_shell", "detached_shell", "reminder", "spawn", "flow"] as const;
export type NoticeSource = typeof SOURCES[number];
export type Receiver = "captain" | "teammate";
export type NoticeWorld = IdleWorld & { advanceTo(at: string): void };
export type NoticeScene = {
	world: NoticeWorld; source: NoticeSource; receiver: Receiver;
	owner: TeammateHandle; caller: string; id: string; end(): void;
};

export async function openNoticeWorld(): Promise<NoticeWorld> {
	let clock = Date.parse("2030-01-01T00:00:00.000Z");
	const world: NoticeWorld = {
		db: await openTempSessionDb(),
		tick: () => new Date(clock += 1000).toISOString(),
		advanceTo: (at) => { clock = Math.max(clock, Date.parse(at)); },
	};
	storage.ensureCaptainActorConversation(world.db, { actor_id: CAPTAIN_HANDLE.actorId, conversation_id: CAPTAIN_HANDLE.conversationId, created_at: world.tick() });
	return world;
}

export async function makeScene(source: NoticeSource, receiver: Receiver): Promise<NoticeScene> {
	if (source === "flow" && receiver !== "captain") throw new Error("Flow end is addressed only to Captain");
	const world = await openNoticeWorld();
	const owner = receiver === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "reader");
	const caller = addTurn(world, owner, "caller");
	if (source === "flow") {
		storage.createGraphWithSnapshot(world.db, {
			graph_id: "graph_notice", graph_snapshot_id: "snapshot_notice",
			graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("start").end("end").edge("edge", "start", "end").build()), created_at: world.tick(),
		});
		storage.createFlowRun(world.db, { flow_run_id: "flow_notice", graph_snapshot_id: "snapshot_notice", created_at: world.tick() });
		storage.markFlowRunRunning(world.db, "flow_notice", world.tick());
		return { world, owner, caller, source, receiver, id: "flow_notice", end: () => {
			const result = storage.submitCommand(world.db, { client_command_id: "stop_flow", command_type: "flow.stop", flow_run_id: "flow_notice", now: world.tick() });
			if (result.kind !== "accepted") throw new Error(`flow.stop: ${result.kind}`);
		} };
	}
	if (source === "spawn") {
		const child = spawnNotifyChild(world, owner, caller, "child");
		return { world, owner, caller, source, receiver, id: child.agentSpawnId, end: () => endChild(world, child.childTurnId) };
	}
	if (source === "reminder") {
		const tool = startTool(world, caller, "reminder", "tool:captain.reminder_set", { note: "check", delay_seconds: 600 });
		const scheduled = world.db.transaction((tx) => scheduleReminderInTx(tx, {
			reminder_id: tool, conversation_id: owner.conversationId, turn_id: caller, note: "check", delay_seconds: 600, now: world.tick(),
		}));
		if (scheduled.kind !== "scheduled") throw new Error(`reminder: ${scheduled.kind}`);
		finishTool(world, tool, { reminder_id: tool });
		return { world, owner, caller, source, receiver, id: scheduled.notice_id, end: () => {
			world.advanceTo(scheduled.due_at);
			recordDueRemindersFiredSync(world.db, world.tick());
		} };
	}
	let shell: { processRef: string; toolInvocationId: string };
	if (source === "background_shell") {
		shell = startAsyncShell(world, caller, "shell");
	} else {
		const tool = startTool(world, caller, "shell", "tool:shell.exec", { command: "fixture-command", mode: "foreground" });
		world.db.transaction((tx) => transitionOperationRunningInTx(tx, tool, world.tick()));
		const moved = world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: tool, by: receiver === "captain" ? "user" : "handback", at: world.tick() }));
		if (moved.kind !== "recorded") throw new Error(`detach: ${moved.kind}`);
		finishTool(world, tool, { process_ref: "process_shell", detached: true });
		storage.startManagedShell(world.db, { process_ref: "process_shell", origin_tool_invocation_id: tool, command: "fixture-command", created_at: world.tick() });
		storage.markManagedShellRunning(world.db, "process_shell", { started_at: world.tick() });
		shell = { processRef: "process_shell", toolInvocationId: tool };
	}
	return { world, owner, caller, source, receiver, id: `shell_exit_${shell.toolInvocationId}`, end: () => endShell(world, shell.processRef) };
}

/** Controlled writer preparation for the behavior-3 differential cells; no summary is delivered by this new caller. */
export async function makeLaterReminderScene(receiver: Receiver): Promise<NoticeScene> {
	const scene = await makeScene("reminder", receiver);
	const { world, owner } = scene;
	const stopped = storage.submitSessionStop(world.db, { kind: "stop", client_command_id: "reminder_boundary_stop", requested_by: { kind: "user" }, now: world.tick() });
	if (stopped.kind !== "applied") throw new Error(`Stop: ${stopped.kind}`);
	scene.caller = addTurn(world, owner, "later_reminder_caller");
	const tool = startTool(world, scene.caller, "later_reminder", "tool:captain.reminder_set", { note: "later", delay_seconds: 600 });
	const accepted = world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool, conversation_id: owner.conversationId,
		turn_id: scene.caller, note: "later", delay_seconds: 600, now: world.tick() }));
	if (accepted.kind !== "scheduled") throw new Error(`reminder: ${accepted.kind}`);
	finishTool(world, tool, { reminder_id: tool });
	finishCaller(scene);
	scene.id = accepted.notice_id;
	world.advanceTo(accepted.due_at);
	recordDueRemindersFiredSync(world.db, world.tick());
	return scene;
}

export function finishCaller(scene: NoticeScene) { finishTurn(scene.world, scene.caller, scene.owner.conversationId); }
export function queueNotice(scene: NoticeScene) {
	const { world } = scene;
	if (scene.source === "flow") return handover.deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: scene.id, render: () => "Flow ended", now: world.tick() });
	if (scene.source === "spawn") return (scene.receiver === "captain" ? deliverCaptainSpawnNotices : deliverTeammateAgentSpawnNotices)(world.db, world.tick());
	return (scene.receiver === "captain" ? deliverCaptainRuntimeNotices : deliverTeammateRuntimeNotices)(world.db, world.tick());
}
export function inlineNotice(scene: NoticeScene, turn = scene.caller) {
	const { world } = scene;
	if (scene.source === "flow") return handover.deliverFlowRunTerminalsIntoCaptainTurn(world.db, { turn_id: turn, render: () => "Flow ended", at: world.tick() });
	return (scene.source === "spawn" ? deliverAgentSpawnNoticesForTurn : deliverRuntimeNoticesForTurn)(world.db, turn, world.tick());
}
export function latestNoticeCommand(scene: NoticeScene) {
	const { db } = scene.world;
	const target = scene.source === "flow" ? ["captain_flow_terminal_deliveries", "flow_run_id"] : scene.source === "spawn" ? ["agent_spawn_deliveries", "agent_spawn_id"] : ["captain_runtime_notice_deliveries", "notice_id"];
	const row = db.sqlite.prepare(`SELECT command.command_id FROM ${target[0]} delivery JOIN commands command ON command.input_item_id=delivery.item_id WHERE delivery.${target[1]}=? ORDER BY delivery.delivery_id DESC LIMIT 1`).get(scene.id) as { command_id: string } | null;
	if (!row) throw new Error(`No queued delivery for ${scene.source}`);
	const command = storage.readCommandByIdSync(db, row.command_id);
	if (!command) throw new Error("Queued command disappeared");
	return command;
}
export function failNoticeCarrier(scene: NoticeScene, attempt: number, status: "failed" | "interrupted" = "failed") {
	const { world } = scene;
	const command = latestNoticeCommand(scene);
	const applied = storage.applyQueuedCommand(world.db, command.command_id, { turn_id: `carrier_${attempt}` }, world.tick());
	if (!applied.applied_turn_id) throw new Error(`Carrier not applied: ${applied.status}`);
	storage.startTurn(world.db, applied.applied_turn_id, world.tick());
	storage.terminalizeTurn(world.db, { turn_id: applied.applied_turn_id, status, terminal_at: world.tick() });
}
export async function reopenScene(scene: NoticeScene) { scene.world.db = await reopenTempSessionDb(scene.world.db); }
