import { describe, expect, it } from "vitest";
import { prepareSessionRuntimeStartup, settleTurnPaused, readConversationReopenStateSync, recordDueRemindersFiredSync, readCommandQueueStateSync, submitCommand } from "../../../../../storage";
import { runCaptainStartupDeliveries } from "../../../../../server/bootstrap/start";
import { withAsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { createFileSystemToolHandlers } from "../../../../../tools";
import { requestCheckpoint } from "../../../../support/fixtures/server/modelRequestGate.support";
import { waitUntil } from "../../../../support/common/wait";

// Captain resumes a user-paused Turn; Teammate receives a background assignment. Neither opens
// its notice gate. Send now / Run now must capture the outcomes before applying the first real input.
describe("reopen control opening reminder snapshot", () => {
	for (const owner of ["captain", "teammate"] as const) for (const mode of ["send-now", "run-now"] as const) for (const alreadyFired of [false, true]) {
		it(`${owner}/${mode}/already-fired=${alreadyFired}: snapshots the exact owed members before application`, async () => {
			let projectRoot!: string;
			const checkpoint = (id: string) => ({ ...requestCheckpoint(id), arguments_json: { pattern: "__request_checkpoint_no_match__", cwd: projectRoot } });
			await withAsyncKeepWorld({ contextOptions: { extraCapabilities: [{ capability_id: "test.real-files", display_name: "Real files", phase: "phase2", handlers: createFileSystemToolHandlers() }] }, tag: `reopen-${owner}-${mode}-${alreadyFired}`, teammates: [teammateDefinition("worker", "Worker")], script: call => call.turnRequest === 1
				? { tools: [120, 240].map((delay, index) => ({ tool_call_id: `reminder_${index}`, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: delay, note: `SNAPSHOT-REMINDER-${index}` } })) }
				: owner === "captain" ? { tools: [checkpoint("paused_checkpoint")] } : { text: "REMINDERS SET" } }, async world => {
				projectRoot = world.db.session.project_root;
				prepareSessionRuntimeStartup(world.db, world.now());
				const conversation = owner === "captain" ? "conversation_captain" : world.teammates.get("worker")!.conversationId;
				const heldBeforeClose = world.model.holdRequest(call => owner === "captain" && call.turnRequest === 2);
				const original = owner === "captain" ? world.sendCaptain("WORK THEN PAUSE") : world.sendTeammate("worker", "SET REMINDERS");
				void original.catch(() => undefined);
				let pausedTurn: string | undefined;
				if (owner === "captain") {
					pausedTurn = (await heldBeforeClose.entered).turnId!;
					expect(submitCommand(world.db, { command_type: "turn.pause", client_command_id: "pause-old-turn", conversation_id: conversation, turn_id: pausedTurn, now: world.now() }).kind).toBe("accepted");
					heldBeforeClose.release();
					await waitUntil(() => !world.db.sqlite.prepare("SELECT 1 FROM operations WHERE operation_status NOT IN ('finished','crashed')").get(), "the real model finishes before the pause owner settles");
					settleTurnPaused(world.db, pausedTurn, world.now());
					expect((await world.turns(conversation)).find(turn => turn.turn_id === pausedTurn)!.status).toBe("paused");
				} else { await original; await world.waitForAgentsIdle(); }
				let opening: KeepRequest | undefined, following: KeepRequest | undefined;
				let releaseFirst!: () => void, releaseSecond!: () => void;
				const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
				const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
				let continued: KeepRequest | undefined, releaseContinued!: () => void;
				const continuedGate = new Promise<void>(resolve => { releaseContinued = resolve; });
				let replacing = false, assigned = false;
				const copy = await world.snapshotAndRecover(async call => {
					if (owner === "teammate" && call.actorId === "actor_captain") {
						if (!assigned) { assigned = true; return { tools: [{ tool_call_id: "teammate_task", tool_id: "tool:agent.spawn", arguments_json: { prompt: "NONOPENING TEAMMATE TASK", mode: "background", target: { kind: "teammate", teammate_id: "worker" } } }] }; }
						return { text: "CAPTAIN ASSIGNMENT DONE" };
					}
					if (!replacing) { continued = call; await continuedGate; return { text: "OBSOLETE CONTINUED WORK" }; }
					if (!opening) { opening = call; await firstGate; return { tools: [checkpoint("opening_checkpoint")] }; }
					if (call.turnId === opening.turnId) { following = call; await secondGate; }
					return { text: "READ SNAPSHOT" };
				});
				const db = copy.db, scope = `conversation:${conversation}`, service = copy.context.interruptExecutionService!;
				try {
					const reminders = db.sqlite.prepare("SELECT reminder_id,due_at FROM reminders WHERE conversation_id=? ORDER BY due_at,reminder_id").all(conversation) as Array<{reminder_id: string; due_at: string}>;
					expect(reminders).toHaveLength(2); expect(copy.model.requests).toEqual([]);
					if (alreadyFired) expect(recordDueRemindersFiredSync(db, reminders[0]!.due_at)).toEqual([reminders[0]!.reminder_id]);
					if (owner === "captain") {
						expect(submitCommand(db, { command_type: "turn.continue", client_command_id: "continue-old-turn", conversation_id: conversation, turn_id: pausedTurn!, now: copy.now() }).kind).toBe("accepted");
						void Promise.resolve(copy.context.captainInteractionService!.recoverTurn!(pausedTurn!)).catch(() => undefined);
					} else void copy.sendCaptain("ASSIGN WITHOUT OPENING TEAMMATE").catch(() => undefined);
					await waitUntil(() => !!continued, "real prior work or assignment starts without opening this notice gate");
					expect(readConversationReopenStateSync(db, conversation).notice_opening_pending).toBe(true);
					const active = { turn_id: continued!.turnId! };
					replacing = true;
					const result = mode === "send-now" ? service.submit({ client_command_id: "open-now", conversation_id: conversation,
						expected_turn_id: active.turn_id, input_content: { parts: [{ type: "text", text: "OPEN VIA SEND NOW" }] }, now: copy.now() }) : (() => {
						const queued = submitCommand(db, { command_type: owner === "captain" ? "captain.send_message" : "ainode.send_message", client_command_id: "selected-input", conversation_id: conversation, input: { text: "OPEN VIA RUN NOW" }, now: copy.now() });
						if (queued.kind !== "accepted") throw new Error(JSON.stringify(queued));
						return service.submit({ client_command_id: "open-now", queue_scope: scope, target_command_id: queued.command.command_id,
							expected_turn_id: active.turn_id, expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq, now: copy.now() });
					})();
					expect(result.kind, JSON.stringify(result)).toBe("accepted");
					releaseContinued();
					await waitUntil(() => !!opening, "replacement's real opening provider request");
					const applied = db.sqlite.prepare("SELECT event.payload_json FROM events event JOIN commands command ON command.command_id=event.subject_id WHERE event.event_type='command.applied' AND command.client_command_id='open-now'").get() as {payload_json: string};
					expect(JSON.parse(applied.payload_json)).toEqual({ command_type: mode === "send-now" ? "turn.interrupt_and_run" : "queue.item.run_now",
						reopen_fired_reminder_ids: alreadyFired ? [reminders[0]!.reminder_id] : [] });
					const marker = (index: number) => `[Runtime notice, not a user message] Reminder ${reminders[index]!.reminder_id}`;
					const has = (call: KeepRequest, index: number) => call.request.input.some(item => item.text.includes(marker(index)));
					// The ordinary notice subscriber may already have claimed an older fired member
					// as a queued input. Assert its real recorded carrier rather than presuming inline delivery.
					const inlineFirst = db.sqlite.prepare("SELECT 1 FROM captain_runtime_notice_deliveries d JOIN conversation_items i ON i.item_id=d.item_id WHERE d.notice_id=? AND i.producer_turn_id=?").get(`reminder_${reminders[0]!.reminder_id}`, opening!.turnId!);
					expect(has(opening!, 0)).toBe(!!inlineFirst); expect(has(opening!, 1)).toBe(false);
					// Cross the actual source outcome after command.applied, with the opening request still held.
					expect(recordDueRemindersFiredSync(db, reminders[1]!.due_at)).toEqual(alreadyFired ? [reminders[1]!.reminder_id] : reminders.map(m => m.reminder_id));
					releaseFirst(); await waitUntil(() => !!following, "the opening Turn's actual tool-result request");
					expect(has(following!, 1)).toBe(false); expect(has(following!, 0)).toBe(!!inlineFirst);
					releaseSecond(); await service.waitForIdle(); await copy.waitForAgentsIdle(); await copy.waitForCaptainIdle();
					await runCaptainStartupDeliveries(copy.context); await copy.waitForAgentsIdle(); await copy.waitForCaptainIdle();
					await waitUntil(() => copy.model.requests.some(call => call.turnId !== opening!.turnId && has(call, 1)), "later reminder has its own notice carrier");
					for (const [index, reminder] of reminders.entries()) {
						expect(db.sqlite.prepare("SELECT COUNT(*) n FROM captain_runtime_notice_deliveries WHERE notice_id=?").get(`reminder_${reminder.reminder_id}`)).toEqual({ n: 1 });
						expect(copy.model.requests.some(call => has(call, index)), "every recorded reminder reaches an actual provider request").toBe(true);
					}
					copy.assertSound();
				} finally { releaseContinued(); releaseFirst(); releaseSecond(); await service.waitForIdle(); }
			});
		});
	}
});
