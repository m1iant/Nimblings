import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { checkAsyncInvariants } from "../../../../../storage/sessions/asyncInvariantCheck";
import { readBackgroundNoticeFactsSync } from "../../../../../storage/notices/backgroundNoticeFacts";
import { isConversationReopenNoticePendingSync } from "../../../../../storage/conversations/conversationReopenPolicy";
import {
	finishCaller,
	latestNoticeCommand,
	makeScene,
	queueNotice,
	reopenScene,
	type NoticeScene,
} from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { CAPTAIN_HANDLE, addTurn } from "../../../../support/fixtures/storage/teammateIdleFixture";

async function cleanRestart(scene: NoticeScene): Promise<void> {
	storage.beginSessionRuntimeClose(scene.world.db, scene.world.tick());
	storage.completeSessionRuntimeClose(scene.world.db, scene.world.tick());
	await reopenScene(scene);
	storage.prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());
}

describe("FlowRun terminal delivery to Captain across host restarts", () => {
	it("Case 1: automatically queues and admits a FlowRun resumed with flow.continue during the current epoch even if Captain was not messaged since reopen", async () => {
		const scene = await makeScene("flow", "captain");
		finishCaller(scene);
		storage.prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());

		// Pause before restart (as host close / startup recovery does for open FlowRuns):
		expect(
			storage.submitCommand(scene.world.db, {
				command_type: "flow.pause",
				client_command_id: "pause_before_restart",
				flow_run_id: scene.id,
				now: scene.world.tick(),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		await cleanRestart(scene);

		// Captain has not received any user message in this epoch yet:
		expect(isConversationReopenNoticePendingSync(scene.world.db, CAPTAIN_HANDLE.conversationId)).toBe(true);

		// User actively resumes the paused FlowRun in the current epoch, then it finishes:
		expect(
			storage.submitCommand(scene.world.db, {
				command_type: "flow.continue",
				client_command_id: "continue_after_restart",
				flow_run_id: scene.id,
				now: scene.world.tick(),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		scene.end();

		// Notice MUST queue immediately instead of parking in "1 result waiting" (skipped: deferred):
		const queued = queueNotice(scene);
		expect(queued).toMatchObject({ kind: "queued", conversation_id: CAPTAIN_HANDLE.conversationId });

		// And the queue head MUST be immediately admissible (not held back by reopen):
		const noticeCmd = latestNoticeCommand(scene);
		expect(
			storage.readAutomaticConversationInputCommandIdSync(
				scene.world.db,
				`conversation:${CAPTAIN_HANDLE.conversationId}`,
			),
		).toBe(noticeCmd.command_id);

		// Background notice facts must not claim reopen block on this current-epoch flow notice:
		const bgNotices = readBackgroundNoticeFactsSync(scene.world.db);
		const flowBg = bgNotices.find((n) => n.source_kind === "flow" && n.source_id === scene.id);
		expect(flowBg?.reasons.some((r) => r.kind === "reopen")).toBeFalsy();

		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
	});

	it("Case 1b: automatically queues and admits a newly created current-epoch FlowRun even if Captain was not messaged since reopen", async () => {
		const scene = await makeScene("flow", "captain");
		finishCaller(scene);
		storage.prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());
		scene.end();

		await cleanRestart(scene);
		expect(isConversationReopenNoticePendingSync(scene.world.db, CAPTAIN_HANDLE.conversationId)).toBe(true);

		const newFlowId = "flow_notice_epoch2";
		storage.createFlowRun(scene.world.db, {
			flow_run_id: newFlowId,
			graph_snapshot_id: "snapshot_notice",
			created_at: scene.world.tick(),
		});
		storage.markFlowRunRunning(scene.world.db, newFlowId, scene.world.tick());
		expect(
			storage.submitCommand(scene.world.db, {
				command_type: "flow.stop",
				client_command_id: "stop_flow_epoch2",
				flow_run_id: newFlowId,
				now: scene.world.tick(),
			}).kind,
		).toBe("accepted");

		const queued = storage.deliverFlowRunTerminalAsCaptainInput(scene.world.db, {
			flow_run_id: newFlowId,
			render: () => "Epoch 2 flow ended",
			now: scene.world.tick(),
		});
		expect(queued).toMatchObject({ kind: "queued", conversation_id: CAPTAIN_HANDLE.conversationId });
		expect(
			readBackgroundNoticeFactsSync(scene.world.db)
				.find((n) => n.source_kind === "flow" && n.source_id === newFlowId)
				?.reasons.some((r) => r.kind === "reopen"),
		).toBeFalsy();
		// The older epoch-1 FlowRun remains held by the reopen barrier:
		expect(queueNotice(scene)).toEqual({ kind: "skipped", reason: "deferred" });
		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
	});

	it("Case 1c: keeps deferred when an unresumed pre-restart paused FlowRun is only stopped after reopen", async () => {
		const scene = await makeScene("flow", "captain");
		finishCaller(scene);
		storage.prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());

		await cleanRestart(scene);
		expect(isConversationReopenNoticePendingSync(scene.world.db, CAPTAIN_HANDLE.conversationId)).toBe(true);

		// Stopping an old paused FlowRun without resuming it must NOT bypass Captain's reopen gate:
		scene.end();
		expect(queueNotice(scene)).toEqual({ kind: "skipped", reason: "deferred" });
		expect(
			readBackgroundNoticeFactsSync(scene.world.db)
				.find((n) => n.source_kind === "flow" && n.source_id === scene.id)
				?.reasons.some((r) => r.kind === "reopen"),
		).toBe(true);
		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
	});

	it("Case 2: keeps silent (deferred) when the FlowRun had already finished BEFORE the host restart", async () => {
		const scene = await makeScene("flow", "captain");
		finishCaller(scene);
		storage.prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());

		// FlowRun finishes BEFORE the restart, without being delivered yet:
		scene.end();

		await cleanRestart(scene);
		expect(isConversationReopenNoticePendingSync(scene.world.db, CAPTAIN_HANDLE.conversationId)).toBe(true);

		// Must stay deferred on cold reopen so opening an old session does not silently spend tokens:
		expect(queueNotice(scene)).toEqual({ kind: "skipped", reason: "deferred" });

		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
	});

	it("Case 3: does NOT preempt an interrupted Captain turn when FlowRun finishes after restart", async () => {
		const scene = await makeScene("flow", "captain");
		finishCaller(scene);
		storage.prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());

		// Start another Captain turn and interrupt it across restart:
		const activeCaptainTurn = addTurn(scene.world, CAPTAIN_HANDLE, "captain_active");
		storage.startModelCall(scene.world.db, {
			model_call_id: "mc_interrupted",
			turn_id: activeCaptainTurn,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: scene.world.tick(),
		});
		storage.completeModelCall(scene.world.db, {
			model_call_id: "mc_interrupted",
			outcome: "unknown",
			terminal_at: scene.world.tick(),
		});
		storage.interruptSettledTurnForRecovery(scene.world.db, {
			turn_id: activeCaptainTurn,
			terminal_at: scene.world.tick(),
		});

		expect(
			storage.submitCommand(scene.world.db, {
				command_type: "flow.pause",
				client_command_id: "pause_before_interrupted_restart",
				flow_run_id: scene.id,
				now: scene.world.tick(),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		await cleanRestart(scene);

		// Even if FlowRun is resumed and finishes in the new epoch, it must NOT preempt an unresolved interrupted Captain turn:
		expect(
			storage.submitCommand(scene.world.db, {
				command_type: "flow.continue",
				client_command_id: "continue_with_interrupted_turn",
				flow_run_id: scene.id,
				now: scene.world.tick(),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		scene.end();
		expect(queueNotice(scene)).toEqual({ kind: "skipped", reason: "deferred" });

		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
	});

	it("Case 4: still respects an explicit Session Stop pressed by the user", async () => {
		const scene = await makeScene("flow", "captain");
		finishCaller(scene);
		storage.prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());

		const stopped = storage.submitSessionStop(scene.world.db, {
			kind: "stop",
			client_command_id: "explicit_user_stop",
			requested_by: { kind: "user" },
			now: scene.world.tick(),
		});
		expect(stopped.kind).toBe("applied");

		expect(queueNotice(scene)).toEqual({ kind: "skipped", reason: "deferred" });

		expect(checkAsyncInvariants(scene.world.db).violations).toEqual([]);
	});
});
