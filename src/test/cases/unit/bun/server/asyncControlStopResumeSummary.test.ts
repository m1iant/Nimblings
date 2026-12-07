import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { confirmShellProcessEndedCommand, postSessionStopRoute } from "../../../../../server";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { captainScheduledReminderNoticeId } from "../../../../../core";
import { listSessionStopActionsSync, readSessionExecutionStateSync } from "../../../../../storage";
import { isConversationDeferredSync } from "../../../../../storage/sessions/sessionStopDeferral";
import { testTime } from "../../../../support/common/testTime";
import { RESUME_REMINDER, queueControl, resumeStopped, scanResume, settleResume, summaryDeliveries, turnSummaries, withStopResumeScene } from "../../../../support/fixtures/server/stopResumeSummary.support";
import { createKeepShellStopControl, keepPidAlive, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { waitUntil } from "../../../../support/common/wait";

describe("behavior 2: explicit Resume opens Stop's summary hold", () => {
	it.each(["captain", "reviewer"] as const)("%s's first retry request receives its own full report; duplicate Resume does not deliver twice", async (owner) => {
		await withStopResumeScene({ owner }, async ({ world, sourceTurnId, conversationId, actionId, reminderId: reminderId }) => {
			world.clock.advanceBy(121_000); await scanResume(world);
			expect(world.model.requests).toEqual([]);
			const commandId = world.ids.next("resume_once");
			expect(await resumeStopped(world, sourceTurnId, owner, commandId)).toMatchObject({ status: "completed" });
			await settleResume(world);
			const retry = (await world.turns(conversationId)).find((turn) => turn.retry_of_turn_id === sourceTurnId)!;
			const source = (await world.turns(conversationId)).find((turn) => turn.turn_id === sourceTurnId)!;
			expect(retry).toMatchObject({ input_item_id: source.input_item_id, status: "completed" });
			const call = world.model.requests.find((entry) => entry.turnId === retry.turn_id)!;
			const summaries = turnSummaries(world, call);
			expect.soft(summaries.map((summary) => summary.body.reminder ?? false), "Resume must deliver, not merely remind").toEqual([false]);
			expect.soft(summaries[0]?.body.stop_action_ids).toEqual([actionId]);
			expect.soft(summaries[0]?.input.text).toBe(summaries[0]?.body.text);
			expect.soft(summaries[0]?.input.text).toContain("This report covers your conversation only.");
			expect.soft(summaries[0]?.input.text).toContain("1 reminder(s).");
			if (owner !== "captain") expect.soft(summaries[0]?.input.text).not.toContain("Flows cancelled:");
			expect.soft(summaryDeliveries(world, conversationId)).toEqual([{ item_id: summaries[0]?.input.provenance?.ref, producer_turn_id: retry.turn_id, counts: 1 }]);
			expect.soft(isConversationDeferredSync(world.db, conversationId)).toBe(false);
			await scanResume(world);
			const receipt = world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").get(captainScheduledReminderNoticeId(reminderId)) as { item_id: string } | null;
			expect.soft(receipt, "the old source has an actual delivery receipt").not.toBeNull();
			const noticeCalls = world.model.requests.filter((entry) => entry.turnId !== retry.turn_id && entry.request.input.some((item) => item.provenance?.ref === (receipt?.item_id ?? "missing_reminder_delivery") && item.text.includes(RESUME_REMINDER)));
			expect.soft(noticeCalls.length, "the held reminder reaches a later actual request").toBeGreaterThan(0);
			if (noticeCalls.length) {
				expect(noticeCalls[0]!.index).toBeGreaterThan(call.index);
				const terminal = world.db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.terminal' AND subject_id=?").get(retry.turn_id) as { event_seq: number };
				const noticeReady = world.db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.ready' AND subject_id=?").get(noticeCalls[0]!.turnId!) as { event_seq: number };
				expect(noticeReady.event_seq, "the actual reminder notice Turn starts after the retry completed").toBeGreaterThan(terminal.event_seq);
			}
			const requests = world.model.requests.length;
			expect(await resumeStopped(world, sourceTurnId, owner, commandId)).toMatchObject({ status: "already_applied" });
			await settleResume(world);
			expect(world.model.requests).toHaveLength(requests);
			expect((await world.turns(conversationId)).filter((turn) => turn.retry_of_turn_id === sourceTurnId)).toHaveLength(1);
			expect.soft(summaryDeliveries(world, conversationId)).toHaveLength(1);
		});
	}, testTime(60_000));

	it.each([false, true])("a failed retry keeps its summary only after an ordinary answer (answered=%s)", async (answered) => {
		await withStopResumeScene({ script: (call) => answered && call.turnRequest === 1 ? { tools: [{ tool_call_id: "read_checkpoint", tool_id: "tool:file.read", arguments_json: { path: "checkpoint.txt" } }] } : { fail: { code: "provider_bad_request", message: "owned failure before this answer" } } }, async ({ world, sourceTurnId, conversationId, owner }) => {
			writeFileSync(join(world.db.session.project_root, "checkpoint.txt"), "real tool checkpoint");
			await resumeStopped(world, sourceTurnId, owner); await settleResume(world);
			const retry = (await world.turns()).find((turn) => turn.retry_of_turn_id === sourceTurnId)!;
			expect(retry.status).toBe("failed");
			const requests = world.model.requests.filter((entry) => entry.turnId === retry.turn_id);
			expect(requests).toHaveLength(answered ? 2 : 1);
			expect.soft(turnSummaries(world, requests[0]!).map((summary) => summary.body.reminder ?? false)).toEqual([false]);
			expect.soft(summaryDeliveries(world, conversationId).map((delivery) => delivery.counts)).toEqual([answered ? 1 : 0]);
			expect.soft(isConversationDeferredSync(world.db, conversationId)).toBe(!answered);
			if (!answered) { world.clock.advanceBy(121_000); await scanResume(world); expect(world.model.requests).toHaveLength(1); }
		});
	}, testTime(60_000));

	it("one unanswered Resume plus two unanswered messages exhaust exactly three attempts; the fourth message adds none", async () => {
		await withStopResumeScene({ script: () => ({ fail: { code: "provider_bad_request", message: "owned unanswered failure" } }) }, async ({ world, sourceTurnId, conversationId, owner }) => {
			await resumeStopped(world, sourceTurnId, owner); await settleResume(world);
			expect.soft(summaryDeliveries(world, conversationId).map((row) => row.counts)).toEqual([0]);
			for (const attempt of [2, 3]) {
				await world.sendCaptain(`REAL INPUT ATTEMPT ${attempt}`); await settleResume(world);
				expect.soft(summaryDeliveries(world, conversationId).map((row) => row.counts)).toEqual(Array<number>(attempt).fill(0));
				expect.soft(isConversationDeferredSync(world.db, conversationId)).toBe(attempt < 3);
			}
			const beforeNotice = world.model.requests.length;
			world.clock.advanceBy(121_000); await scanResume(world);
			expect(world.model.requests.slice(beforeNotice).some((call) => call.request.input.some((item) => item.text.includes(RESUME_REMINDER))), "after exhaustion the old reminder actually reaches the adapter").toBe(true);
			await world.sendCaptain("FOURTH REAL INPUT"); await settleResume(world);
			expect.soft(summaryDeliveries(world, conversationId)).toHaveLength(3);
			expect.soft(turnSummaries(world, world.model.requests.at(-1)!)).toEqual([]);
		});
	}, testTime(60_000));

	it.each(["release", "continue"] as const)("successful %s without applying a new message does not open the hold", async (control) => {
		await withStopResumeScene({}, async ({ world, conversationId }) => {
			const before = (await world.turns()).map((turn) => turn.turn_id);
			if (control === "release") await queueControl(world, conversationId, "release");
			else for (const action of ["pause", "continue"] as const) {
				const response = await postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action }, {
					client_command_id: world.ids.next(action), payload: { expected_control_sequence: readSessionExecutionStateSync(world.db).control_sequence, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
				});
				expect(response.body).toMatchObject({ status: "completed" });
			}
			world.clock.advanceBy(121_000); await scanResume(world);
			expect(world.model.requests).toEqual([]);
			expect((await world.turns()).map((turn) => turn.turn_id)).toEqual(before);
			expect(summaryDeliveries(world, conversationId)).toEqual([]);
			expect(isConversationDeferredSync(world.db, conversationId)).toBe(true);
		});
	}, testTime(60_000));

	it("Q1: Resume of a real unanswered notification input delivers a full report and is a legal explicit opening", async () => {
		await withStopResumeScene({ noticeInput: true }, async ({ world, sourceTurnId, conversationId, owner }) => {
			await resumeStopped(world, sourceTurnId, owner); await settleResume(world);
			const retry = (await world.turns()).find((turn) => turn.retry_of_turn_id === sourceTurnId)!;
			const call = world.model.requests.find((request) => request.turnId === retry.turn_id)!;
			expect.soft(turnSummaries(world, call).map((summary) => summary.body.reminder ?? false)).toEqual([false]);
			expect.soft(summaryDeliveries(world, conversationId).map((row) => row.counts)).toEqual([1]);
			expect.soft(isConversationDeferredSync(world.db, conversationId)).toBe(false);
			world.assertSound();
		});
	}, testTime(60_000));

	it("successful Confirm after cleanup completes does not deliver the pending report or open its notice hold", async () => {
		const control = createKeepShellStopControl();
		await withAsyncKeepWorld({ tag: "stop-resume-confirm-not-opening", stopControl: control, script: (call) => call.index === 0 ? { tools: [{
			tool_call_id: "confirm_owned_process", tool_id: "tool:shell.exec", arguments_json: {
				command: "echo $$ > confirm.pid; while [ ! -f confirm-ended ]; do sleep 0.05; done", mode: "background",
			},
		}] } : { text: "Background work started." } }, async (world) => {
			await world.sendCaptain("START CONFIRMABLE WORK"); await settleResume(world);
			const pidFile = join(world.db.session.project_root, "confirm.pid");
			await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "owned process PID");
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			expect(keepPidAlive(pid)).toBe(true);
			const process = world.db.sqlite.prepare("SELECT process_ref,origin_tool_invocation_id FROM shell_processes").get() as { process_ref: string; origin_tool_invocation_id: string };
			control.modes.set(process.process_ref, "fail");
			expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "kill" }, killBody("confirm_not_opening_kill"))).body.status).toBe("applied");
			await waitUntil(() => listSessionStopActionsSync(world.db)[0]?.phase === "completed_with_failures", "the Kill cleanup is complete, not blocking admission");
			await world.context.shellProcessExitObserver!.close();
			writeFileSync(join(world.db.session.project_root, "confirm-ended"), "end");
			await waitUntil(() => !keepPidAlive(pid), "the actual owned process exited before user confirmation");
			const before = world.model.requests.length;
			const turns = (await world.turns()).map((turn) => turn.turn_id);
			expect(await confirmShellProcessEndedCommand(world.context, { operationId: process.origin_tool_invocation_id,
				clientCommandId: "confirm_not_opening", requestedBy: { actorId: "actor_captain" }, at: world.now() })).toMatchObject({ status: "completed" });
			expect(world.db.sqlite.prepare("SELECT operation_id FROM events WHERE event_type='shell_process.end_confirmed'").all()).toEqual([{ operation_id: process.process_ref }]);
			await scanResume(world);
			expect(world.model.requests).toHaveLength(before);
			expect((await world.turns()).map((turn) => turn.turn_id)).toEqual(turns);
			expect(summaryDeliveries(world, "conversation_captain")).toEqual([]);
			expect(isConversationDeferredSync(world.db, "conversation_captain")).toBe(true);
		});
	}, testTime(60_000));
});
