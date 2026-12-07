import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { createManagedAsyncRealShellAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	type AppServerContext,
	createInMemoryServerPushBus,
	getShellLiveOutputSnapshotRoute,
	readShellLiveOutputSnapshot,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	type SessionDbHandle,
	readStoredEventsSync,
	settleManagedShell,
} from "../../../../../storage";
import { createRealShellToolHandlers } from "../../../../../tools";
import {
	appendManagedAsyncShellProcessRow,
	nodeCommand,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: managed shell live output", () => {
	it("publishes real async shell chunks as one content_delta stream numbered in arrival order", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus({
			now: () => "2026-05-18T01:00:00.000Z",
		});
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const clock = createDeterministicClock({
			now: "2026-05-18T01:00:00.000Z",
			step_ms: 1,
		});
		const context = createManagedAsyncRealShellAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-shell-delta"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
			serverPushBus: bus,
		});
		const processRef = "process_app_server_shell_delta";
		const start = context.shellSupervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\nserver-log\\n'); process.stderr.write('server-err\\n'); setInterval(() => {}, 1000);",
				),
				mode: "background",
				ui_visibility: "visible",
				readiness: {
					kind: "stdout_regex",
					pattern: "ready",
					timeout_ms: 1000,
				},
				output_limit: {
					max_stdout_bytes: 1024,
					max_stderr_bytes: 1024,
				},
			},
			{ processRef },
		);

		const pushes = [
			await nextServerPush(subscription),
			await nextServerPush(subscription),
		];
		await expect(start).resolves.toMatchObject({
			mode: "background",
			process_ref: processRef,
			status: "ready",
		});
		await context.shellSupervisor.stop(processRef);
		subscription.close();

		expect(pushes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "content_delta",
					session_id: "session_app_server",
					stream_id: "shell:process_app_server_shell_delta:output",
					content_kind: "shell_stdout",
					text_delta: expect.stringContaining("server-log"),
				}),
				expect.objectContaining({
					kind: "content_delta",
					session_id: "session_app_server",
					stream_id: "shell:process_app_server_shell_delta:output",
					content_kind: "shell_stderr",
					text_delta: expect.stringContaining("server-err"),
				}),
			]),
		);
		expect(pushes.map((push) => (push as { sequence?: number }).sequence).sort()).toEqual([0, 1]);
		expect(
			readStoredEventsSync(db).filter(
				(event) => event.event_type.startsWith("tools.shell_process."),
			),
		).toHaveLength(0);
		expect(durableArtifactCounts(db)).toEqual({ artifacts: 0, links: 0 });
	});

	it("publishes collapsed real async shell output too, without durable records", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus({
			now: () => "2026-05-18T01:00:00.000Z",
		});
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const clock = createDeterministicClock({
			now: "2026-05-18T01:00:00.000Z",
			step_ms: 1,
		});
		const context = createManagedAsyncRealShellAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-shell-collapsed-delta"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
			serverPushBus: bus,
		});
		const processRef = "process_app_server_shell_collapsed_delta";
		await expect(
			context.shellSupervisor.startAsync(
				{
					command: nodeCommand(
						"process.stdout.write('ready\\ncollapsed-log\\n'); process.stderr.write('collapsed-err\\n'); setInterval(() => {}, 1000);",
					),
					mode: "background",
					ui_visibility: "collapsed",
					readiness: {
						kind: "stdout_regex",
						pattern: "ready",
						timeout_ms: 1000,
					},
					output_limit: {
						max_stdout_bytes: 1024,
						max_stderr_bytes: 1024,
					},
				},
				{ processRef },
			),
		).resolves.toMatchObject({
			mode: "background",
			process_ref: processRef,
			status: "ready",
		});
		await context.shellSupervisor.stop(processRef);
		expect(subscription.pendingCount).toBeGreaterThan(0);
		subscription.close();

		expect(
			readStoredEventsSync(db).filter(
				(event) => event.event_type.startsWith("tools.shell_process."),
			),
		).toHaveLength(0);
		expect(durableArtifactCounts(db)).toEqual({ artifacts: 0, links: 0 });
	});

	it("reads active managed async shell live-output snapshots from the supervisor", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output";
		const processRef = "process_shell_live_output";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output",
			operationId,
			processRef,
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessSnapshotSource: {
				snapshot(requestedProcessRef) {
					expect(requestedProcessRef).toBe(processRef);
					return {
						process_ref: processRef,
						command: "java SimpleHttpServer",
						cwd: db.session.project_root,
						status: "running",
						exit_code: null,
						signal: null,
						stdout: {
							text: "server booted\nrequest GET /\n",
							bytes: 28,
							truncated: false,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 19,
					};
				},
			},
			shellProcessCleanupService: {
				async cleanupManagedProcesses() {
					throw new Error("unused");
				},
				async observeNaturalExitedProcesses() {
					throw new Error("unused");
				},
				async observeLostManagedProcesses() {
					throw new Error("unused");
				},
			},
		};

		const snapshot = await readShellLiveOutputSnapshot(context, operationId);
		expect(snapshot).toMatchObject({
			status: "ok",
			session_id: "session_app_server",
			operation_id: operationId,
			process_ref: processRef,
			storage_operation_status: "running",
			runtime_snapshot_status: "running",
			command: "java SimpleHttpServer",
			cwd_summary: {
				value_kind: "absolute",
				is_absolute: true,
				inside_project: true,
				relative_path: ".",
				display_name: expect.any(String),
			},
			runtime_duration_ms: 19,
			stdout: {
				text: "server booted\nrequest GET /\n",
				bytes: 28,
				truncated: false,
			},
			stderr: { text: "", bytes: 0, truncated: false },
			stream_id: "shell:process_shell_live_output:output",
			read_model_hints: [
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: operationId,
				},
			],
		});
		expect(JSON.stringify(snapshot)).not.toContain(db.session.project_root);
		if (snapshot.status !== "ok") {
			throw new Error("Expected active shell live-output snapshot.");
		}
		expect(snapshot).not.toHaveProperty("archived_output_chunks");
		expect(
			readStoredEventsSync(db).filter(
				(event) => event.event_type.startsWith("tools.shell_process."),
			),
		).toHaveLength(0);
	});

	it("returns unavailable for active shell live-output when no snapshot source is configured", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output_no_source";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output_no_source",
			operationId,
			processRef: "process_shell_live_output_no_source",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};

		await expect(
			readShellLiveOutputSnapshot(context, operationId),
		).resolves.toMatchObject({
			status: "unavailable",
			process_ref: "process_shell_live_output_no_source",
			error: { code: "shell_process_live_output_unavailable" },
		});
	});

	it("returns unavailable for active shell live-output when the supervisor snapshot is missing", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output_missing_snapshot";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output_missing_snapshot",
			operationId,
			processRef: "process_shell_live_output_missing_snapshot",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessSnapshotSource: {
				snapshot() {
					return undefined;
				},
			},
		};

		await expect(
			readShellLiveOutputSnapshot(context, operationId),
		).resolves.toMatchObject({
			status: "unavailable",
			process_ref: "process_shell_live_output_missing_snapshot",
			error: { code: "shell_process_snapshot_unavailable" },
		});
		expect(
			readStoredEventsSync(db).filter(
				(event) => event.event_type.startsWith("tools.shell_process."),
			),
		).toHaveLength(0);
	});

	it("rejects mismatched shell live-output supervisor snapshots", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output_mismatch";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output_mismatch",
			operationId,
			processRef: "process_shell_live_output_mismatch",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessSnapshotSource: {
				snapshot() {
					return {
						process_ref: "process_other",
						command: "java Other",
						status: "running",
						exit_code: null,
						signal: null,
						stdout: { text: "", bytes: 0, truncated: false },
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 1,
					};
				},
			},
		};

		await expect(
			readShellLiveOutputSnapshot(context, operationId),
		).resolves.toMatchObject({
			status: "unavailable",
			process_ref: "process_shell_live_output_mismatch",
			error: {
				code: "shell_process_snapshot_mismatch",
				details: {
					expected_process_ref: "process_shell_live_output_mismatch",
					actual_process_ref: "process_other",
				},
			},
		});
	});

	it("returns not_active for terminal shell live-output rows without reading a snapshot", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output_terminal";
		const processRef = "process_shell_live_output_terminal";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output_terminal",
			operationId,
			processRef,
		});
		settleManagedShell(db, {
			process_ref: processRef,
			outcome: "cancelled",
			stdout_bytes: 13,
			stderr_bytes: 0,
			stdout_truncated: false,
			stderr_truncated: false,
			stdout_tail: "final output\n",
			stderr_tail: "",
			terminal_at: "2026-05-16T00:18:14.000Z",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessSnapshotSource: {
				snapshot() {
					throw new Error("terminal rows should not read snapshots");
				},
			},
		};

		await expect(
			readShellLiveOutputSnapshot(context, operationId),
		).resolves.toMatchObject({
			status: "not_active",
			process_ref: processRef,
			operation_status: "finished",
			outcome: "cancelled",
			process: {
				process_ref: processRef,
				operation_status: "finished",
				outcome: "cancelled",
				terminal: { kind: "cancelled" },
				stdout: { bytes: 13, truncated: false, tail: "final output\n" },
			},
		});
	});

	it("maps active shell live-output snapshot route reads to a 200 envelope", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output_route_ok";
		const processRef = "process_shell_live_output_route_ok";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output_route_ok",
			operationId,
			processRef,
		});
		let snapshotReads = 0;
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessSnapshotSource: {
				snapshot(requestedProcessRef) {
					snapshotReads += 1;
					expect(requestedProcessRef).toBe(processRef);
					return {
						process_ref: processRef,
						command: "java SimpleHttpServer",
						cwd: db.session.project_root,
						status: "running",
						exit_code: null,
						signal: null,
						stdout: {
							text: "server booted\n",
							bytes: 14,
							truncated: false,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 21,
					};
				},
			},
		};

		await expect(
			getShellLiveOutputSnapshotRoute(context, {
				sessionId: "session_app_server",
				operationId,
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				session_id: "session_app_server",
				operation_id: operationId,
				process_ref: processRef,
				stream_id: "shell:process_shell_live_output_route_ok:output",
			},
		});
		expect(snapshotReads).toBe(1);
	});

	it("rejects wrong-session shell live-output snapshot routes before reading snapshots", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output_route_wrong_session";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output_route_wrong_session",
			operationId,
			processRef: "process_shell_live_output_route_wrong_session",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessSnapshotSource: {
				snapshot() {
					throw new Error("wrong-session route should not read snapshots");
				},
			},
		};

		await expect(
			getShellLiveOutputSnapshotRoute(context, {
				sessionId: "session_other",
				operationId,
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				operation_id: operationId,
			},
		});
	});

	it("maps missing and unavailable shell live-output snapshot route reads", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output_route_unavailable";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output_route_unavailable",
			operationId,
			processRef: "process_shell_live_output_route_unavailable",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};

		await expect(
			getShellLiveOutputSnapshotRoute(context, {
				sessionId: "session_app_server",
				operationId: "operation_missing",
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_app_server",
				operation_id: "operation_missing",
			},
		});
		await expect(
			getShellLiveOutputSnapshotRoute(context, {
				sessionId: "session_app_server",
				operationId,
			}),
		).resolves.toMatchObject({
			http_status: 503,
			body: {
				status: "unavailable",
				process_ref: "process_shell_live_output_route_unavailable",
				error: { code: "shell_process_live_output_unavailable" },
			},
		});
	});

	it("maps terminal and projection-unavailable shell live-output snapshot routes", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_output_route_terminal";
		const processRef = "process_shell_live_output_route_terminal";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_output_route_terminal",
			operationId,
			processRef,
		});
		settleManagedShell(db, {
			process_ref: processRef,
			outcome: "cancelled",
			stdout_bytes: 13,
			stderr_bytes: 0,
			stdout_truncated: false,
			stderr_truncated: false,
			stdout_tail: "final output\n",
			stderr_tail: "",
			terminal_at: "2026-05-16T00:18:14.000Z",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessSnapshotSource: {
				snapshot() {
					throw new Error("terminal rows should not read snapshots");
				},
			},
		};

		await expect(
			getShellLiveOutputSnapshotRoute(context, {
				sessionId: "session_app_server",
				operationId,
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "not_active",
				process_ref: processRef,
				operation_status: "finished",
				outcome: "cancelled",
			},
		});
	});

	it("attributes managed async real shell through a named runtime capability", async () => {
		const db = await openTempSessionDb();

		expect(() =>
			createManagedAsyncRealShellAppServerContext({
				sessionId: "session_app_server",
				projectRoot: db.session.project_root,
				db,
				ids: createDeterministicIdSource("server-managed-shell-capability"),
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({ scripts: [] }),
				extraCapabilities: [
					{
						capability_id: "runtime.duplicate_managed_shell",
						phase: "phase2",
						handlers: createRealShellToolHandlers(),
					},
				],
			}),
		).toThrow(
			"Tool tool:shell.exec is registered by both runtime.shell.real_managed_async and runtime.duplicate_managed_shell.",
		);
	});
});

function durableArtifactCounts(db: SessionDbHandle): {
	artifacts: number;
	links: number;
} {
	const artifacts = db.sqlite.prepare("SELECT COUNT(*) AS count FROM artifacts").get() as {
		count: number;
	};
	const links = db.sqlite.prepare("SELECT COUNT(*) AS count FROM artifact_links").get() as {
		count: number;
	};
	return { artifacts: artifacts.count, links: links.count };
}

async function nextServerPush(subscription: {
	next(): Promise<IteratorResult<unknown>>;
}): Promise<unknown> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			subscription.next().then((result) => {
				if (result.done) throw new Error("ServerPush subscription closed.");
				return result.value;
			}),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error("Timed out waiting for ServerPush.")),
					2000,
				);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}
