import { afterEach, describe, expect, it, vi } from "vitest";
import * as storage from "../../../../../storage";
import { checkAsyncInvariants } from "../../../../../storage/sessions/asyncInvariantCheck";
import { scheduleReminderInTx } from "../../../../../storage/notices/reminderFactOwner";
import { deliverRuntimeNoticesIntoTurn } from "../../../../../storage/notices/captainRuntimeNoticeFactOwner";
import { pauseFlowRunAtSafeBoundaryInTx, continueFlowRunFromPauseInTx } from "../../../../../storage/sessions/executionDependencyFactOwner";
import { addAdmissionFlow } from "../../../../support/fixtures/storage/admissionRuleMatrix";
import { addTurn, startTool, finishTool, finishTurn } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { makeScene, finishCaller, queueNotice, latestNoticeCommand } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support/index";

// Counterexamples change only the production gates. The checker reads independent rows and event prefixes.
const mutation = vi.hoisted(() => ({ set: false, delivery: false }));
vi.mock("../../../../../storage/notices/reminderFlowPolicy", async importOriginal => {
	const actual = await importOriginal<typeof import("../../../../../storage/notices/reminderFlowPolicy")>();
	return { ...actual,
		readReminderSetFlowRunBlockSync: (...args: Parameters<typeof actual.readReminderSetFlowRunBlockSync>) => mutation.set ? undefined : actual.readReminderSetFlowRunBlockSync(...args),
		readReminderNoticeFlowRunBlockSync: (...args: Parameters<typeof actual.readReminderNoticeFlowRunBlockSync>) => mutation.delivery ? undefined : actual.readReminderNoticeFlowRunBlockSync(...args),
		readReminderCommandFlowRunBlockSync: (...args: Parameters<typeof actual.readReminderCommandFlowRunBlockSync>) => mutation.delivery ? undefined : actual.readReminderCommandFlowRunBlockSync(...args),
	};
});
afterEach(() => { mutation.set = false; mutation.delivery = false; });

describe("reminder Flow final writers and independent event-prefix evidence", () => {
	it("a new bound reminder is rejected without rows or quota changes; disabling that cell is detected independently", async () => {
		const scene = await makeScene("reminder", "teammate"), { world } = scene;
		finishCaller(scene);
		const flowRun = addAdmissionFlow(world, [scene.owner.teammateId]);
		const turn = addTurn(world, scene.owner, "attempt");
		const tool = startTool(world, turn, "bound_attempt", "tool:captain.reminder_set", { note: "new", delay_seconds: 600 });
		const attempt = () => world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool,
			conversation_id: scene.owner.conversationId, turn_id: turn, note: "new", delay_seconds: 600, now: world.tick() }));
		const rows = () => world.db.sqlite.prepare("SELECT * FROM reminders ORDER BY reminder_id").all();
		const before = rows();
		expect(attempt()).toEqual({ kind: "flow_reserved", flow_run_id: flowRun, flow_status: "running" });
		expect(rows()).toEqual(before);
		mutation.set = true;
		const wrong = attempt();
		expect(wrong.kind).toBe("scheduled");
		expect(() => expect(wrong).toMatchObject({ kind: "flow_reserved" })).toThrow();
		finishTool(world, tool, { reminder_id: tool });
		const report = checkAsyncInvariants(world.db);
		expect(report.violations.filter(row => row.code === "reminder_set_during_bound_flow")).toMatchObject([
			{ subject_id: tool, recipient_conversation_id: scene.owner.conversationId, evidence: { flow_run_id: flowRun, flow_status_at_event: "running" } },
		]);
		// Today's terminal Flow must not erase an illegal acceptance earlier in its event prefix.
		expect(storage.submitCommand(world.db, { command_type: "flow.stop", client_command_id: "stop", flow_run_id: flowRun, now: world.tick() }).kind).toBe("accepted");
		expect(checkAsyncInvariants(world.db).violations.filter(row => row.code === "reminder_set_during_bound_flow")).toEqual(
			report.violations.filter(row => row.code === "reminder_set_during_bound_flow"));
		mutation.set = false;
		const legalTool = startTool(world, turn, "after_flow", "tool:captain.reminder_set", { note: "after", delay_seconds: 600 });
		expect(world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: legalTool, conversation_id: scene.owner.conversationId,
			turn_id: turn, note: "after", delay_seconds: 600, now: world.tick() })).kind).toBe("scheduled");
		// A terminal event before call admission already proves legality, even before its result exists.
		const after = checkAsyncInvariants(world.db);
		expect([...after.violations, ...after.undecidable].filter(row => row.subject_id === legalTool)).toEqual([]);
		finishTool(world, legalTool, { reminder_id: legalTool });
	});

	it("selection while paused, then a real Continue before apply, rechecks the changed fact at the actual writer", async () => {
		const scene = await makeScene("reminder", "teammate"), { world } = scene;
		finishCaller(scene);
		const flowRun = addAdmissionFlow(world, [scene.owner.teammateId]);
		scene.end(); queueNotice(scene);
		world.db.transaction(tx => pauseFlowRunAtSafeBoundaryInTx(tx, flowRun, world.tick()));
		const command = latestNoticeCommand(scene), scope = `conversation:${scene.owner.conversationId}`;
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, scope)).toBe(command.command_id);
		world.db.transaction(tx => continueFlowRunFromPauseInTx(tx, flowRun, world.tick()));
		const held = storage.applyQueuedCommand(world.db, command.command_id, { turn_id: "must_wait" }, world.tick());
		expect(held.applied_turn_id).toBeNull();
		expect(world.db.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id='must_wait'").get()).toBeNull();
		mutation.delivery = true;
		const wrong = storage.applyQueuedCommand(world.db, command.command_id, { turn_id: "wrong_notice_turn" }, world.tick());
		expect(wrong.applied_turn_id).toBe("wrong_notice_turn");
		expect(() => expect(wrong.applied_turn_id).toBeNull()).toThrow();
		const findings = checkAsyncInvariants(world.db).violations.filter(row => row.code === "reminder_notice_during_bound_flow");
		expect(findings).toMatchObject([{ subject_id: scene.id.slice("reminder_".length), evidence: { flow_run_id: flowRun, item_id: command.input_item_id } }]);
	});

	it("a later live Turn cannot steal the original caller's inline reminder, including after Flow pause", async () => {
		const scene = await makeScene("reminder", "teammate"), { world } = scene;
		finishCaller(scene);
		const flowRun = addAdmissionFlow(world, [scene.owner.teammateId]);
		scene.end();
		const turn = addTurn(world, scene.owner, "inline");
		const deliver = () => deliverRuntimeNoticesIntoTurn(world.db, { turn_id: turn, notice_ids: [scene.id], render: () => "Due reminder", at: world.tick() });
		expect(deliver()).toEqual([]);
		expect(world.db.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries").all()).toEqual([]);
		world.db.transaction(tx => pauseFlowRunAtSafeBoundaryInTx(tx, flowRun, world.tick()));
		expect(deliver()).toEqual([]);
		expect(checkAsyncInvariants(world.db).violations.filter(row => row.code.includes("bound_flow"))).toEqual([]);
		finishTurn(world, turn, scene.owner.conversationId);
	});

	it("Run now and Guide reject before interrupting the current node Turn or consuming the carrier", async () => {
		const scene = await makeScene("reminder", "teammate"), { world } = scene;
		finishCaller(scene);
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: scene.owner.teammateId }] } })
			.start("start").aiNode("work", { initial_prompt: "Work", context_mode: "fresh", teammate_ref: { teammateId: scene.owner.teammateId } })
			.end("end").edge("in", "start", "work").edge("out", "work", "end").build();
		storage.createGraphWithSnapshot(world.db, { graph_id: "node_graph", graph_snapshot_id: "node_snapshot",
			graph_json: graphSnapshotDocument(graph), created_at: world.tick() });
		storage.createFlowRun(world.db, { flow_run_id: "node_flow", graph_snapshot_id: "node_snapshot", created_at: world.tick() });
		storage.markFlowRunRunning(world.db, "node_flow", world.tick()); scene.end(); queueNotice(scene);
		storage.createNodeRun(world.db, { node_run_id: "node", flow_run_id: "node_flow", graph_node_id: "work", status: "ready", created_at: world.tick() });
		storage.startNodeRun(world.db, "node", world.tick());
		const { turn_id: turn } = storage.createAINodeTurn(world.db, { node_run_id: "node", prompt: "Work", teammate_id: scene.owner.teammateId,
			turn_id: "node_turn", created_at: world.tick() });
		storage.startTurn(world.db, turn, world.tick());
		const command = latestNoticeCommand(scene);
		const queueScope = `conversation:${scene.owner.conversationId}`;
		const base = { queue_scope: queueScope, target_command_id: command.command_id, expected_turn_id: turn,
			expected_snapshot_event_seq: storage.readCommandQueueStateSync(world.db, queueScope).snapshot_event_seq };
		const events = () => world.db.sqlite.prepare("SELECT event_seq,event_type,payload_json FROM events ORDER BY event_seq").all();
		const before = events();
		const run = storage.submitQueueRunNowCommand(world.db, { ...base, expected_node_run_id: "node", client_command_id: "run_notice", now: world.tick() }, { runtimeAvailable: true });
		const guide = storage.submitQueueGuideCommand(world.db, { ...base, client_command_id: "guide_notice", expected_input_item_id: command.input_item_id!, now: world.tick() }, { modelBackedRuntime: true });
		for (const result of [run, guide]) expect(result).toMatchObject({ kind: "rejected", code: "reminder_notice_held_by_flow" });
		expect(events()).toEqual(before);
		expect(storage.readCommandByIdSync(world.db, command.command_id)).toEqual(command);
		expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turn)).toEqual({ status: "running" });
		expect(storage.readTeammateBusyReasonsSync(world.db, [scene.owner.teammateId], { heldProcessRefs: new Set() }).get(scene.owner.teammateId)).toEqual([
			expect.objectContaining({ kind: "turn_running", object_id: turn }),
		]);
	});

	it("pausing a bound Flow does not open a reminder held by an earlier direct Interrupt", async () => {
		const scene = await makeScene("reminder", "teammate"), { world } = scene;
		expect(storage.submitCommand(world.db, { command_type: "conversation.interrupt", client_command_id: "interrupt",
			conversation_id: scene.owner.conversationId, expected_turn_id: scene.caller, now: world.tick() }).kind).toBe("accepted");
		const flowRun = addAdmissionFlow(world, [scene.owner.teammateId]); scene.end(); queueNotice(scene);
		const command = latestNoticeCommand(scene), scope = `conversation:${scene.owner.conversationId}`;
		world.db.transaction(tx => pauseFlowRunAtSafeBoundaryInTx(tx, flowRun, world.tick()));
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, scope)).toBeUndefined();
		expect(storage.applyQueuedCommand(world.db, command.command_id, { turn_id: "still_held" }, world.tick()).applied_turn_id).toBeNull();
		const user = storage.submitCommand(world.db, { command_type: "ainode.send_message", client_command_id: "person",
			conversation_id: scene.owner.conversationId, input: { text: "continue" }, now: world.tick() });
		if (user.kind !== "accepted") throw new Error(JSON.stringify(user));
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, scope)).toBe(user.command.command_id);
		expect(storage.applyQueuedCommand(world.db, user.command.command_id, { turn_id: "opened" }, world.tick()).applied_turn_id).toBe("opened");
		storage.startTurn(world.db, "opened", world.tick()); finishTurn(world, "opened", scene.owner.conversationId);
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, scope)).toBe(command.command_id);
		world.db.transaction(tx => continueFlowRunFromPauseInTx(tx, flowRun, world.tick()));
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, scope)).toBeUndefined();
	});
});
