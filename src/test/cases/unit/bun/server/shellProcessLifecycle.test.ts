import { describe, expect, it } from "vitest";
import {
	type AppServerContext,
	cleanupSessionShellProcesses,
	createInMemoryServerPushBus,
	observeManagedShellProcessNaturalExits,
	postShellProcessStopRoute,
	readOperationDetail,
} from "../../../../../server";
import { createShellProcessCleanupService } from "../../../../../execution";
import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	settleManagedShell,
	markFlowRunRunning,
	startNodeRun,
} from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import type { ShellSupervisorStopResult } from "../../../../../tools";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendNativeDirectToolEvent } from "../../../../support/fixtures/server/nativeToolInvocationFixtures.support";

describe("server command boundary: managed shell process lifecycle", () => {
	it("summarizes shell process diagnostics without raw diagnostic bodies", async () => {
		const db = await openTempSessionDb();
		const operationId = "tool_invocation_shell_process_diagnostic_summary";
		const processRef = "process_shell_process_diagnostic_summary";
		prepareFreshShellNode(db, "shell_process_diagnostic_summary");
		startFreshManagedShell(db, {
			suffix: "shell_process_diagnostic_summary",
			operationId,
			processRef,
		});
		settleManagedShell(db, {
			process_ref: processRef,
			outcome: "unknown",
			stdout_bytes: 0,
			stderr_bytes: 0,
			stdout_truncated: false,
			stderr_truncated: false,
			diagnostics: {
				observation_kind: "stop",
				status: "kill_failed",
				stop_signal: "SIGTERM",
				escalated: true,
				duration_ms: 12,
				error: {
					code: "secret_shell_process_diagnostic_code",
					message: "secret shell process diagnostic body",
					retryable: true,
					detail_json: {
						nested: "secret nested shell process diagnostic body",
					},
				},
			},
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
		};

		const detail = await readOperationDetail(context, operationId);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "shell",
			view: {
				kind: "shell",
				operation_status: "finished",
				outcome: "success",
				cwd_summary: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: ".",
					display_name: expect.any(String),
				},
				process: {
					process_ref: processRef,
					operation_status: "crashed",
					outcome: "unknown",
					terminal: { kind: "crashed" },
					cwd_summary: {
						value_kind: "absolute",
						is_absolute: true,
						inside_project: true,
						relative_path: ".",
						display_name: expect.any(String),
					},
					diagnostic: {
						json_kind: "object",
						field_count: 6,
						has_code: false,
						has_message: false,
						has_retryable: false,
						has_nested_values: true,
						has_string_values: true,
						has_number_values: true,
						has_boolean_values: true,
					},
				},
			},
		});
		const serialized = JSON.stringify(detail);
		expect(Buffer.byteLength(serialized)).toBeLessThan(8 * 1024);
		expect(serialized).not.toContain("diagnostic_json");
		expect(serialized).not.toContain("secret_shell_process_diagnostic_code");
		expect(serialized).not.toContain("secret shell process diagnostic body");
		expect(serialized).not.toContain(
			"secret nested shell process diagnostic body",
		);
		expect(serialized).not.toContain('"detail_json"');
	});

	it("summarizes shell tool errors without raw error bodies", async () => {
		const db = await openTempSessionDb();
		prepareFreshShellNode(db, "shell_error_summary");
		const operationId = "tool_invocation_shell_error_summary";
		const processRef = "process_shell_error_summary";
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};

		startFreshManagedShell(db, {
			suffix: "shell_error_summary",
			operationId,
			processRef,
		});
		settleManagedShell(db, {
			process_ref: processRef,
			outcome: "failure",
			exit_code: 7,
			timed_out: false,
			stdout_bytes: 0,
			stderr_bytes: 0,
			stdout_truncated: false,
			stderr_truncated: false,
			diagnostics: {
				code: "shell_exit_nonzero",
				message: "Shell command failed.",
				retryable: false,
				detail_json: {
					secret: "secret shell error detail body",
				},
			},
			terminal_at: "2026-05-16T00:18:21.000Z",
		});

		const detail = await readOperationDetail(context, operationId);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "shell",
			view: {
				kind: "shell",
				tool_invocation_id: "tool_invocation_shell_error_summary",
				operation_status: "finished",
				outcome: "success",
				process: {
					process_ref: processRef,
					operation_status: "finished",
					outcome: "failure",
					terminal: { kind: "exit", exit_code: 7, timed_out: false },
				},
				error: {
					code: "shell_exit_nonzero",
					message: "Shell command failed.",
					retryable: false,
					has_detail_body: true,
					detail: {
						json_kind: "object",
						field_count: 1,
						has_code: false,
						has_message: false,
						has_retryable: false,
						has_nested_values: false,
						has_string_values: true,
					},
				},
			},
		});
		const serialized = JSON.stringify(detail);
		expect(serialized).not.toContain("error_json");
		expect(serialized).not.toContain("detail_json");
		expect(serialized).not.toContain("secret shell error detail body");
	});

	it("shows managed async shell process status and stops it through operation-scoped command route", async () => {
		const db = await openTempSessionDb();
		prepareFreshShellNode(db, "shell_stop");
		const stopCalls: string[] = [];
		const durableStatesAtStop: Array<{
			operation_status: string;
			outcome: string | null;
		}> = [];
		const serverPushBus = createInMemoryServerPushBus();
		let runtimeOwnerActive = true;
		const subscription = serverPushBus.subscribe({
			sessionId: "session_app_server",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			serverPushBus,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessController: {
				snapshot(processRef) {
					if (!runtimeOwnerActive) return undefined;
					return {
						process_ref: processRef,
						command: "java SimpleHttpServer",
						status: "running",
						exit_code: null,
						signal: null,
						stdout: { text: "", bytes: 0, truncated: false },
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 7,
					};
				},
				async stop({ processRef, signal }) {
					durableStatesAtStop.push(
						db.sqlite
							.prepare(
								"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
							)
							.get(processRef) as {
							operation_status: string;
							outcome: string | null;
						},
					);
					stopCalls.push(`${processRef}:${signal ?? "SIGTERM"}`);
					const failedOnce = stopCalls.length === 1;
					if (!failedOnce) runtimeOwnerActive = false;
					return {
						process_ref: processRef,
						found: true,
						status: failedOnce ? "kill_failed" : "stopped",
						stop_signal: signal ?? "SIGTERM",
						escalated: false,
						exit_code: null,
						signal: "SIGTERM",
						stdout: {
							text: "BEGIN:\n...[truncated 70 byte(s)]...\n:END\n",
							bytes: 96,
							truncated: true,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 7,
					};
				},
			},
		};

		startFreshManagedShell(db, {
			suffix: "shell_stop",
			operationId: "tool_invocation_shell_stop",
			processRef: "process_tool_invocation_shell_stop",
		});

		const beforeStop = await readOperationDetail(
			context,
			"tool_invocation_shell_stop",
		);
		expect(beforeStop).toMatchObject({
			status: "ok",
			detail_kind: "shell",
			actions: [
				{
					action_id: "shell_process.stop",
					label: "Stop",
					kind: "command",
				},
			],
			view: {
				kind: "shell",
				process_ref: "process_tool_invocation_shell_stop",
				operation_status: "finished",
				outcome: "success",
				process: {
					process_ref: "process_tool_invocation_shell_stop",
					origin_tool_invocation_id: "tool_invocation_shell_stop",
					operation_status: "running",
					command: "java SimpleHttpServer",
					readiness_value: {
						kind: "http_get",
						status: "ready",
						url: expect.stringContaining("view=safe"),
						expected_status: 200,
						status_code: 200,
					},
				},
			},
		});
		if (beforeStop.status !== "ok") {
			throw new Error("Expected shell operation detail before stop.");
		}
		const serializedBeforeStop = JSON.stringify(beforeStop);
		expect(serializedBeforeStop).not.toContain("readiness_json");
		expect(serializedBeforeStop).not.toContain("async_lifecycle_json");
		// The readiness URL is shown as configured.
		expect(serializedBeforeStop).toContain(
			"http://READINESS_PRIVATE_USER:READINESS_PRIVATE_PASSWORD@127.0.0.1:8080",
		);
		expect(serializedBeforeStop).toContain("access_token=READINESS_PRIVATE_TOKEN&view=safe");
		expect(serializedBeforeStop).not.toContain("[redacted]");
		expect(serializedBeforeStop).not.toContain("last_event_seq");
		expect(serializedBeforeStop).not.toContain("created_event_seq");

		const stopRoute = await postShellProcessStopRoute(
			context,
			{
				sessionId: "session_app_server",
				operationId: "tool_invocation_shell_stop",
			},
			{
				client_command_id: "client_shell_stop",
				payload: {
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_shell_stop",
					},
				},
			},
		);
		expect(stopRoute).toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "shell_process.stop",
				read_model_hint: {
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "tool_invocation_shell_stop",
				},
			},
		});
		expect(stopCalls).toEqual([
			"process_tool_invocation_shell_stop:SIGTERM",
			"process_tool_invocation_shell_stop:SIGTERM",
		]);
		expect(durableStatesAtStop).toEqual([
			{ operation_status: "finished", outcome: "cancelled" },
			{ operation_status: "finished", outcome: "cancelled" },
		]);
		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "target_updated",
				session_id: "session_app_server",
				affected_targets: expect.arrayContaining([
					{
						kind: "operation",
						session_id: "session_app_server",
						operation_id: "tool_invocation_shell_stop",
					},
				]),
				read_model_hints: expect.arrayContaining([
					{
						kind: "operation_detail",
						session_id: "session_app_server",
						operation_id: "tool_invocation_shell_stop",
					},
				]),
			},
		});
		subscription.close();
		const afterStop = await readOperationDetail(
			context,
			"tool_invocation_shell_stop",
		);
		expect(afterStop).toMatchObject({
			status: "ok",
			actions: [],
			view: {
				kind: "shell",
				operation_status: "finished",
				outcome: "success",
				process: {
					operation_status: "finished",
					outcome: "cancelled",
					terminal: { kind: "cancelled" },
					terminal_at: expect.any(String),
				},
			},
		});
		if (afterStop.status !== "ok" || afterStop.view.kind !== "shell") {
			throw new Error("Expected shell operation detail after stop.");
		}
		await expect(
			postShellProcessStopRoute(
				context,
				{
					sessionId: "session_app_server",
					operationId: "tool_invocation_shell_stop",
				},
				{
					client_command_id: "client_shell_stop_again",
					payload: {
						requested_by: {
							actor_id: "actor_captain",
						},
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "already_applied",
				read_model_hint: {
					kind: "operation_detail",
					operation_id: "tool_invocation_shell_stop",
				},
			},
		});
		expect(stopCalls).toEqual([
			"process_tool_invocation_shell_stop:SIGTERM",
			"process_tool_invocation_shell_stop:SIGTERM",
		]);
		await expect(
			postShellProcessStopRoute(
				context,
				{
					sessionId: "session_app_server",
					operationId: "tool_invocation_shell_stop",
				},
				{ client_command_id: "client_bad", payload: {} },
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_requested_by",
			},
		});
		await expect(
			postShellProcessStopRoute(
				context,
				{
					sessionId: "session_other",
					operationId: "tool_invocation_shell_stop",
				},
				{ client_command_id: "client_wrong", payload: {} },
			),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				operation_id: "tool_invocation_shell_stop",
			},
		});
		await expect(
			postShellProcessStopRoute(
				context,
				{ sessionId: "session_app_server", operationId: "operation_missing" },
				{ client_command_id: "client_missing", payload: {} },
			),
		).resolves.toMatchObject({
			http_status: 404,
			body: {
				status: "not_found",
				operation_id: "operation_missing",
			},
		});
	});

	it("retries the exact retained Shell owner for Turn, Flow, Session, and recovery cleanup", async () => {
		const reasons = [
			"turn_interrupted",
			"flow_terminal",
			"session_close",
			"recovery_cancel",
		] as const;
		for (const reason of reasons) {
			const db = await openTempSessionDb();
			const suffix = `bounded_retry_${reason}`;
			const processRef = `process_${suffix}`;
			prepareFreshShellNode(db, suffix);
			startFreshManagedShell(db, {
				suffix,
				operationId: `tool_invocation_${suffix}`,
				processRef,
			});
			let live = true;
			let attempts = 0;
			const durableStatesAtSignal: Array<{
				operation_status: string;
				outcome: string | null;
			}> = [];
			const cleanup = createShellProcessCleanupService({
				db,
				now: () => "2026-05-16T00:19:00.000Z",
				shellProcessController: {
					snapshot(requestedProcessRef) {
						if (!live || requestedProcessRef !== processRef) return undefined;
						return {
							process_ref: processRef,
							command: "java SimpleHttpServer",
							status: "running",
							exit_code: null,
							signal: null,
							stdout: { text: "", bytes: 0, truncated: false },
							stderr: { text: "", bytes: 0, truncated: false },
							duration_ms: 4,
						};
					},
					async stop({
						processRef: requestedProcessRef,
						signal,
						reason: actual,
					}) {
						expect(requestedProcessRef).toBe(processRef);
						expect(actual).toBe(reason);
						durableStatesAtSignal.push(
							db.sqlite
								.prepare(
									"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
								)
								.get(processRef) as {
								operation_status: string;
								outcome: string | null;
							},
						);
						attempts += 1;
						if (attempts === 1 && reason === "turn_interrupted") {
							throw new Error("private_first_signal_failure");
						}
						if (attempts === 1) {
							return shellStopResult(processRef, signal, "kill_failed");
						}
						live = false;
						return shellStopResult(processRef, signal, "stopped");
					},
				},
			});
			const result = await cleanup.cleanupManagedProcesses({
				flowRunId: `flow_run_bounded_retry_${reason}`,
				reason,
			});
			expect(result.failures).toBeUndefined();
			expect(result.observations).toEqual([
				expect.objectContaining({
					processRef,
					operationId: processRef,
					status: "stopped",
				}),
			]);
			expect(attempts).toBe(2);
			expect(live).toBe(false);
			expect(durableStatesAtSignal).toEqual([
				{
					operation_status: "finished",
					outcome: reason === "turn_interrupted" ? "interrupted" : "cancelled",
				},
				{
					operation_status: "finished",
					outcome: reason === "turn_interrupted" ? "interrupted" : "cancelled",
				},
			]);
			await expect(
				cleanup.cleanupManagedProcesses({
					flowRunId: `flow_run_bounded_retry_${reason}`,
					reason,
				}),
			).resolves.toMatchObject({
				observations: [],
				skipped: [{ processRef, reason: "inactive" }],
			});
			expect(attempts).toBe(2);
		}
	});

	it("maps session-close shell cleanup hook to process refs and read hints", async () => {
		const db = await openTempSessionDb();
		let requestedReason = "";
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessCleanupService: {
				async cleanupManagedProcesses(input) {
					requestedReason = input.reason;
					return {
						reason: "session_close",
						observations: [
							{
								processRef: "process_session_cleanup",
								operationId: "operation_session_cleanup",
								flowRunId: "flow_run_session_cleanup",
								status: "stopped",
								latestEventSeq: 42,
							},
						],
						skipped: [
							{
								processRef: "process_already_terminal",
								operationId: "operation_already_terminal",
								reason: "inactive",
							},
						],
						latestEventSeq: 42,
					};
				},
				async observeNaturalExitedProcesses() {
					throw new Error("unused");
				},
				async observeLostManagedProcesses() {
					throw new Error("unused");
				},
			},
		};

		await expect(cleanupSessionShellProcesses(context)).resolves.toEqual({
			status: "completed",
			session_id: "session_app_server",
			reason: "session_close",
			observed_process_refs: ["process_session_cleanup"],
			skipped_process_refs: ["process_already_terminal"],
			latest_event_seq: 42,
			read_model_hints: [
				{ kind: "session_processes", session_id: "session_app_server" },
				{
					kind: "flow_run_page",
					session_id: "session_app_server",
					flow_run_id: "flow_run_session_cleanup",
				},
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "operation_session_cleanup",
				},
			],
		});
		expect(requestedReason).toBe("session_close");
	});

	it("maps retained terminal-persistence cleanup codes into bounded session-close diagnostics", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessCleanupService: {
				async cleanupManagedProcesses() {
					return {
						reason: "session_close" as const,
						observations: [],
						skipped: [],
						failures: [
							{
								component: "shell_process" as const,
								code: "shell_process_cleanup_failed" as const,
								processRef: "process_retained_diagnostic",
								retryable: true as const,
								attempts: 4,
								fallback_terminal_failure_code:
									"fallback_terminal_persistence_failed" as const,
								last_failure_code: "terminal_cleanup_kill_failed" as const,
							},
						],
					};
				},
				async observeNaturalExitedProcesses() {
					throw new Error("unused");
				},
				async observeLostManagedProcesses() {
					throw new Error("unused");
				},
			},
		};

		await expect(cleanupSessionShellProcesses(context)).resolves.toEqual({
			status: "unavailable",
			session_id: "session_app_server",
			reason: "session_close",
			error: {
				code: "shell_process_cleanup_failed",
				message: "Session cleanup retained 1 exact process owner(s).",
				details: {
					process_refs: ["process_retained_diagnostic"],
					cleanup_failures: [
						{
							resource_kind: "shell_process",
							resource_id: "process_retained_diagnostic",
							status: "retained",
							attempts: 4,
							fallback_terminal_failure_code:
								"fallback_terminal_persistence_failed",
							last_failure_code: "terminal_cleanup_kill_failed",
						},
					],
				},
			},
		});
	});

	it("maps natural shell exits to process refs, read hints, and supervisor cleanup", async () => {
		const db = await openTempSessionDb();
		const forgotten: string[] = [];
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessNaturalExitSource: {
				snapshot() {
					throw new Error("unused");
				},
				listExitedProcesses() {
					return [
						{
							process_ref: "process_natural_exit",
							command: "java SimpleHttpServer",
							status: "exited",
							exit_code: 0,
							signal: null,
							stdout: {
								text: "natural exit\n",
								bytes: 13,
								truncated: false,
							},
							stderr: { text: "", bytes: 0, truncated: false },
							duration_ms: 12,
						},
						{
							process_ref: "process_not_projected_yet",
							command: "java SimpleHttpServer",
							status: "exited",
							exit_code: 0,
							signal: null,
							stdout: { text: "", bytes: 0, truncated: false },
							stderr: { text: "", bytes: 0, truncated: false },
							duration_ms: 1,
						},
					];
				},
				forgetExitedProcess(processRef) {
					forgotten.push(processRef);
					return true;
				},
			},
			shellProcessCleanupService: {
				async cleanupManagedProcesses() {
					throw new Error("unused");
				},
				async observeNaturalExitedProcesses(input) {
					expect(
						input.snapshots.map((snapshot) => snapshot.process_ref),
					).toEqual(["process_natural_exit", "process_not_projected_yet"]);
					return {
						reason: "natural_exit",
						observations: [
							{
								processRef: "process_natural_exit",
								operationId: "operation_natural_exit",
								flowRunId: "flow_run_natural_exit",
								status: "exited",
								latestEventSeq: 43,
							},
						],
						skipped: [
							{
								processRef: "process_not_projected_yet",
								operationId: "",
								reason: "not_found",
							},
						],
						latestEventSeq: 43,
					};
				},
				async observeLostManagedProcesses() {
					throw new Error("unused");
				},
			},
		};

		await expect(
			observeManagedShellProcessNaturalExits(context),
		).resolves.toEqual({
			status: "completed",
			session_id: "session_app_server",
			reason: "natural_exit",
			observed_process_refs: ["process_natural_exit"],
			skipped_process_refs: ["process_not_projected_yet"],
			latest_event_seq: 43,
			read_model_hints: [
				{ kind: "session_processes", session_id: "session_app_server" },
				{
					kind: "flow_run_page",
					session_id: "session_app_server",
					flow_run_id: "flow_run_natural_exit",
				},
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "operation_natural_exit",
				},
			],
		});
		expect(forgotten).toEqual(["process_natural_exit"]);
	});
});

function prepareFreshShellNode(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	suffix: string,
): void {
	const graphSnapshotId = `graph_version_${suffix}`;
	const graphNodeId = `shell_${suffix}`;
	const graph = createGraphFixtureBuilder()
		.start("start")
		.shellNode(graphNodeId, { command: "echo fresh-shell-fixture" })
		.end("end")
		.edge(`edge_start_${suffix}`, "start", graphNodeId)
		.edge(`edge_${suffix}_end`, graphNodeId, "end")
		.build();
	createGraphWithSnapshot(db, {
		graph_id: `graph_${suffix}`,
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(graph),
	});
	createFlowRun(db, {
		flow_run_id: `flow_run_${suffix}`,
		graph_snapshot_id: graphSnapshotId,
		created_at: "2026-05-16T00:18:00.000Z",
	});
	markFlowRunRunning(db, `flow_run_${suffix}`, "2026-05-16T00:18:01.000Z");
	createNodeRun(db, {
		node_run_id: `node_run_${suffix}`,
		flow_run_id: `flow_run_${suffix}`,
		graph_node_id: graphNodeId,
		status: "ready",
		created_at: "2026-05-16T00:18:02.000Z",
	});
	startNodeRun(db, `node_run_${suffix}`, "2026-05-16T00:18:03.000Z");
}

function startFreshManagedShell(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	input: { suffix: string; operationId: string; processRef: string },
): void {
	const flowRunId = `flow_run_${input.suffix}`;
	const nodeRunId = `node_run_${input.suffix}`;
	const graphSnapshotId = `graph_version_${input.suffix}`;
	const graphNodeId = `shell_${input.suffix}`;
	const readinessUrl =
		`http://READINESS_PRIVATE_USER:READINESS_PRIVATE_PASSWORD@127.0.0.1:8080` +
		`${db.session.project_root}/private/readiness-secret.txt` +
		"?access_token=READINESS_PRIVATE_TOKEN&view=safe";
	const toolInput = {
		command: "java SimpleHttpServer",
		mode: "background",
		readiness: {
			kind: "http_get",
			url: readinessUrl,
			expected_status: 200,
		},
		async_lifecycle: {
			kill_on_flow_terminal: true,
			kill_on_session_close: true,
		},
	};
	const provenance = {
		actor_id: "actor_captain",
		flow_run_id: flowRunId,
		node_run_id: nodeRunId,
		graph_version_id: graphSnapshotId,
		graph_node_id: graphNodeId,
	};
	appendNativeDirectToolEvent(db, {
		event_id: `evt_${input.suffix}_started`,
		event_type: "tools.tool_invocation.started",
		occurred_at: "2026-05-16T00:18:10.000Z",
		...provenance,
		operation_id: input.operationId,
		payload: {
			tool_invocation_id: input.operationId,
			operation_id: input.operationId,
			tool_kind: "shell",
			tool_id: "tool:shell.exec",
			invocation_surface: "shell_node",
			input: toolInput,
			provenance,
		},
	});
	appendNativeDirectToolEvent(db, {
		event_id: `evt_${input.suffix}_completed`,
		event_type: "tools.tool_invocation.completed",
		occurred_at: "2026-05-16T00:18:11.000Z",
		...provenance,
		operation_id: input.operationId,
		payload: {
			tool_invocation_id: input.operationId,
			operation_id: input.operationId,
			operation_status: "finished",
			outcome: "success",
			result: {
				ok: true,
				summary: `Started async shell process ${input.processRef}.`,
				structured: {
					mode: "background",
					command_display: toolInput.command,
					cwd: db.session.project_root,
					shell: null,
					process_ref: input.processRef,
					status: "ready",
					timed_out: false,
					duration_ms: 3,
					ownership_scope: "tool_invocation",
					readiness: {
						kind: "http_get",
						status: "ready",
						url: readinessUrl,
						expected_status: 200,
						status_code: 200,
					},
				},
			},
		},
	});
}

function shellStopResult(
	processRef: string,
	signal: string | undefined,
	status: "kill_failed" | "stopped",
): ShellSupervisorStopResult {
	return {
		process_ref: processRef,
		found: true,
		status,
		stop_signal: signal ?? "SIGTERM",
		escalated: status === "kill_failed",
		exit_code: null,
		signal: status === "stopped" ? "SIGTERM" : null,
		stdout: {
			text: status === "stopped" ? "cleanup\n" : "",
			bytes: status === "stopped" ? 8 : 0,
			truncated: false,
		},
		stderr: { text: "", bytes: 0, truncated: false },
		duration_ms: status === "stopped" ? 5 : 4,
	};
}
