import { describe, expect, it } from "vitest";
import { captainScheduledReminderNoticeId } from "../../../../../core";
import * as storage from "../../../../../storage";
import {
	deliverAgentSpawnNoticesIntoTurn,
	readHeldBackAgentSpawnNoticeConversationsSync,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	readUndeliveredAgentSpawnNoticesForTurnSync,
} from "../../../../../storage/agents/agentSpawnDeliveryFactOwner";
import { readTeammateBusyReasonsSync } from "../../../../../storage/agents/teammateIdleFactReader";
import { isConversationReopenNoticePendingSync } from "../../../../../storage/conversations/conversationReopenPolicy";
import { readBackgroundNoticeFactsSync } from "../../../../../storage/notices/backgroundNoticeFacts";
import {
	deliverNoticeSourcesAsInputBatch,
	deliverRuntimeNoticeAsInput,
	deliverRuntimeNoticesIntoTurn,
	readHeldBackRuntimeNoticeConversationsSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	readUndeliveredRuntimeNoticesForTurnSync,
} from "../../../../../storage/notices/captainRuntimeNoticeFactOwner";
import { scheduleReminderInTx } from "../../../../../storage/notices/reminderFactOwner";
import { checkAsyncInvariants } from "../../../../../storage/sessions/asyncInvariantCheck";
import { flowRunTeammateBlock } from "../../../../../storage/sessions/runtimeAdmissionRules";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	CAPTAIN_HANDLE,
	addTeammate,
	addTurn,
	endChild,
	endShell,
	finishTool,
	finishTurn,
	openIdleWorld,
	shellExitNoticeId,
	spawnNotifyChild,
	startAsyncShell,
	startTool,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

function scheduleTeammateReminder(
	world: IdleWorld,
	conversationId: string,
	turnId: string,
	tag: string,
	delaySeconds = 30,
): string {
	const toolId = startTool(world, turnId, tag, "tool:captain.reminder_set", { delay_seconds: delaySeconds, note: tag });
	finishTool(world, toolId, { reminder_id: toolId });
	world.db.transaction((tx) => {
		const result = scheduleReminderInTx(tx, {
			reminder_id: toolId,
			conversation_id: conversationId,
			turn_id: turnId,
			note: tag,
			delay_seconds: delaySeconds,
			now: world.tick(),
		});
		if (result.kind !== "scheduled") throw new Error(`reminder ${tag} not scheduled: ${result.kind}`);
	});
	return toolId;
}

async function cleanRestartWorld(world: IdleWorld): Promise<void> {
	storage.beginSessionRuntimeClose(world.db, world.tick());
	storage.completeSessionRuntimeClose(world.db, world.tick());
	world.db = await reopenTempSessionDb(world.db);
	storage.prepareSessionRuntimeStartup(world.db, world.tick());
}

describe("Source-aware Reopen NoticeBarrier", () => {
	it("delivers current-epoch background shells inline into a delegated Teammate turn after restart without leaving reopen backlog", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		storage.prepareSessionRuntimeStartup(world.db, world.tick());
		const collector = addTeammate(world, "collector");

		await cleanRestartWorld(world);
		expect(isConversationReopenNoticePendingSync(world.db, collector.conversationId)).toBe(true);

		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_delegate_inline");
		const delegatedTurn = addTurn(world, collector, "collector_epoch2_inline", { parentTurnId: captainTurn });
		const shell = startAsyncShell(world, delegatedTurn, "collector_bg_inline");
		endShell(world, shell.processRef);
		const noticeId = shellExitNoticeId(shell.toolInvocationId);

		expect(readUndeliveredRuntimeNoticesForTurnSync(world.db, delegatedTurn).map((n) => n.notice_id)).toEqual([noticeId]);
		const delivered = deliverRuntimeNoticesIntoTurn(world.db, {
			turn_id: delegatedTurn,
			notice_ids: [noticeId],
			render: (notice) => `Inline notice ${notice.notice_id}`,
			at: world.tick(),
		});
		expect(delivered).toEqual([noticeId]);

		finishTurn(world, delegatedTurn, collector.conversationId);
		finishTurn(world, captainTurn, CAPTAIN_HANDLE.conversationId);

		expect(readBackgroundNoticeFactsSync(world.db)).toEqual([]);
		expect(readHeldBackRuntimeNoticeConversationsSync(world.db)).toEqual([]);
		expect(checkAsyncInvariants(world.db).violations).toEqual([]);
	});

	it("queues and admits current-epoch shell, reminder, and spawn notices on an unopened Teammate while keeping pre-restart sources held", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		storage.prepareSessionRuntimeStartup(world.db, world.tick());
		const collector = addTeammate(world, "collector");

		// Epoch 1 sources on collector before restart:
		const oldTurn = addTurn(world, collector, "collector_epoch1");
		const oldShell = startAsyncShell(world, oldTurn, "shell_epoch1");
		const oldReminderId = scheduleTeammateReminder(world, collector.conversationId, oldTurn, "rem_epoch1", 30);
		const oldSpawn = spawnNotifyChild(world, collector, oldTurn, "spawn_epoch1");
		finishTurn(world, oldTurn, collector.conversationId);
		endShell(world, oldShell.processRef);
		endChild(world, oldSpawn.childTurnId);
		storage.recordDueRemindersFiredSync(world.db, "2030-01-01T00:02:00.000Z");
		const oldShellNotice = shellExitNoticeId(oldShell.toolInvocationId);
		const oldReminderNotice = captainScheduledReminderNoticeId(oldReminderId);

		await cleanRestartWorld(world);
		expect(isConversationReopenNoticePendingSync(world.db, collector.conversationId)).toBe(true);

		// Epoch 2 delegated work on collector (still no direct user message to collector):
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_delegate_queue");
		const newTurn = addTurn(world, collector, "collector_epoch2_queue", { parentTurnId: captainTurn });
		const newShell = startAsyncShell(world, newTurn, "shell_epoch2");
		const newReminderId = scheduleTeammateReminder(world, collector.conversationId, newTurn, "rem_epoch2", 30);
		const newSpawn = spawnNotifyChild(world, collector, newTurn, "spawn_epoch2");
		finishTurn(world, newTurn, collector.conversationId);
		finishTurn(world, captainTurn, CAPTAIN_HANDLE.conversationId);
		endShell(world, newShell.processRef);
		endChild(world, newSpawn.childTurnId);
		storage.recordDueRemindersFiredSync(world.db, "2030-01-01T00:06:00.000Z");
		const newShellNotice = shellExitNoticeId(newShell.toolInvocationId);
		const newReminderNotice = captainScheduledReminderNoticeId(newReminderId);

		// Queue scans see ONLY epoch 2 sources:
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((n) => n.notice_id).sort()).toEqual(
			[newReminderNotice, newShellNotice].sort(),
		);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map((n) => n.agent_spawn_id)).toEqual([
			newSpawn.agentSpawnId,
		]);

		// Held-back counts see ONLY epoch 1 sources:
		expect(readHeldBackRuntimeNoticeConversationsSync(world.db)).toEqual([
			collector.conversationId,
			collector.conversationId,
		]);
		expect(readHeldBackAgentSpawnNoticeConversationsSync(world.db)).toEqual([collector.conversationId]);

		// Background notice facts mark epoch 1 sources with `reopen`, and do NOT mark epoch 2 sources with `reopen`:
		const beforeQueueBg = readBackgroundNoticeFactsSync(world.db);
		const hasReopen = (kind: string, id: string) =>
			beforeQueueBg.find((f) => f.source_kind === kind && f.source_id === id)?.reasons.some((r) => r.kind === "reopen");
		expect(hasReopen("shell", oldShell.processRef)).toBe(true);
		expect(hasReopen("reminder", oldReminderId)).toBe(true);
		expect(hasReopen("spawn", oldSpawn.agentSpawnId)).toBe(true);
		expect(hasReopen("shell", newShell.processRef)).toBe(false);
		expect(hasReopen("reminder", newReminderId)).toBe(false);
		expect(hasReopen("spawn", newSpawn.agentSpawnId)).toBe(false);

		// Mixed batch with BOTH epoch 1 and epoch 2 sources queues ONLY epoch 2 sources and leaves epoch 1 held:
		const mixedBatch = deliverNoticeSourcesAsInputBatch(world.db, {
			conversation_id: collector.conversationId,
			sources: [
				{ kind: "runtime_notice", id: oldShellNotice },
				{ kind: "runtime_notice", id: newShellNotice },
				{ kind: "runtime_notice", id: oldReminderNotice },
				{ kind: "runtime_notice", id: newReminderNotice },
				{ kind: "agent_spawn", id: oldSpawn.agentSpawnId },
				{ kind: "agent_spawn", id: newSpawn.agentSpawnId },
			],
			render: (notice) => `Notice ${notice.notice_id}`,
			render_agent_spawn: (notice) => `Spawn ${notice.agent_spawn_id}`,
			label_sources: true,
			now: world.tick(),
		});
		expect(mixedBatch).toEqual({ kind: "queued" });

		// Single delivery of epoch-1 source still returns held:
		expect(
			deliverRuntimeNoticeAsInput(world.db, {
				notice_id: oldShellNotice,
				conversation_id: collector.conversationId,
				render: (n) => n.notice_id,
				now: world.tick(),
			}),
		).toEqual({ kind: "held" });

		// Only epoch-2 sources received delivery rows; epoch-1 sources have zero deliveries:
		const runtimeDelivered = (
			world.db.sqlite.prepare("SELECT notice_id FROM captain_runtime_notice_deliveries ORDER BY notice_id").all() as Array<{
				notice_id: string;
			}>
		).map((r) => r.notice_id);
		expect(runtimeDelivered).toEqual([newReminderNotice, newShellNotice].sort());
		const spawnDelivered = (
			world.db.sqlite.prepare("SELECT agent_spawn_id FROM agent_spawn_deliveries ORDER BY agent_spawn_id").all() as Array<{
				agent_spawn_id: string;
			}>
		).map((r) => r.agent_spawn_id);
		expect(spawnDelivered).toEqual([newSpawn.agentSpawnId]);

		// The queued epoch-2 batch command is immediately admissible and can be applied:
		const headId = storage.readAutomaticConversationInputCommandIdSync(world.db, `conversation:${collector.conversationId}`);
		expect(headId).toBeTruthy();
		if (!headId) throw new Error("Expected automatic head command");
		const applied = storage.applyQueuedCommand(world.db, headId, { turn_id: "turn_epoch2_notice_batch" }, world.tick());
		expect(applied.status).toBe("applied");
		expect(applied.applied_turn_id).toBe("turn_epoch2_notice_batch");
		storage.startTurn(world.db, "turn_epoch2_notice_batch", world.tick());
		finishTurn(world, "turn_epoch2_notice_batch", collector.conversationId);

		// Epoch-1 sources remain quietly held in background with `reopen`:
		const afterBg = readBackgroundNoticeFactsSync(world.db);
		expect(afterBg.map((f) => f.source_id).sort()).toEqual(
			[oldReminderId, oldShell.processRef, oldSpawn.agentSpawnId].sort(),
		);
		expect(afterBg.every((f) => f.reasons.some((r) => r.kind === "reopen"))).toBe(true);
		expect(checkAsyncInvariants(world.db).violations).toEqual([]);
	});

	it("skips a pre-restart queued notice command in FIFO while admitting a newer current-epoch notice command behind it", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		storage.prepareSessionRuntimeStartup(world.db, world.tick());
		const collector = addTeammate(world, "collector");

		// Queue an epoch-1 notice command BEFORE restart (never started yet):
		const oldTurn = addTurn(world, collector, "collector_pre_restart_q");
		const oldShell = startAsyncShell(world, oldTurn, "shell_pre_restart_q");
		finishTurn(world, oldTurn, collector.conversationId);
		endShell(world, oldShell.processRef);
		const oldNoticeId = shellExitNoticeId(oldShell.toolInvocationId);
		expect(
			deliverRuntimeNoticeAsInput(world.db, {
				notice_id: oldNoticeId,
				conversation_id: collector.conversationId,
				render: (n) => `Old ${n.notice_id}`,
				now: world.tick(),
			}),
		).toEqual({ kind: "queued" });
		const oldCommandId = (
			world.db.sqlite.prepare("SELECT command_id FROM commands WHERE status='queued' ORDER BY queue_seq LIMIT 1").get() as {
				command_id: string;
			}
		).command_id;

		await cleanRestartWorld(world);

		// Old queued notice command is held by reopen:
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, `conversation:${collector.conversationId}`)).toBeUndefined();

		// Now queue a current-epoch notice command behind it:
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_delegate_behind");
		const newTurn = addTurn(world, collector, "collector_post_restart_q", { parentTurnId: captainTurn });
		const newShell = startAsyncShell(world, newTurn, "shell_post_restart_q");
		finishTurn(world, newTurn, collector.conversationId);
		finishTurn(world, captainTurn, CAPTAIN_HANDLE.conversationId);
		endShell(world, newShell.processRef);
		const newNoticeId = shellExitNoticeId(newShell.toolInvocationId);
		expect(
			deliverRuntimeNoticeAsInput(world.db, {
				notice_id: newNoticeId,
				conversation_id: collector.conversationId,
				render: (n) => `New ${n.notice_id}`,
				now: world.tick(),
			}),
		).toEqual({ kind: "queued" });
		const newCommandId = (
			world.db.sqlite.prepare("SELECT command_id FROM commands WHERE status='queued' ORDER BY queue_seq DESC LIMIT 1").get() as {
				command_id: string;
			}
		).command_id;
		expect(newCommandId).not.toBe(oldCommandId);

		// Automatic queue head skips the reopen-held epoch-1 command and selects the epoch-2 command:
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, `conversation:${collector.conversationId}`)).toBe(newCommandId);

		// Teammate busy explanation distinguishes the epoch-1 reopen-held command from the epoch-2 command:
		const busy = readTeammateBusyReasonsSync(world.db, [collector.teammateId], { heldProcessRefs: new Set() });
		const block = flowRunTeammateBlock(world.db, [collector.teammateId], busy);
		expect(block?.message).toContain(
			`${oldCommandId} | `,
		);
		expect(block?.message).toContain("its results are delivered when the user messages this Teammate");
		expect(block?.message).toContain(`${newCommandId} | `);
		expect(block?.message).toContain("wait for its result to be delivered, then Run again");

		// Applying the epoch-2 command succeeds while the epoch-1 command stays queued & held:
		const applied = storage.applyQueuedCommand(world.db, newCommandId, { turn_id: "turn_epoch2_behind" }, world.tick());
		expect(applied.status).toBe("applied");
		storage.startTurn(world.db, "turn_epoch2_behind", world.tick());
		finishTurn(world, "turn_epoch2_behind", collector.conversationId);
		expect(storage.readCommandByIdSync(world.db, oldCommandId)?.status).toBe("queued");
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, `conversation:${collector.conversationId}`)).toBeUndefined();
		expect(checkAsyncInvariants(world.db).violations).toEqual([]);
	});

	it("still blocks current-epoch inline & queued notices while host close is in progress or an unresolved interrupted Turn exists", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		storage.prepareSessionRuntimeStartup(world.db, world.tick());
		const collector = addTeammate(world, "collector");

		await cleanRestartWorld(world);

		// Current-epoch spawn delivered inline normally:
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_delegate_close");
		const activeTurn = addTurn(world, collector, "collector_epoch2_close", { parentTurnId: captainTurn });
		const spawn = spawnNotifyChild(world, collector, activeTurn, "spawn_epoch2_close");
		endChild(world, spawn.childTurnId);
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, activeTurn).map((n) => n.agent_spawn_id)).toEqual([
			spawn.agentSpawnId,
		]);

		// Once host close begins, even current-epoch inline delivery is blocked immediately:
		storage.beginSessionRuntimeClose(world.db, world.tick());
		expect(
			deliverAgentSpawnNoticesIntoTurn(world.db, {
				turn_id: activeTurn,
				notices: [{ agent_spawn_id: spawn.agentSpawnId, text: "blocked during close" }],
				at: world.tick(),
			}),
		).toEqual([]);
		finishTurn(world, activeTurn, collector.conversationId);
		finishTurn(world, captainTurn, CAPTAIN_HANDLE.conversationId);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(checkAsyncInvariants(world.db).violations).toEqual([]);
	});
});
