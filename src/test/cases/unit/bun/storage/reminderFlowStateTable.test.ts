import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { readNoticeWake } from "../../../../../server/captain/captainFlowRunWait";
import { readQueuedApplicationBlock } from "../../../../../storage/commands/commandQueueApplicationPolicy";
import { readUndeliveredRuntimeNoticesForQueueSync, readUndeliveredRuntimeNoticesForTurnSync, readHeldBackRuntimeNoticeConversationsSync } from "../../../../../storage/notices/captainRuntimeNoticeFactOwner";
import { pauseFlowRunAtSafeBoundaryInTx, continueFlowRunFromPauseInTx } from "../../../../../storage/sessions/executionDependencyFactOwner";
import { scheduleReminderInTx, recordDueRemindersFiredSync } from "../../../../../storage/notices/reminderFactOwner";
import { addAdmissionFlow } from "../../../../support/fixtures/storage/admissionRuleMatrix";
import { makeScene, finishCaller, queueNotice, latestNoticeCommand, type NoticeScene } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { addTurn, startTool, finishTool, finishTurn } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support/index";

// Coordinates/times come from the writer's raw facts; eligibility expectations below are literal business cells.
function reminderNotice(scene: NoticeScene, reminderId: string, caller = scene.caller) {
	const fact = scene.world.db.sqlite.prepare("SELECT reminder_id,note,created_at,due_at,outcome_at AS fired_at FROM reminders WHERE reminder_id=?").get(reminderId) as {
		reminder_id: string; note: string; created_at: string; due_at: string; fired_at: string;
	};
	return { ...fact, source_kind: "reminder", notice_id: `reminder_${reminderId}`, ended_at: fact.fired_at,
		caller_turn_id: caller, caller_turn_status: "completed", caller_conversation_id: scene.owner.conversationId };
}
const phases = [
	{ name: "running", boundTeammateHeld: true }, { name: "paused", boundTeammateHeld: false },
	{ name: "continued", boundTeammateHeld: true }, { name: "terminal", boundTeammateHeld: false },
] as const;
describe("reminder eligibility follows the Run snapshot through every Flow state", () => {
	for (const receiver of ["captain", "teammate"] as const) for (const bound of [false, true]) for (const queued of [false, true])
		it(`${receiver}/bound=${bound}/${queued ? "queued" : "owed"}: running, paused, continued, terminal`, async () => {
			const scene = await makeScene("reminder", receiver), { world, owner } = scene;
			finishCaller(scene);
			const flowRun = addAdmissionFlow(world, bound ? [owner.teammateId || "other"] : []);
			// Reverse the current Graph's binding after Run. Only its original immutable snapshot governs this Flow.
			const edited = createGraphFixtureBuilder({ contract: { teammate_refs: bound ? [] : [{ teammateId: owner.teammateId || "other" }] } })
				.start("start").end("end").edge("edge", "start", "end").build();
			storage.createGraphSnapshot(world.db, { graph_id: "graph_admission", graph_snapshot_id: "edited",
				graph_json: graphSnapshotDocument(edited), created_at: world.tick() });
			scene.end();
			const notice = reminderNotice(scene, scene.id.slice("reminder_".length));
			if (queued) queueNotice(scene);
			const command = queued ? latestNoticeCommand(scene) : undefined;
			const scope = `conversation:${owner.conversationId}`;
			for (const phase of phases) {
				if (phase.name === "paused") expect(world.db.transaction(tx => pauseFlowRunAtSafeBoundaryInTx(tx, flowRun, world.tick()))).toEqual({ status: "paused" });
				if (phase.name === "continued") world.db.transaction(tx => continueFlowRunFromPauseInTx(tx, flowRun, world.tick()));
				if (phase.name === "terminal") expect(storage.submitCommand(world.db, { command_type: "flow.stop", client_command_id: "end", flow_run_id: flowRun, now: world.tick() }).kind).toBe("accepted");
				const held = receiver === "teammate" && bound && phase.boundTeammateHeld;
				// A Flow-held result may acquire a queued carrier. It cannot enter a request or start that carrier.
				expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, receiver), phase.name).toEqual(queued ? [] : [notice]);
				expect(readUndeliveredRuntimeNoticesForTurnSync(world.db, scene.caller), phase.name).toEqual(!queued && !held ? [notice] : []);
				const busy = receiver === "captain" || held ? [] : [[owner.teammateId, queued ? [{
					kind: "queued_command", object_id: command!.command_id, conversation_id: owner.conversationId, queue_scope: scope,
					state: "ainode.send_message", description: `Command ${command!.command_id} (ainode.send_message) is accepted and queued; no Turn has been made from it yet.`,
				}] : [{ kind: "notice_owed", object_id: scene.id, conversation_id: owner.conversationId, state: "reminder",
					description: `Reminder ${notice.reminder_id} came due and its notice ${scene.id} has not been delivered yet.` }]]];
				expect([...storage.readTeammateBusyReasonsSync(world.db, receiver === "teammate" ? [owner.teammateId] : [], { heldProcessRefs: new Set() })], phase.name).toEqual(busy);
				expect(storage.readAutomaticConversationInputCommandIdSync(world.db, scope), phase.name).toEqual(queued && !held ? command!.command_id : undefined);
				// The newly ended Flow itself wakes Captain inline before a queued reminder is reported.
				const reported = new Set<string>();
				expect(readNoticeWake(world.db, scene.caller, new Set(), reported), phase.name).toEqual(held ? undefined
					: !queued || phase.name === "terminal" ? { reason: "runtime_notice", delivery_target: "turn" }
					: receiver === "captain" ? { reason: "runtime_notice", delivery_target: "captain_queue" } : undefined);
				expect([...reported], phase.name).toEqual(queued && !held && receiver === "captain" && phase.name !== "terminal" ? [command!.command_id] : []);
				expect(readHeldBackRuntimeNoticeConversationsSync(world.db), phase.name).toEqual([]);
				if (command) expect(readQueuedApplicationBlock(world.db, command), phase.name).toEqual(held ? { kind: "wait" } : null);
				if (command) expect(storage.readCommandByIdSync(world.db, command.command_id)).toEqual(command);
			}
		});
});

describe("Stop's reminder boundary excludes reminders created by later work", () => {
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: only the later reminder is deliverable; the old fired reminder remains held`, async () => {
		const scene = await makeScene("reminder", receiver), { world, owner } = scene;
		expect(storage.submitSessionStop(world.db, { kind: "stop", client_command_id: "stop", requested_by: { kind: "user" }, now: world.tick() }).kind).toBe("applied");
		const caller = addTurn(world, owner, "later");
		const tool = startTool(world, caller, "later_reminder", "tool:captain.reminder_set", { note: "later", delay_seconds: 600 });
		const scheduled = world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool, conversation_id: owner.conversationId,
			turn_id: caller, note: "later", delay_seconds: 600, now: world.tick() }));
		if (scheduled.kind !== "scheduled") throw new Error(JSON.stringify(scheduled));
		finishTool(world, tool, { reminder_id: tool }); finishTurn(world, caller, owner.conversationId);
		world.advanceTo(scheduled.due_at); recordDueRemindersFiredSync(world.db, world.tick());
		const later = { ...scene, id: scheduled.notice_id, caller };
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, receiver)).toEqual([reminderNotice(later, tool, caller)]);
		expect(readUndeliveredRuntimeNoticesForTurnSync(world.db, caller)).toEqual([reminderNotice(later, tool, caller)]);
		const reported = new Set<string>();
		expect(readNoticeWake(world.db, caller, new Set(), reported)).toEqual({ reason: "runtime_notice", delivery_target: "turn" });
		expect([...reported]).toEqual([]);
		expect(readHeldBackRuntimeNoticeConversationsSync(world.db)).toEqual([owner.conversationId]);
		queueNotice(later);
		expect(world.db.sqlite.prepare("SELECT notice_id,item_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all()).toEqual([
			{ notice_id: scheduled.notice_id, item_id: latestNoticeCommand(later).input_item_id },
		]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, receiver)).toEqual([]);
		expect(readHeldBackRuntimeNoticeConversationsSync(world.db)).toEqual([owner.conversationId]);
		expect(readUndeliveredRuntimeNoticesForTurnSync(world.db, caller)).toEqual([]);
		expect(readNoticeWake(world.db, caller, new Set(), reported)).toEqual(receiver === "captain"
			? { reason: "runtime_notice", delivery_target: "captain_queue" } : undefined);
		expect([...reported]).toEqual(receiver === "captain" ? [latestNoticeCommand(later).command_id] : []);
	});
});
