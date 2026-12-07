import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { finishCaller, makeScene, queueNotice, latestNoticeCommand, failNoticeCarrier, type NoticeSource } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { addNodeTurn } from "../../../../support/fixtures/storage/nodeTurnFixture";
import { startAsyncShell, endShell, addTurn } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { holdQueueInTx } from "../../../../../storage/commands/queueManagementFactOwner";
import { interruptSettledTurnForRecovery } from "../../../../../storage/conversations/turnWriter";
import { addTeammate } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { addAdmissionFlow } from "../../../../support/fixtures/storage/admissionRuleMatrix";
import { pauseFlowRunAtSafeBoundaryInTx, continueFlowRunFromPauseInTx } from "../../../../../storage/sessions/executionDependencyFactOwner";

// The first commit asserts the new read contract through the existing storage
// entrypoint, so missing functionality is a runtime assertion, not a TS/import error.
function read(db: storage.SessionDbHandle): Array<{ id: string; source_kind: string; source_id: string; state: string; recipient: { conversation_id: string }; reasons: Array<{ kind: string }> }> {
	const reader = Reflect.get(storage, "readBackgroundNoticeFactsSync");
	expect(typeof reader).toBe("function");
	return reader(db);
}
const cases: Array<{ source: NoticeSource; receiver: "captain" | "teammate" }> = (["background_shell", "detached_shell", "reminder", "spawn"] as const).flatMap(source => (["captain", "teammate"] as const).map(receiver => ({ source, receiver })));
cases.push({ source: "flow", receiver: "captain" });

describe("background notice inventory keeps delivery and pending execution distinct", () => {
	for (const queued of [false, true]) it(`a bound reminder exposes the actual Flow gate before and after enqueue (queued=${queued})`, async () => {
		const scene = await makeScene("reminder", "teammate"), { world } = scene;
		finishCaller(scene); scene.end(); if (queued) queueNotice(scene);
		const flowRun = addAdmissionFlow(world, [scene.owner.teammateId]);
		const reasons = () => {
			const before = world.db.sqlite.prepare("SELECT total_changes() n").get();
			// Ending the Flow legitimately adds its own result notice; inspect this exact reminder source.
			const rows = storage.readBackgroundNoticeFactsSync(world.db).filter(row => row.source_kind === "reminder");
			expect(rows).toHaveLength(1); expect(rows[0]!.state).toBe(queued ? "queued" : "owed");
			expect(world.db.sqlite.prepare("SELECT total_changes() n").get()).toEqual(before);
			return rows[0]!.reasons.filter(reason => reason.kind === "flow");
		};
		expect(reasons()).toEqual([{ kind: "flow", flow_run_id: flowRun, flow_status: "running" }]);
		world.db.transaction(tx => pauseFlowRunAtSafeBoundaryInTx(tx, flowRun, world.tick())); expect(reasons()).toEqual([]);
		world.db.transaction(tx => continueFlowRunFromPauseInTx(tx, flowRun, world.tick()));
		expect(reasons()).toEqual([{ kind: "flow", flow_run_id: flowRun, flow_status: "running" }]);
		expect(storage.submitCommand(world.db, { command_type: "flow.stop", client_command_id: "end-flow", flow_run_id: flowRun, now: world.tick() }).kind).toBe("accepted");
		expect(reasons()).toEqual([]);
	});
	for (const target of ["captain", "unbound_teammate", "shell"] as const) it(`${target} does not acquire a reminder Flow reason from an unrelated live Flow`, async () => {
		const scene = await makeScene(target === "shell" ? "background_shell" : "reminder", target === "captain" ? "captain" : "teammate");
		finishCaller(scene); scene.end();
		const other = addTeammate(scene.world, "other_flow_owner");
		addAdmissionFlow(scene.world, [target === "shell" ? scene.owner.teammateId : other.teammateId]);
		expect(storage.readBackgroundNoticeFactsSync(scene.world.db)[0]!.reasons.filter(reason => reason.kind === "flow")).toEqual([]);
	});
	it.each([true, false])("offers Resume only for this conversation's unresolved retryable Turn (same owner: %s)", async sameOwner => {
		const scene = await makeScene("reminder", "captain"); scene.end();
		let retry = scene.caller;
		if (!sameOwner) {
			finishCaller(scene); queueNotice(scene);
			const interrupted = addTurn(scene.world, scene.owner, "interrupt-source");
			storage.submitCommand(scene.world.db, { command_type: "conversation.interrupt", client_command_id: "hold-source", conversation_id: scene.owner.conversationId, expected_turn_id: interrupted, now: scene.world.tick() });
			retry = addTurn(scene.world, addTeammate(scene.world, "other"), "restart-cut-off");
		}
		storage.startModelCall(scene.world.db, { model_call_id: "lost-model", turn_id: retry, provider_id: "fixture", model_id: "deterministic", created_at: scene.world.tick() });
		storage.completeModelCall(scene.world.db, { model_call_id: "lost-model", outcome: "unknown", terminal_at: scene.world.tick() });
		interruptSettledTurnForRecovery(scene.world.db, { turn_id: retry, terminal_at: scene.world.tick() });
		if (sameOwner) queueNotice(scene);
		const reason = read(scene.world.db)[0].reasons.find(reason => reason.kind === "interrupt");
		expect(reason).toBeDefined();
		if (sameOwner) expect(reason).toMatchObject({ resume_turn_id: retry });
		else expect(reason).not.toHaveProperty("resume_turn_id");
	});
	it("retains both Interrupt and queue Hold reasons on an already queued notification", async () => {
		const scene = await makeScene("reminder", "captain"); scene.end(); finishCaller(scene); queueNotice(scene);
		// Interrupt a real later direct Turn: its watermark also covers the older source.
		const turn = addTurn(scene.world, scene.owner, "interrupted-after-queue");
		storage.submitCommand(scene.world.db, { command_type: "conversation.interrupt", client_command_id: "interrupt-queued", conversation_id: scene.owner.conversationId, expected_turn_id: turn, now: scene.world.tick() });
		scene.world.db.transaction(tx => holdQueueInTx(tx, { queue_scope: `conversation:${scene.owner.conversationId}`, client_command_id: "hold", at: scene.world.tick() }));
		expect(read(scene.world.db)).toEqual([expect.objectContaining({ state: "queued", reasons: expect.arrayContaining([expect.objectContaining({ kind: "interrupt" }), { kind: "queue_held" }]) })]);
	});
	it("keeps a Teammate's queued notice visible while it occupies a node room", async () => {
		const scene = await makeScene("reminder", "teammate"); scene.end(); finishCaller(scene); queueNotice(scene);
		addNodeTurn(scene.world, "reader");
		expect(read(scene.world.db)).toEqual([expect.objectContaining({ state: "queued", reasons: expect.arrayContaining([expect.objectContaining({ kind: "node_room" })]) })]);
	});
	it("reads the Teammate's actual 24-turn budget", async () => {
		const scene = await makeScene("background_shell", "teammate");
		const shells = Array.from({ length: 24 }, (_, n) => startAsyncShell(scene.world, scene.caller, `budget-${n}`));
		finishCaller(scene);
		for (const shell of shells) { endShell(scene.world, shell.processRef); queueNotice(scene); }
		scene.end(); queueNotice(scene);
		const rows = read(scene.world.db);
		expect(rows).toHaveLength(25);
		expect(rows.filter(row => row.state === "owed")).toEqual([expect.objectContaining({ reasons: expect.arrayContaining([expect.objectContaining({ kind: "turn_limit", used: 24, limit: 24 })]) })]);
		expect(new Set(rows.map(row => row.id)).size).toBe(25);
	});
	for (const { source, receiver } of cases) {
		it(`${receiver} ${source}: one owed row becomes one queued row and cancellation handles it`, async () => {
			const scene = await makeScene(source, receiver);
			scene.end(); finishCaller(scene);
			const owed = read(scene.world.db);
			expect(owed).toHaveLength(1);
			expect(owed[0]).toMatchObject({ state: "owed", recipient: { conversation_id: scene.owner.conversationId } });
			queueNotice(scene);
			const queued = read(scene.world.db);
			expect(queued).toHaveLength(1);
			expect(queued[0]).toMatchObject({ id: owed[0].id, state: "queued" });
			storage.cancelQueuedCommand(scene.world.db, latestNoticeCommand(scene).command_id, scene.world.tick());
			expect(read(scene.world.db)).toEqual([]);
		});
		it(`${receiver} ${source}: a source whose third carrier failed stays visible as exhausted`, async () => {
			const scene = await makeScene(source, receiver); scene.end(); finishCaller(scene);
			for (let attempt = 1; attempt <= 3; attempt++) { queueNotice(scene); failNoticeCarrier(scene, attempt); }
			expect(read(scene.world.db)).toEqual([expect.objectContaining({ state: "exhausted", reasons: expect.arrayContaining([{ kind: "delivery_exhausted" }]) })]);
		});
	}
	for (const receiver of ["captain", "teammate"] as const) {
		it(`${receiver}: a fired reminder held by Stop remains listed with the actual reason`, async () => {
			const scene = await makeScene("reminder", receiver);
			storage.submitSessionStop(scene.world.db, { kind: "stop", client_command_id: "stop-before-due", requested_by: { kind: "user" }, now: scene.world.tick() });
			scene.end();
			expect(read(scene.world.db)).toEqual([expect.objectContaining({ state: "owed", reasons: expect.arrayContaining([{ kind: "stop" }]) })]);
		});
		it(`${receiver}: Interrupt applies to an older source even after it finishes`, async () => {
			const scene = await makeScene("reminder", receiver);
			storage.submitCommand(scene.world.db, { command_type: "conversation.interrupt", client_command_id: "interrupt", conversation_id: scene.owner.conversationId, expected_turn_id: scene.caller, now: scene.world.tick() });
			scene.end();
			expect(read(scene.world.db)).toEqual([expect.objectContaining({ reasons: expect.arrayContaining([expect.objectContaining({ kind: "interrupt" })]) })]);
		});
	}
});
