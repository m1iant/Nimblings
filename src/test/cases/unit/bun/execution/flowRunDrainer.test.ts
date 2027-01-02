import { describe, expect, it } from "vitest";
import { createBackgroundFlowRunRuntimeDrainer } from "../../../../../execution";
import { ExecutionIntentionalYieldError } from "../../../../../execution/types";
import type { FakeProviderScript } from "../../../../support/fakes/modelProviderFake";
import {
	createGraphSnapshot,
	readGraphSnapshotPayload,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	buildLinearDraftGraph,
	createDeterministicClock,
	createDeterministicIdSource,
	graphSnapshotDocument,
} from "../../../../support";
import {
	buildInputDraftGraph,
	createCurrentTestFlowServices,
	persistCompiledGraph,
	testGraphIdForVersion,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("background FlowRun drainer", () => {
	it("stops at an intentional real ModelCall boundary without polling or wake retries", async () => {
		const db = await openTempSessionDb();
		const graphSnapshotId = "graph_version_background_authoring_wait";
		await persistCompiledGraph(db, graphSnapshotId, buildLinearDraftGraph());
		let modelRequests = 0;
		const services = createCurrentTestFlowServices({
			db,
			modelCompletion() {
				modelRequests += 1;
				throw new ExecutionIntentionalYieldError("actual recording response is missing");
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: graphSnapshotId,
			clientCommandId: "client_background_authoring_wait",
			requestedBy: { actorId: "actor_captain" },
		});
		const diagnostics: unknown[] = [];
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db, flowRuntimeService: services.flowRuntimeService,
			pollIntervalMs: 5, progressIntervalMs: 1,
			onError: (diagnostic) => { diagnostics.push(diagnostic); },
		});
		try {
			drainer.start();
			await waitUntil(() => modelRequests === 1 && !drainer.isRunning());
			const boundary = latestExactFlowEventSeq(db, started.flowRunId);
			drainer.wake(started.flowRunId);
			drainer.wake();
			await delay(25);
			expect(modelRequests).toBe(1);
			expect(latestExactFlowEventSeq(db, started.flowRunId)).toBe(boundary);
			expect(diagnostics).toEqual([]);
			expect(readCurrentFlow(db, started.flowRunId)?.status).toBe("running");
			expect(db.sqlite.prepare(`
				SELECT call.call_ordinal, call.response_first_item_id, call.response_last_item_id,
				       call.error_json, operation.operation_status, operation.outcome, turn.status AS turn_status
				FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id
				JOIN turns turn ON turn.turn_id=call.turn_id
			`).all()).toEqual([{
				call_ordinal: 1, response_first_item_id: null, response_last_item_id: null,
				error_json: null, operation_status: "running", outcome: null, turn_status: "running",
			}]);
		} finally {
			await expect(drainer.stop()).resolves.toBe("stopped");
		}
	});

	it("ignores unrelated durable Events when the exact Flow stays idle", async () => {
		const db = await openTempSessionDb();
		const graphSnapshotId = "graph_version_background_unrelated_event";
		await persistCompiledGraph(db, graphSnapshotId, buildLinearDraftGraph());
		const services = createCurrentTestFlowServices({
			db,
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: graphSnapshotId,
			clientCommandId: "client_background_unrelated_event",
			requestedBy: { actorId: "actor_captain" },
		});
		const targetEventBefore = latestExactFlowEventSeq(db, started.flowRunId);
		const globalEventBefore = latestGlobalEventSeq(db);
		const updates: number[] = [];
		let kickCount = 0;
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db,
			flowRuntimeService: {
				async kick(input) {
					kickCount += 1;
					const payload = await readGraphSnapshotPayload(
						db,
						graphSnapshotId,
					);
					if (!payload)
						throw new Error("Fresh GraphSnapshot payload is missing.");
					createGraphSnapshot(db, {
						graph_id: testGraphIdForVersion(graphSnapshotId),
						graph_snapshot_id: `${graphSnapshotId}_unrelated`,
						graph_json: graphSnapshotDocument(payload),
					});
					return {
						flowRunId: input.flowRunId,
						result: { kind: "idle" as const, flowRunId: input.flowRunId },
					};
				},
			},
			pollIntervalMs: 1_000,
			progressIntervalMs: 1,
			onFlowRunUpdated(update) {
				updates.push(update.latestEventSeq);
			},
		});

		drainer.start();
		await waitUntil(() => kickCount === 1);
		await delay(10);
		await drainer.stop();

		expect(latestGlobalEventSeq(db)).toBeGreaterThan(globalEventBefore);
		expect(latestExactFlowEventSeq(db, started.flowRunId)).toBe(
			targetEventBefore,
		);
		expect(updates).toEqual([]);
	});

	it("backs off when a kick claims progress without durable Flow advancement", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_background_false_progress",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("background-false-progress"),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_background_false_progress",
			clientCommandId: "client_background_false_progress",
			requestedBy: { actorId: "actor_captain" },
		});
		let kickCount = 0;
		const diagnostics: Array<{
			phase: string;
			flowRunId?: string;
			error: unknown;
		}> = [];
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db,
			flowRuntimeService: {
				async kick() {
					kickCount += 1;
					return {
						flowRunId: started.flowRunId,
						result: {
							kind: "made_progress" as const,
							flowRunId: started.flowRunId,
						},
					};
				},
			},
			pollIntervalMs: 1_000,
			progressIntervalMs: 1,
			maxStepsPerFlowRunPerPass: 25,
			onError(diagnostic) {
				diagnostics.push(diagnostic);
			},
		});

		drainer.start();
		await waitUntil(async () => kickCount === 1);
		await delay(25);
		expect(kickCount).toBe(1);
		expect(diagnostics).toEqual([
			expect.objectContaining({
				phase: "progress_check",
				flowRunId: started.flowRunId,
				error: expect.objectContaining({
					message: expect.stringContaining("without advancing"),
				}),
			}),
		]);
		await drainer.stop();
	});

	it("autonomously drains an active FlowRun through runner-owned scheduler work", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_background_drain",
			buildLinearDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-06-30T08:00:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("background-drain"),
			now: () => clock.tick(),
			modelScripts: [
				completionScript(
					"background-drain",
					"Background worker completed the graph.",
				),
			],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_background_drain",
			clientCommandId: "client_background_drain",
			requestedBy: { actorId: "actor_captain" },
		});
		const updates: string[] = [];
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db,
			flowRuntimeService: services.flowRuntimeService,
			pollIntervalMs: 5,
			progressIntervalMs: 1,
			onFlowRunUpdated(update) {
				updates.push(update.result.result.kind);
				expect(update.latestEventSeq).toBeGreaterThan(0);
			},
		});

		drainer.start();
		await waitUntil(
			() => readCurrentFlow(db, started.flowRunId)?.status === "succeeded",
		);
		await drainer.stop();

		expect(drainer.isRunning()).toBe(false);
		expect(updates).toContain("terminal");
		expect(readCurrentFlow(db, started.flowRunId)).toMatchObject({
			status: "succeeded",
			terminal_at: expect.any(String),
		});
		expect(nonterminalNodeCount(db, started.flowRunId)).toBe(0);
	});

	it("finishes a pending pause once, then leaves the paused FlowRun untouched until resume", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_background_pause",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("background-pause"),
			modelScripts: [
				completionScript("background-pause", "Resumed background worker."),
			],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_background_pause",
			clientCommandId: "client_background_pause_start",
			requestedBy: { actorId: "actor_captain" },
		});
		const pause = await services.executionControlService.pauseFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_background_pause",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(pause).toMatchObject({ status: "completed" });

		let kickCount = 0;
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db,
			flowRuntimeService: {
				async kick(input) {
					kickCount += 1;
					return services.flowRuntimeService.kick(input);
				},
			},
			pollIntervalMs: 5,
			progressIntervalMs: 1,
		});
		drainer.start();
		await delay(25);
		expect(kickCount).toBe(0);
		expect(readCurrentFlow(db, started.flowRunId)).toMatchObject({
			status: "paused",
			terminal_at: null,
		});
		await delay(25);
		expect(kickCount).toBe(0);

		await services.executionControlService.resumeFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_background_resume",
			requestedBy: { actorId: "actor_captain" },
		});
		drainer.wake(started.flowRunId);
		await waitUntil(
			() => readCurrentFlow(db, started.flowRunId)?.status === "succeeded",
		);
		await drainer.stop();

		expect(kickCount).toBeGreaterThan(0);
	});

	it("stops polling at waiting_input and continues after an answer plus wake", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_background_input",
			buildInputDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("background-input"),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_background_input",
			clientCommandId: "client_background_input_start",
			requestedBy: { actorId: "actor_captain" },
		});

		let kickCount = 0;
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db,
			flowRuntimeService: {
				async kick(input) {
					kickCount += 1;
					return services.flowRuntimeService.kick(input);
				},
			},
			pollIntervalMs: 5,
			progressIntervalMs: 1,
		});
		drainer.start();
		await waitUntil(
			() => readCurrentFlow(db, started.flowRunId)?.status === "waiting_input",
		);
		await delay(10);
		const kicksAtWait = kickCount;
		await delay(25);
		expect(kickCount).toBe(kicksAtWait);

		const inputRequests = listCurrentInputRequests(db, started.flowRunId);
		expect(inputRequests).toHaveLength(1);
		await services.executionControlService.answerInputRequest({
			inputRequestId: inputRequests[0].input_request_id,
			answer: "Continue from the product worker.",
			clientCommandId: "client_background_input_answer",
			requestedBy: { actorId: "actor_captain" },
		});
		drainer.wake(started.flowRunId);
		await waitUntil(
			() => readCurrentFlow(db, started.flowRunId)?.status === "succeeded",
		);
		await drainer.stop();
	});

	it("waits for an in-flight kick during stop and schedules no further work", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_background_stop",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("background-stop"),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_background_stop",
			clientCommandId: "client_background_stop_start",
			requestedBy: { actorId: "actor_captain" },
		});
		const entered = deferred<void>();
		const release = deferred<void>();
		let kickCount = 0;
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db,
			flowRuntimeService: {
				async kick() {
					kickCount += 1;
					entered.resolve();
					await release.promise;
					return {
						flowRunId: started.flowRunId,
						result: {
							kind: "made_progress" as const,
							flowRunId: started.flowRunId,
						},
					};
				},
			},
			pollIntervalMs: 1,
			progressIntervalMs: 1,
		});

		drainer.start();
		await entered.promise;
		let stopped = false;
		const stopping = drainer.stop().then(() => {
			stopped = true;
		});
		await Promise.resolve();
		expect(stopped).toBe(false);
		release.resolve();
		await stopping;

		expect(kickCount).toBe(1);
		expect(drainer.isRunning()).toBe(false);
	});

	it("bounds shutdown waiting when an in-flight kick never settles", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_background_stop_timeout",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("background-stop-timeout"),
		});
		await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_background_stop_timeout",
			clientCommandId: "client_background_stop_timeout",
			requestedBy: { actorId: "actor_captain" },
		});
		const entered = deferred<void>();
		const never = deferred<void>();
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db,
			flowRuntimeService: {
				async kick() {
					entered.resolve();
					await never.promise;
					throw new Error("unreachable");
				},
			},
		});

		drainer.start();
		await entered.promise;
		await expect(drainer.stop({ timeoutMs: 10 })).resolves.toBe("timed_out");
		expect(drainer.isRunning()).toBe(false);
	});

	it("terminally fails a provider-failed AINode without drainer churn", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_background_kick_error",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("background-kick-error"),
			modelScripts: [
				{
					script_id: "background-kick-error",
					events: [
						{
							kind: "failed",
							error: {
								code: "provider_unavailable",
								message: "provider exploded during the scheduler kick",
								retryable: false,
							},
						},
					],
				},
			],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_background_kick_error",
			clientCommandId: "client_background_kick_error",
			requestedBy: { actorId: "actor_captain" },
		});
		const diagnostics: string[] = [];
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db,
			flowRuntimeService: services.flowRuntimeService,
			pollIntervalMs: 5,
			progressIntervalMs: 1,
			onError(error) {
				diagnostics.push(error.phase);
			},
		});

		drainer.start();
		await waitUntil(
			() => readCurrentFlow(db, started.flowRunId)?.status === "failed",
		);
		await delay(25);
		await drainer.stop();

		expect(diagnostics).toEqual([]);
		expect(readCurrentFlow(db, started.flowRunId)).toMatchObject({
			status: "failed",
			terminal_at: expect.any(String),
		});
		expect(nonterminalNodeCount(db, started.flowRunId)).toBe(0);
	});

	it("reports session execution state read errors through onError without terminating the loop", async () => {
		const db = await openTempSessionDb();
		let failedOnce = false;
		const originalPrepare = db.sqlite.prepare.bind(db.sqlite);
		const flakyDb: typeof db = {
			...db,
			sqlite: {
				...db.sqlite,
				prepare(sql) {
					if (!failedOnce && sql.includes("session:execution-control")) {
						failedOnce = true;
						throw Object.assign(new Error("disk I/O error"), {
							code: "SQLITE_IOERR_VNODE",
							errno: 6922,
						});
					}
					return originalPrepare(sql);
				},
			},
		};
		const diagnostics: Array<{ phase: string; message: string }> = [];
		const drainer = createBackgroundFlowRunRuntimeDrainer({
			db: flakyDb,
			flowRuntimeService: {
				async kick() {
					throw new Error("should not kick when no active flow runs exist");
				},
			},
			pollIntervalMs: 5,
			progressIntervalMs: 1,
			onError(diagnostic) {
				diagnostics.push({
					phase: diagnostic.phase,
					message:
						diagnostic.error instanceof Error
							? diagnostic.error.message
							: String(diagnostic.error),
				});
			},
		});

		drainer.start();
		await waitUntil(() => diagnostics.length === 1);
		await delay(20);
		expect(drainer.isRunning()).toBe(true);
		expect(await drainer.stop()).toBe("stopped");
		expect(diagnostics).toEqual([
			{ phase: "list_active_flow_runs", message: "disk I/O error" },
		]);
	});
});

function completionScript(
	name: string,
	handoffText: string,
): FakeProviderScript {
	return {
		script_id: name,
		events: [
			{
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: `${name}-call`,
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: handoffText },
				},
			},
		],
	};
}

async function waitUntil(
	predicate: () => boolean | Promise<boolean>,
	timeoutMs = 2_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() >= deadline) {
			throw new Error(`Condition was not met within ${timeoutMs}ms`);
		}
		await delay(5);
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred<T>(): {
	promise: Promise<T>;
	resolve(value: T): void;
} {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

function readCurrentFlow(
	db: SessionDbHandle,
	flowRunId: string,
): { status: string; terminal_at: string | null } | undefined {
	return db.sqlite
		.prepare("SELECT status, terminal_at FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as
		| { status: string; terminal_at: string | null }
		| undefined;
}

function nonterminalNodeCount(db: SessionDbHandle, flowRunId: string): number {
	return (
		db.sqlite
			.prepare(`
				SELECT COUNT(*) AS count FROM node_runs
				WHERE flow_run_id=?
				  AND status NOT IN ('succeeded','failed','cancelled','interrupted')
			`)
			.get(flowRunId) as { count: number }
	).count;
}

function listCurrentInputRequests(
	db: SessionDbHandle,
	flowRunId: string,
): Array<{ input_request_id: string; status: string }> {
	return db.sqlite
		.prepare(`
			SELECT input.input_request_id, input.status
			FROM input_requests AS input
			JOIN tool_invocations AS tool
			  ON tool.tool_invocation_id=input.input_request_id
			JOIN node_runs AS node ON node.node_run_id=tool.direct_node_run_id
			WHERE node.flow_run_id=?
			ORDER BY input.input_request_id
		`)
		.all(flowRunId) as Array<{ input_request_id: string; status: string }>;
}

function latestGlobalEventSeq(db: SessionDbHandle): number {
	return Number(
		(
			db.sqlite
				.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events")
				.get() as { event_seq: number }
		).event_seq,
	);
}

function latestExactFlowEventSeq(
	db: SessionDbHandle,
	flowRunId: string,
): number {
	return Number(
		(
			db.sqlite
				.prepare(`
					SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events
					WHERE subject_kind='flow_run' AND subject_id=?
				`)
				.get(flowRunId) as { event_seq: number }
		).event_seq,
	);
}
