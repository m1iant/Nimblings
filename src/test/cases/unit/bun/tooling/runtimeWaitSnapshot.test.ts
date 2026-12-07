import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createFileSystemToolHandlers } from "../../../../../tools";
import { createTypeScriptExecutionService } from "../../../../../typescriptExecution";
import { createGraphFixtureBuilder } from "../../../../support";
import { createCurrentTestFlowServices, persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { testTime } from "../../../../support/common/testTime";
import { observeTestTimeoutSnapshot, waitWithTimeoutSnapshot } from "../../../../support/common/waitTimeout";
import { withRunningNimbling } from "../../../../support/fixtures/server/nimblingInteraction.support";
import { type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { readRuntimeWaitSnapshot } from "../../../../support/fixtures/storage/runtimeWaitSnapshot.support";

const pending = () => new Promise<never>(() => {});
const fields = { activeDrains: { count: null }, turns: [], lastModelRequest: null, toolPhases: [], inFlight: { count: null } };
const snapshotFields = ["activeDrains", "turns", "lastModelRequest", "toolPhases", "inFlight"];

describe("test-only wait timeout snapshots", () => {
	it("does not read snapshots for successful work or ordinary errors, and clears the timer", async () => {
		vi.useFakeTimers();
		try {
			const read = vi.fn(() => fields);
			expect(await waitWithTimeoutSnapshot(Promise.resolve(42), "idle", testTime(5), read)).toBe(42);
			const original = new Error("ordinary failure");
			await expect(waitWithTimeoutSnapshot(Promise.reject(original), "idle", testTime(5), read)).rejects.toBe(original);
			await vi.runAllTimersAsync();
			expect(read).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		} finally { vi.useRealTimers(); }
	});

	it("captures at the existing wait deadline and preserves a diagnostic read failure", async () => {
		vi.useFakeTimers();
		try {
			let phase = "before";
			const read = vi.fn(() => ({ ...fields, phase }));
			const result = waitWithTimeoutSnapshot(pending(), "Agent runtime idle", testTime(5), read).catch(error => error as Error);
			expect(read).not.toHaveBeenCalled();
			phase = "at timeout";
			await vi.advanceTimersByTimeAsync(testTime(5));
			const error = await result;
			for (const field of snapshotFields) expect(error.message).toContain(field);
			expect(error.message).toContain('"phase":"at timeout"');
			expect(read).toHaveBeenCalledTimes(1);
			const broken = waitWithTimeoutSnapshot(pending(), "idle", testTime(5), () => { throw new Error("database is closed"); }).catch(error => error as Error);
			await vi.advanceTimersByTimeAsync(testTime(5));
			expect((await broken).message).toContain("Timed out waiting for idle\nWait snapshot (idle) unavailable: Error: database is closed");
		} finally { vi.useRealTimers(); }
	});

	it("keeps oversized snapshots in an owned evidence file referenced by the error", async () => {
		const payload = { ...fields, detail: "x".repeat(20_000) };
		const error = await waitWithTimeoutSnapshot(pending(), "large", testTime(5), () => payload).catch(error => error as Error);
		const path = error.message.split("Wait snapshot (large): ")[1]!;
		try {
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(payload);
		} finally { rmSync(dirname(path), { recursive: true, force: true }); }
	});

	it("observes runner timeout signals without adding timers or sampling successful/cancelled work", async () => {
		const read = vi.fn(() => fields);
		const completed = new AbortController();
		expect(await observeTestTimeoutSnapshot(Promise.resolve(7), "Flow runtime idle", read, completed.signal)).toBe(7);
		completed.abort(new Error("Test timed out in 1ms."));
		expect(read).not.toHaveBeenCalled(); // Listener was removed at success.
		const cancelled = new AbortController();
		const cancelledWork = observeTestTimeoutSnapshot(pending(), "Flow runtime idle", read, cancelled.signal).catch(error => error);
		const cancellation = new Error("run cancelled");
		cancelled.abort(cancellation);
		expect(await cancelledWork).toBe(cancellation);
		expect(read).not.toHaveBeenCalled();
		const timeout = new AbortController();
		const timedWork = observeTestTimeoutSnapshot(pending(), "Flow runtime idle", read, timeout.signal).catch(error => error);
		const reason = new Error("Test timed out in 1ms.");
		timeout.abort(reason);
		expect(await timedWork).toBe(reason);
		for (const field of snapshotFields) expect(reason.message).toContain(field);
		expect(read).toHaveBeenCalledTimes(1);
	});

	describe("real Vitest deadline", () => {
		let observed: { aborted: boolean; message: string | undefined } | undefined;
		// A plain suite hook is outside it.fails' result inversion. A missing
		// snapshot (or a hook that never ran) must fail the suite, not pass it.
		afterAll(() => {
			expect(observed, "The runner timeout hook must have saved an observation").toBeDefined();
			expect(observed?.aborted).toBe(true);
			expect(observed?.message).toContain("Test timed out in");
			for (const field of snapshotFields) expect(observed?.message).toContain(field);
		});
		it.fails("attaches metadata to the real Vitest deadline without a second timer", async ({ signal, onTestFinished }) => {
			onTestFinished(() => {
				observed = { aborted: signal.aborted, message: signal.reason?.message };
			});
			await observeTestTimeoutSnapshot(pending(), "Flow runtime idle", () => fields, signal);
		}, testTime(10));
	});

	it("captures real held Agent ownership and finished file-tool/model phases before cleanup", async () => {
		let world!: AsyncKeepWorld;
		await withRunningNimbling("wait-snapshot", "sidebar", async (w, owner, first, release) => {
			world = w;
			writeFileSync(join(w.db.session.project_root, "snapshot.txt"), "real read");
			const next = w.model.holdRequest(call => call.actorId === owner.actorId && call.turnRequest === 2);
			try {
				release();
				await next.entered;
				const error = await waitWithTimeoutSnapshot(pending(), "Agent runtime idle", testTime(5), () => readRuntimeWaitSnapshot({
					db: w.db, agents: w.context.agentRuntime,
					lastModelRequest: () => ({ turnId: w.model.requests.at(-1)?.turnId, turnRequest: w.model.requests.at(-1)?.turnRequest }),
				})).catch(error => error as Error);
				const snapshot = JSON.parse(error.message.split("Wait snapshot (Agent runtime idle): ")[1]!);
				expect(snapshot.activeDrains).toMatchObject({ count: null, heldTurnCount: 1 });
				expect(snapshot.activeDrains.unavailable).toContain("Private activeDrains Map");
				expect(snapshot.activeDrains.heldTurns).toContainEqual(expect.objectContaining({
					turn_id: first.turnId, actor_id: owner.actorId, conversation_id: owner.conversationId, status: "running",
				}));
				expect(snapshot.lastModelRequest).toEqual({ turnId: first.turnId, turnRequest: 2 });
				expect(snapshot.modelCalls).toContainEqual(expect.objectContaining({ turn_id: first.turnId, call_ordinal: 2, operation_status: "running" }));
				expect(snapshot.toolPhases).toContainEqual(expect.objectContaining({ tool_id: "tool:file.read", turn_id: first.turnId, operation_status: "finished", outcome: "success" }));
				expect(snapshot.inFlight).toMatchObject({ count: null, unsettledNodes: [] });
			} finally {
				next.release(); release();
				await w.waitForAgentsIdle();
			}
		}, {
			contextOptions: { extraCapabilities: [{ capability_id: "test.snapshot.real-files", display_name: "Real files", phase: "phase2", handlers: createFileSystemToolHandlers() }] },
			script: call => call.turnRequest === 1
				? { tools: [{ tool_call_id: "read_snapshot", tool_id: "tool:file.read", arguments_json: { path: join(world.db.session.project_root, "snapshot.txt") } }] }
				: { text: "done" },
		});
	});

	it("identifies an unsettled Flow node and its TypeScript operation without claiming the private Map", async () => {
		const db = await openTempSessionDb();
		let enter!: () => void, release!: () => void;
		const entered = new Promise<void>(resolve => { enter = resolve; });
		const gate = new Promise<void>(resolve => { release = resolve; });
		await persistCompiledGraph(db, "snapshot_version", createGraphFixtureBuilder()
			.start("start").typeScriptNode("compute", { code: 'return "done";' }).end("end")
			.edge("start_compute", "start", "compute").edge("compute_end", "compute", "end").build());
		const services = createCurrentTestFlowServices({ db, typescript: createTypeScriptExecutionService({ runner: {
			execute: async () => {
				enter(); await gate;
				return { status: "completed", result: "done", diagnostics: [], logs: [] };
			},
		} }) });
		const started = await services.flowRunService.startGraphVersionRun({ graphVersionId: "snapshot_version", clientCommandId: "snapshot_run", requestedBy: { actorId: "actor_captain" } });
		const work = services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		try {
			await entered;
			const snapshot = readRuntimeWaitSnapshot({ db, agents: services.agentRuntime, flowRunId: started.flowRunId });
			expect(snapshot.inFlight.count).toBeNull();
			expect(snapshot.inFlight.unavailable).toContain("Private Flow inFlight Map");
			expect(snapshot.inFlight.unsettledNodes).toContainEqual(expect.objectContaining({ flow_run_id: started.flowRunId, graph_node_id: "compute", status: "running" }));
			expect(snapshot.typeScriptPhases).toContainEqual(expect.objectContaining({ operation_status: "starting" }));
		} finally { release(); await work; }
	});
});
