import { prepareSessionRuntimeStartup, recoverSessionStartup, scheduleReminderInTx, recordDueRemindersFiredSync } from "../../../../../storage";
import { readSnapshotFlowRunAdmissionBlock } from "../../../../../storage/agents/teammateRunAdmission";
import { addAdmissionFlow } from "../../../../support/fixtures/storage/admissionRuleMatrix";
import { addTeammate, addTurn, finishTurn, startTool, finishTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { describe, expect, it } from "vitest";

import { readSessionExecutionStateSync, submitCommand } from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { openIdleWorld, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { startRunningFlow } from "../../../../support/fixtures/storage/sessionStopFixture";

// Restart takes a failed, interrupted or cancelled Flow and makes a fresh FlowRun from the same Snapshot. Every other source state is
// refused with flow_stale and this exact text, and the refusal leaves the source as it was and creates nothing.
const SOURCE = "flow_source";
const REFUSAL = "Restart requires a failed, interrupted or cancelled Flow.";

const flowRow = (world: IdleWorld, flowRunId: string) =>
	world.db.sqlite.prepare("SELECT * FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as Record<string, unknown> | null;
const flowCount = (world: IdleWorld) =>
	(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get() as { n: number }).n;

function control(world: IdleWorld, commandType: "flow.pause" | "flow.stop", tag: string): void {
	expect(submitCommand(world.db, { client_command_id: tag, command_type: commandType, flow_run_id: SOURCE, now: world.tick() }))
		.toMatchObject({ kind: "accepted", command: { status: "applied" } });
}

const sources: Record<string, (world: IdleWorld) => void> = {
	running: () => undefined,
	paused: (world) => control(world, "flow.pause", "pause_source"),
	// The waiting states are set by the runtime around a node's wait; the Restart check reads only the status.
	waiting_agent: (world) => {
		world.db.sqlite.prepare("UPDATE flow_runs SET status='waiting_agent' WHERE flow_run_id=?").run(SOURCE);
	},
	cancelled: (world) => control(world, "flow.stop", "stop_source"),
	succeeded: (world) => terminalizeFlowRun(world.db, { flow_run_id: SOURCE, status: "succeeded", terminal_at: world.tick() }),
};

async function worldWithSource(state: string): Promise<IdleWorld> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	startRunningFlow(world, SOURCE);
	sources[state]!(world);
	expect(flowRow(world, SOURCE)).toMatchObject({ status: state });
	return world;
}

describe("flow.restart by the state of its source Flow", () => {
	it.each(Object.keys(sources).filter(state => state !== "cancelled"))("refuses a %s source with flow_stale, and leaves the source and the FlowRuns as they were", async (state) => {
		const world = await worldWithSource(state);
		const before = { source: flowRow(world, SOURCE), flows: flowCount(world) };
		const result = submitCommand(world.db, { client_command_id: `restart_${state}`, command_type: "flow.restart", flow_run_id: SOURCE, now: world.tick() });
		expect(result).toMatchObject({ kind: "rejected", code: "flow_stale", message: REFUSAL });
		expect(flowRow(world, SOURCE)).toEqual(before.source);
		expect(flowCount(world)).toBe(before.flows);
	});

	it("restarts a failed source as a fresh FlowRun of the same Snapshot and leaves the source failed", async () => {
		const world = await worldWithSource("running");
		terminalizeFlowRun(world.db, { flow_run_id: SOURCE, status: "failed", terminal_at: world.tick() });
		const source = flowRow(world, SOURCE);
		const result = submitCommand(world.db, {
			client_command_id: "restart_failed",
			command_type: "flow.restart",
			flow_run_id: SOURCE,
			server_ids: { flow_run_id: "flow_fresh" },
			now: world.tick(),
		});
		expect(result).toMatchObject({ kind: "accepted", command: { status: "applied", applied_flow_run_id: "flow_fresh" } });
		expect(flowRow(world, SOURCE)).toEqual(source);
		expect(flowRow(world, "flow_fresh")).toMatchObject({ status: "queued", graph_snapshot_id: source!.graph_snapshot_id });
	});
});


// DONE-4-D: cancellation is an ended source, never an in-place recovery.
describe("cancelled Flow Restart", () => {
	it("keeps the cancelled source and its exact terminal Event, creates one new Run from its Snapshot, and retries idempotently", async () => {
		const world = await worldWithSource("cancelled"), source = flowRow(world, SOURCE);
		const events = world.db.sqlite.prepare("SELECT * FROM events WHERE subject_id=? ORDER BY event_seq").all(SOURCE);
		const request = { client_command_id: "restart_cancelled", command_type: "flow.restart" as const, flow_run_id: SOURCE,
			server_ids: { flow_run_id: "flow_after_cancel" }, now: world.tick() };
		const result = submitCommand(world.db, request);
		expect(result).toMatchObject({ kind: "accepted", command: { status: "applied", applied_flow_run_id: "flow_after_cancel" } });
		expect(flowRow(world, SOURCE)).toEqual(source);
		expect(world.db.sqlite.prepare("SELECT * FROM events WHERE subject_id=? ORDER BY event_seq").all(SOURCE)).toEqual(events);
		expect(flowRow(world, "flow_after_cancel")).toMatchObject({ status: "queued", graph_snapshot_id: source!.graph_snapshot_id });
		expect(submitCommand(world.db, request)).toMatchObject({ kind: "idempotent", command: { applied_flow_run_id: "flow_after_cancel" } });
		expect(flowCount(world)).toBe(2);
		expect(world.db.sqlite.prepare("SELECT COUNT(*) n FROM events WHERE event_type='flow_run.terminal' AND subject_id=?").get(SOURCE)).toEqual({ n: 1 });
	});

	for (const gate of ["session_pause", "active_flow", "invalid_variables"] as const) it(`retains ${gate} admission and rolls back the complete cancelled Restart`, async () => {
		// The existing failed-source path supplies the exact unchanged gate result; only source eligibility changes.
		const observations = [];
		for (const status of ["failed", "cancelled"] as const) {
			const world = await worldWithSource(status === "failed" ? "running" : "cancelled");
			if (status === "failed") terminalizeFlowRun(world.db, { flow_run_id: SOURCE, status, terminal_at: world.tick() });
			if (gate === "session_pause") expect(submitCommand(world.db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: readSessionExecutionStateSync(world.db).control_sequence, now: world.tick() }).kind).toBe("accepted");
			if (gate === "active_flow") startRunningFlow(world, "other_active");
			const before = { source: flowRow(world, SOURCE), count: flowCount(world), commands: world.db.sqlite.prepare("SELECT * FROM commands ORDER BY command_id").all() };
			const request = { command_type: "flow.restart" as const, client_command_id: "blocked_restart", flow_run_id: SOURCE,
				...(gate === "invalid_variables" ? { initial_variables: { undeclared: 1 } } : {}), now: world.tick() };
			let result: unknown;
			try { result = submitCommand(world.db, request); }
			catch (error) { result = { kind: "thrown", message: error instanceof Error ? error.message : String(error) }; }
			expect.soft(result).toMatchObject({ kind: "rejected" }); observations.push(result);
			expect({ source: flowRow(world, SOURCE), count: flowCount(world), commands: world.db.sqlite.prepare("SELECT * FROM commands ORDER BY command_id").all() }).toEqual(before);
		}
		expect(observations[1]).toEqual(observations[0]);
	});
});


for (const sourceStatus of ["failed", "cancelled"] as const) for (const gate of ["active_turn", "owed_reminder", "pending_resume"] as const) {
	it(`${sourceStatus} Restart keeps the complete Teammate ${gate} blockers`, async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		prepareSessionRuntimeStartup(world.db, world.tick());
		const owner = addTeammate(world, "restart-worker"), flowRun = addAdmissionFlow(world, [owner.teammateId]);
		if (sourceStatus === "failed") terminalizeFlowRun(world.db, { flow_run_id: flowRun, status: "failed", terminal_at: world.tick() });
		else expect(submitCommand(world.db, { command_type: "flow.stop", client_command_id: "stop_bound_source", flow_run_id: flowRun, now: world.tick() }).kind).toBe("accepted");
		const turn = addTurn(world, owner, "busy_teammate");
		if (gate === "owed_reminder") {
			const tool = startTool(world, turn, "owed", "tool:captain.reminder_set", { delay_seconds: 60, note: "owed before Restart" });
			finishTool(world, tool, { reminder_id: tool });
			const scheduled = world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool, conversation_id: owner.conversationId,
				turn_id: turn, note: "owed before Restart", delay_seconds: 60, now: world.tick() }));
			expect(scheduled.kind).toBe("scheduled");
			if (scheduled.kind !== "scheduled") throw new Error(JSON.stringify(scheduled));
			finishTurn(world, turn, owner.conversationId);
			expect(recordDueRemindersFiredSync(world.db, scheduled.due_at)).toEqual([tool]);
		}
		if (gate === "pending_resume") { prepareSessionRuntimeStartup(world.db, world.tick()); recoverSessionStartup({ db: world.db, now: world.tick }); }
		const runtime = () => ({ heldProcessRefs: new Set<string>() });
		const expected = readSnapshotFlowRunAdmissionBlock(world.db, "snapshot_admission", runtime);
		expect(expected).toMatchObject({ code: "flow_teammates_busy", blockers: expect.any(Array) });
		expect(expected!.blockers.length).toBeGreaterThan(0);
		const before = { source: flowRow(world, flowRun), flows: flowCount(world), commands: world.db.sqlite.prepare("SELECT * FROM commands ORDER BY command_id").all() };
		const result = submitCommand(world.db, { command_type: "flow.restart", client_command_id: "restart_blocked_teammate", flow_run_id: flowRun, now: world.tick() }, { teammateIdleRuntime: runtime });
		expect(result).toEqual({ kind: "rejected", code: expected!.code, message: expected!.message, details: { blockers: expected!.blockers } });
		expect({ source: flowRow(world, flowRun), flows: flowCount(world), commands: world.db.sqlite.prepare("SELECT * FROM commands ORDER BY command_id").all() }).toEqual(before);
	});
}
