import { describe, expect, it, vi } from "vitest";
import { ensureCaptainSessionFacts, type AppServerContext } from "../../../../../server";
import { postSessionExecutionControlRoute, resumeQueuedFlowRun } from "../../../../../server/sessions/sessionExecutionCommands";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { ExecutionIntentionalYieldError, isSessionRuntimeClosingYield, SESSION_RUNTIME_CLOSING_MESSAGE, type TeammateGraphRefValidator } from "../../../../../execution";
import * as continuation from "../../../../../execution/flowRuns/flowContinuation";
import { completeSessionKillInTx, readCommandQueueStateSync, readSessionExecutionStateSync, readSessionKillInProgressSync, submitCommand, submitQueueManagementCommand, submitSessionStop } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import { assertAsyncStoreSound } from "../../../../support/fixtures/storage/asyncInvariantAssert.support";
import { createCurrentTestFlowServices, persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// An optional future argument keeps the red-test commit valid against the old public signature.
const resume = resumeQueuedFlowRun as (context: AppServerContext, isClosing?: () => boolean) => Promise<void>;

function gate() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => { release = resolve; });
	return { promise, release };
}

async function setup(validator?: TeammateGraphRefValidator) {
	const db = await openTempSessionDb("startup-run-queue-controls");
	await ensureCaptainSessionFacts(db, undefined, undefined);
	await persistCompiledGraph(db, "startup_queue_snapshot", createGraphFixtureBuilder().start("start")
		.typeScriptNode("work", { code: 'return "queue work";' }).end("end")
		.edge("s", "start", "work").edge("e", "work", "end").build());
	const services = createCurrentTestFlowServices({ db, teammateGraphRefValidator: validator, modelCompletion: () => "unused" });
	const context: AppServerContext = { db, sessionId: db.session.session_id, flowRunService: services.flowRunService,
		flowRuntimeService: services.flowRuntimeService, executionControlService: services.executionControlService };
	const input = { graphId: testGraphIdForVersion("startup_queue_snapshot"), graphVersionId: "startup_queue_snapshot",
		clientCommandId: "queued_b", requestedBy: { actorId: "actor_captain" } };
	const queue = (extra = {}) => {
		const result = submitCommand(db, { command_type: "graph.run", client_command_id: input.clientCommandId,
			graph_id: input.graphId, graph_snapshot_id: input.graphVersionId, ...extra });
		expect(result.kind).toBe("accepted");
	};
	const command = () => db.sqlite.prepare("SELECT status, applied_flow_run_id FROM commands WHERE client_command_id=?").get(input.clientCommandId);
	const counts = () => Object.fromEntries(["flow_runs", "node_runs", "tool_invocations", "model_calls"].map((table) =>
		[table, (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n]));
	const manage = (action: "hold" | "release") => {
		expect(submitQueueManagementCommand(db, { command_type: `queue.${action}`, client_command_id: `${action}_b`,
			queue_scope: "session:flow", expected_snapshot_event_seq: readCommandQueueStateSync(db, "session:flow").snapshot_event_seq }).kind).toBe("accepted");
	};
	return { db, services, context, input, queue, command, counts, manage, assertSound: () => assertAsyncStoreSound(db) };
}

describe("K45 startup Run admission and close boundaries", () => {
	it("Q03/Q10: a paused Run stays queued; the ordinary Continue path applies it once", async () => {
		const run = await setup();
		try {
			run.queue();
			expect(submitCommand(run.db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: 0 }).kind).toBe("accepted");
			await resume(run.context, () => false);
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			expect(run.counts().flow_runs).toBe(0);
			await postSessionExecutionControlRoute(run.context, { sessionId: run.context.sessionId, action: "continue" },
				{ client_command_id: "continue", payload: { expected_control_sequence: readSessionExecutionStateSync(run.db).control_sequence, requested_by: { actor_id: "actor_captain" } } });
			await expect.poll(() => run.command()).toMatchObject({ status: "applied" });
			await run.services.drainSchedulerUntilIdle({ flowRunId: (run.command() as { applied_flow_run_id: string }).applied_flow_run_id });
			await resume(run.context);
			expect(run.counts().flow_runs).toBe(1);
			run.assertSound();
		} finally { await run.services.agentRuntime.stop(); }
	});

	it("Q04/Q10: Hold blocks startup admission; the ordinary Release path applies the original command once", async () => {
		const run = await setup();
		try {
			run.manage("hold"); run.queue();
			await resume(run.context, () => false);
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			run.manage("release");
			await wakeSessionQueueRuntime(run.context, "session:flow");
			await resume(run.context);
			expect(run.command()).toMatchObject({ status: "applied" });
			expect(run.counts().flow_runs).toBe(1);
			run.assertSound();
		} finally { await run.services.agentRuntime.stop(); }
	});

	it("Q05: the startup queue kick never bypasses an existing active Flow", async () => {
		const run = await setup();
		try {
			const active = await run.services.flowRunService.startGraphVersionRun({ ...run.input, clientCommandId: "active_a" });
			expect(active.status).toBe("accepted"); run.queue();
			const wake = vi.fn(); run.context.wakeFlowRuntime = wake;
			await resume(run.context, () => false);
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			expect(run.counts()).toMatchObject({ flow_runs: 1, node_runs: 0, tool_invocations: 0, model_calls: 0 });
			expect(wake).not.toHaveBeenCalled(); run.assertSound();
		} finally { await run.services.agentRuntime.stop(); }
	});

	it("Q06: Kill's existing queue hold survives startup and completed cleanup", async () => {
		const run = await setup();
		try {
			run.queue();
			const kill = submitSessionStop(run.db, { kind: "kill", client_command_id: "kill", requested_by: { kind: "user" } });
			if (kill.kind !== "applied") throw new Error(JSON.stringify(kill));
			expect(readSessionKillInProgressSync(run.db)).not.toBeNull();
			await resume(run.context, () => false);
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			run.db.transaction((tx) => completeSessionKillInTx(tx, kill.action.stop_action_id));
			await resume(run.context);
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			expect(readCommandQueueStateSync(run.db, "session:flow").held).toBe(true);
			expect(run.counts().flow_runs).toBe(0); run.assertSound();
		} finally { await run.services.agentRuntime.stop(); }
	});

	it("Q07: closing before the queue kick preserves the queued command and creates no Flow", async () => {
		const run = await setup();
		try {
			run.queue(); const wake = vi.fn(); run.context.wakeFlowRuntime = wake;
			await resume(run.context, () => true);
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			expect(run.counts()).toEqual({ flow_runs: 0, node_runs: 0, tool_invocations: 0, model_calls: 0 });
			expect(wake).not.toHaveBeenCalled(); run.assertSound();
		} finally { await run.services.agentRuntime.stop(); }
	});

	it("Q08 exact: closing while the real Teammate validator waits leaves B queued without starting a node", async () => {
		const entered = gate(); const release = gate();
		const run = await setup(async () => { entered.release(); await release.promise; return { ok: true }; });
		let closing = false;
		const wake = vi.fn(); run.context.wakeFlowRuntime = wake; run.queue();
		const work = resume(run.context, () => closing);
		try {
			await entered.promise; closing = true; release.release(); await work;
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			expect(run.counts()).toEqual({ flow_runs: 0, node_runs: 0, tool_invocations: 0, model_calls: 0 });
			expect(wake).not.toHaveBeenCalled(); run.assertSound();
		} finally { release.release(); await work.catch(() => undefined); await run.services.agentRuntime.stop(); }
	});

	it("Q08 selected: the real continuation finishes checking after close but cannot admit its queued Run", async () => {
		const run = await setup(); const entered = gate(); const release = gate();
		let closing = false;
		let work: Promise<{ error?: unknown; result?: unknown }> | undefined;
		const original = continuation.prepareFlowRunContinuationStart;
		let seam: ReturnType<typeof vi.spyOn> | undefined;
		try {
			const seed = await run.services.flowRunService.startGraphVersionRun({ ...run.input, clientCommandId: "seed" });
			await run.services.drainSchedulerUntilIdle({ flowRunId: seed.flowRunId });
			const source = run.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='work'").get(seed.flowRunId) as { node_run_id: string };
			run.queue({ continue_from_node_run_id: source.node_run_id });
			const before = run.counts();
			seam = vi.spyOn(continuation, "prepareFlowRunContinuationStart").mockImplementation(async (input) => {
				const result = await original(input);
				expect(result.ok).toBe(true); entered.release(); await release.promise; return result;
			});
			const input = { ...run.input, continueFromNodeRunId: source.node_run_id,
				beforeAdmission() { if (closing) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE); } };
			work = run.services.flowRunService.startSelectedFlowRun!(input).then((result) => ({ result }), (error: unknown) => ({ error }));
			await entered.promise; closing = true; release.release();
			expect(isSessionRuntimeClosingYield((await work).error)).toBe(true);
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			expect(run.counts()).toEqual(before); run.assertSound();
		} finally { release.release(); await work; seam?.mockRestore(); await run.services.agentRuntime.stop(); }
	});

	it("Q09: close after admission retains the committed Flow and prevents a fresh wake", async () => {
		const run = await setup(); let closing = false;
		try {
			run.queue(); const wake = vi.fn(); run.context.wakeFlowRuntime = wake;
			const start = run.services.flowRunService.startGraphVersionRun.bind(run.services.flowRunService);
			run.context.flowRunService = { ...run.services.flowRunService, async startGraphVersionRun(input) {
				const result = await start(input); closing = true; return result;
			} };
			await resume(run.context, () => closing);
			expect(run.command()).toMatchObject({ status: "applied", applied_flow_run_id: expect.any(String) });
			expect(run.counts()).toMatchObject({ flow_runs: 1, node_runs: 0 });
			expect(wake).not.toHaveBeenCalled(); run.assertSound();
		} finally { await run.services.agentRuntime.stop(); }
	});

	it("Q11: a real validator error is preserved even when closing also becomes true", async () => {
		let closing = false; const failure = new Error("K45 validator storage failure");
		const run = await setup(async () => { closing = true; throw failure; });
		try {
			run.queue(); await expect(resume(run.context, () => closing)).rejects.toBe(failure);
			expect(run.command()).toEqual({ status: "queued", applied_flow_run_id: null });
			expect(run.counts().flow_runs).toBe(0); run.assertSound();
		} finally { await run.services.agentRuntime.stop(); }
	});
});
