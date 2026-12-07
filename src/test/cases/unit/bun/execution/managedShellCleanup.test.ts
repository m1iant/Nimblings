import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	type SessionDbHandle,
	getArtifactTextSync,
	listShellProcessesSync,
	readStoredEventsSync,
} from "../../../../../storage";
import {
	type ManagedShellProcessSnapshot,
	type ShellSupervisorStopResult,
	} from "../../../../../tools";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { waitForCondition } from "../../../../support/harnesses/toolsHarness";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";

describe("flow deterministic runtime slice: managed shell cleanup", () => {
	it("cleans up active managed async shell processes when a FlowRun reaches terminal state", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_async_shell_cleanup",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("start_server", {
					label: "Start Server",
					tool_name: "tool:shell.exec",
					input: {
						command: "java SimpleHttpServer",
						mode: "background",
						readiness: { kind: "process_started" },
					},
				})
				.end("end")
				.edge("e_start_server", "start", "start_server")
				.edge("e_server_end", "start_server", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:45.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("async-shell-cleanup");
		const stopCalls: string[] = [];
		const stoppedProcesses = new Set<string>();
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: ids,
			shellProcessController: {
				snapshot(processRef) {
					return stoppedProcesses.has(processRef)
						? undefined
						: managedReadySnapshot(processRef, "GET / 200\n");
				},
				async stop({ processRef, signal, reason }) {
					stopCalls.push(`${processRef}:${signal}:${reason}`);
					stoppedProcesses.add(processRef);
					return {
						process_ref: processRef,
						found: true,
						status: "stopped",
						stop_signal: signal ?? "SIGTERM",
						escalated: false,
						exit_code: null,
						signal: "SIGTERM",
						stdout: {
							text: "GET / 200\n",
							bytes: 10,
							truncated: false,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 5,
					};
				},
			},
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_cleanup",
			clientCommandId: "client_command_async_shell_cleanup",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_cleanup",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		const processRows = await listShellProcessesSync(db, {
			flowRunId: started.flowRunId,
		});
		expect(processRows).toEqual([
			expect.objectContaining({
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "cancelled",
				}),
				terminal: { kind: "cancelled" },
				command: "java SimpleHttpServer",
				diagnostics_json: expect.objectContaining({
					observation_kind: "stop_fence",
					cleanup_reason: "flow_terminal",
				}),
			}),
		]);
		expect(stopCalls).toEqual([
			`${processRows[0]?.process_ref}:SIGTERM:flow_terminal`,
		]);
		expect(shellTerminalEvents(db, processRows[0]?.process_ref ?? "")).toEqual([
			expect.objectContaining({
				payload: { operation_status: "finished", outcome: "cancelled" },
			}),
		]);
	});

	it("cleans only the terminal FlowRun's managed async shell process", async () => {
		const firstDb = await openTempSessionDb();
		const secondDb = await openTempSessionDb();
		await persistCompiledGraph(
			firstDb,
			"graph_version_async_shell_scoped_cleanup_first",
			scopedCleanupGraph(),
		);
		await persistCompiledGraph(
			secondDb,
			"graph_version_async_shell_scoped_cleanup_second",
			scopedCleanupGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:47.000Z",
			step_ms: 1,
		});
		const stopCalls: string[] = [];
		const stoppedProcesses = new Set<string>();
		function scopedServices(db: typeof firstDb, label: string) {
			const ids = createDeterministicIdSource(
				`async-shell-scoped-cleanup-${label}`,
			);
			return createCurrentTestFlowServices({
				db,
				ids,
				now: () => clock.tick(),
				extraHandlers: createFakeShellToolHandlers(),
				toolInvocationIds: ids,
				shellProcessController: {
					snapshot(processRef) {
						return stoppedProcesses.has(processRef)
							? undefined
							: managedReadySnapshot(processRef, "scoped cleanup\n");
					},
					async stop({ processRef, signal, reason }) {
						stopCalls.push(`${processRef}:${signal}:${reason}`);
						stoppedProcesses.add(processRef);
						return {
							process_ref: processRef,
							found: true,
							status: "stopped",
							stop_signal: signal ?? "SIGTERM",
							escalated: false,
							exit_code: null,
							signal: "SIGTERM",
							stdout: {
								text: "scoped cleanup\n",
								bytes: 15,
								truncated: false,
							},
							stderr: { text: "", bytes: 0, truncated: false },
							duration_ms: 5,
						};
					},
				},
			});
		}
		const firstServices = scopedServices(firstDb, "first");
		const secondServices = scopedServices(secondDb, "second");

		const first = await firstServices.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_scoped_cleanup_first",
			clientCommandId: "client_command_async_shell_scoped_cleanup_first",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_scoped_cleanup",
				turnId: "turn_first",
			},
		});
		const { drain: firstDrain } = await runUntilWaitingInput(
			firstServices,
			firstDb,
			first.flowRunId,
		);
		const second = await secondServices.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_scoped_cleanup_second",
			clientCommandId: "client_command_async_shell_scoped_cleanup_second",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_scoped_cleanup",
				turnId: "turn_second",
			},
		});
		const { drain: secondDrain } = await runUntilWaitingInput(
			secondServices,
			secondDb,
			second.flowRunId,
		);
		expect(second.flowRunId).not.toBe(first.flowRunId);
		const firstProcess = (
			await listShellProcessesSync(firstDb, { flowRunId: first.flowRunId })
		)[0];
		const secondProcess = (
			await listShellProcessesSync(secondDb, { flowRunId: second.flowRunId })
		)[0];
		expect(firstProcess).toMatchObject({
			operation: { operation_status: "running" },
		});
		expect(secondProcess).toMatchObject({
			operation: { operation_status: "running" },
		});

		await expect(
			firstServices.executionControlService.cancelFlowRun({
				flowRunId: first.flowRunId,
				clientCommandId: "client_command_async_shell_scoped_cleanup_cancel",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_async_shell_scoped_cleanup",
					turnId: "turn_cancel",
				},
			}),
		).resolves.toMatchObject({
			status: "completed",
			targetStatus: "cancelled",
		});
		await expect(firstDrain).resolves.toMatchObject({
			steps: [{ kind: "blocked", reason: "waiting_input" }],
		});
		await expect(
			firstServices.drainSchedulerUntilIdle({ flowRunId: first.flowRunId }),
		).resolves.toMatchObject({ terminalStatus: "cancelled" });

		expect(stopCalls).toEqual([
			`${firstProcess?.process_ref}:SIGTERM:flow_terminal`,
		]);
		expect(
			await listShellProcessesSync(firstDb, { flowRunId: first.flowRunId }),
		).toEqual([
			expect.objectContaining({
				process_ref: firstProcess?.process_ref,
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "cancelled",
				}),
				terminal: { kind: "cancelled" },
			}),
		]);
		expect(
			await listShellProcessesSync(secondDb, { flowRunId: second.flowRunId }),
		).toEqual([
			expect.objectContaining({
				process_ref: secondProcess?.process_ref,
				operation: expect.objectContaining({ operation_status: "running" }),
			}),
		]);
		expect(readNormalizedFlowRunStatus(secondDb, second.flowRunId)).toBe(
			"waiting_input",
		);
		await cancelWaitingFlow(
			secondServices,
			second.flowRunId,
			secondDrain,
			"scoped_second",
		);
	});

	function scopedCleanupGraph() {
		return createGraphFixtureBuilder()
			.start("start")
			.toolNode("start_server", {
				label: "Start Server",
				tool_name: "tool:shell.exec",
				input: {
					command: "java SimpleHttpServer",
					mode: "background",
					readiness: { kind: "process_started" },
				},
			})
			.inputNode("confirm", {
				label: "Confirm",
				prompt: "Continue?",
			})
			.end("end")
			.edge("e_start_server", "start", "start_server")
			.edge("e_server_confirm", "start_server", "confirm")
			.edge("e_confirm_end", "confirm", "end")
			.build();
	}

	it("keeps a thrown turn-interrupted shell stop retryable and records one terminal observation after recovery", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_async_shell_retryable_cleanup",
			scopedCleanupGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:48.000Z",
			step_ms: 1,
		});
		const rawFailure =
			"RAW_SHELL_PROVIDER_PROMPT /Users/private/nimblings/cleanup.sh";
		let stopCalls = 0;
		const toolIds = createDeterministicIdSource(
			"async-shell-retryable-cleanup-tools",
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("async-shell-retryable-cleanup"),
			now: () => clock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: toolIds,
			shellProcessController: {
				snapshot(processRef) {
					return stopCalls >= 3 ? undefined : managedReadySnapshot(processRef);
				},
				async stop({ processRef, signal }) {
					stopCalls += 1;
					if (stopCalls <= 2) throw new Error(rawFailure);
					return {
						process_ref: processRef,
						found: true,
						status: "stopped" as const,
						stop_signal: signal ?? "SIGTERM",
						escalated: false,
						exit_code: null,
						signal: "SIGTERM",
						stdout: { text: "retry cleanup\n", bytes: 14, truncated: false },
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 5,
					};
				},
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_retryable_cleanup",
			clientCommandId: "client_command_async_shell_retryable_cleanup",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_retryable_cleanup",
				turnId: "turn_async_shell_retryable_cleanup",
			},
		});
		const { drain } = await runUntilWaitingInput(
			services,
			db,
			started.flowRunId,
		);
		const [process] = await listShellProcessesSync(db, {
			flowRunId: started.flowRunId,
		});
		expect(process).toMatchObject({
			operation: { operation_status: "running" },
		});

		await expect(
			services.shellProcessCleanupService.cleanupManagedProcesses({
				flowRunId: started.flowRunId,
				reason: "turn_interrupted",
			}),
		).resolves.toEqual({
			reason: "turn_interrupted",
			observations: [],
			skipped: [],
			failures: [
				{
					component: "shell_process",
					code: "shell_process_cleanup_failed",
					processRef: process?.process_ref,
					retryable: true,
				},
			],
		});
		expect(stopCalls).toBe(2);
		expect(
			await listShellProcessesSync(db, { flowRunId: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				process_ref: process?.process_ref,
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "interrupted",
				}),
				terminal: { kind: "interrupted" },
			}),
		]);
		expect(shellTerminalEvents(db, process?.process_ref ?? "")).toHaveLength(1);
		expect(JSON.stringify(readStoredEventsSync(db))).not.toContain(rawFailure);

		await expect(
			services.shellProcessCleanupService.cleanupManagedProcesses({
				flowRunId: started.flowRunId,
				reason: "turn_interrupted",
			}),
		).resolves.toMatchObject({
			reason: "turn_interrupted",
			observations: [
				{
					processRef: process?.process_ref,
					status: "stopped",
				},
			],
			skipped: [],
		});
		expect(stopCalls).toBe(3);
		expect(
			await listShellProcessesSync(db, { flowRunId: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				process_ref: process?.process_ref,
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "interrupted",
				}),
				terminal: { kind: "interrupted" },
			}),
		]);
		expect(shellTerminalEvents(db, process?.process_ref ?? "")).toHaveLength(1);
		await cancelWaitingFlow(
			services,
			started.flowRunId,
			drain,
			"retryable_cleanup",
		);
	});

	it("keeps a returned turn-interrupted kill_failed result private and retries the same process once", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_async_shell_returned_kill_failed",
			scopedCleanupGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:48.500Z",
			step_ms: 1,
		});
		const sentinels = {
			preview: "RETURNED_KILL_FAILED_PREVIEW_SENTINEL",
			full: "RETURNED_KILL_FAILED_FULL_SENTINEL",
			controllerError: "RETURNED_KILL_FAILED_CONTROLLER_ERROR_SENTINEL",
			privatePath: "/Users/private/ainode006/returned-kill-failed.log",
		};
		const stopCalls: Array<{
			processRef: string;
			reason: string | undefined;
		}> = [];
		const attemptsByProcess = new Map<string, number>();
		const toolIds = createDeterministicIdSource(
			"async-shell-returned-kill-failed-tools",
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("async-shell-returned-kill-failed"),
			now: () => clock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: toolIds,
			shellProcessController: {
				snapshot(processRef) {
					return (attemptsByProcess.get(processRef) ?? 0) >= 3
						? undefined
						: managedReadySnapshot(processRef);
				},
				async stop({ processRef, signal, reason }) {
					stopCalls.push({ processRef, reason });
					const attempt = (attemptsByProcess.get(processRef) ?? 0) + 1;
					attemptsByProcess.set(processRef, attempt);
					if (reason !== "turn_interrupted" || attempt <= 2) {
						return returnedKillFailedResult(processRef, signal, sentinels);
					}
					return {
						process_ref: processRef,
						found: true,
						status: "stopped" as const,
						stop_signal: signal ?? "SIGTERM",
						escalated: false,
						exit_code: null,
						signal: "SIGTERM",
						stdout: {
							text: "cleanup recovered\n",
							bytes: 18,
							truncated: false,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 12,
					};
				},
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_returned_kill_failed",
			clientCommandId: "client_command_async_shell_returned_kill_failed",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_returned_kill_failed",
				turnId: "turn_async_shell_returned_kill_failed",
			},
		});
		const { drain } = await runUntilWaitingInput(
			services,
			db,
			started.flowRunId,
		);
		const [process] = await listShellProcessesSync(db, {
			flowRunId: started.flowRunId,
		});
		expect(process).toMatchObject({
			operation: { operation_status: "running" },
		});
		const processRef = process?.process_ref ?? "";
		const artifactCountBefore = storedArtifactCount(db);

		const first =
			await services.shellProcessCleanupService.cleanupManagedProcesses({
				flowRunId: started.flowRunId,
				reason: "turn_interrupted",
			});
		expect(first).toEqual({
			reason: "turn_interrupted",
			observations: [],
			skipped: [],
			failures: [
				{
					component: "shell_process",
					code: "shell_process_cleanup_failed",
					processRef,
					retryable: true,
				},
			],
		});
		expect(stopCalls).toEqual([
			{ processRef, reason: "turn_interrupted" },
			{ processRef, reason: "turn_interrupted" },
		]);
		const firstRows = await listShellProcessesSync(db, {
			flowRunId: started.flowRunId,
		});
		expect(firstRows).toEqual([
			expect.objectContaining({
				process_ref: processRef,
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "interrupted",
				}),
				terminal: { kind: "interrupted" },
			}),
		]);
		expect(shellTerminalEvents(db, processRef)).toHaveLength(1);
		expect(storedArtifactCount(db)).toBe(artifactCountBefore);
		const firstExposedState = JSON.stringify({
			cleanup: first,
			shellRows: firstRows,
			flowRunStatus: readNormalizedFlowRunStatus(db, started.flowRunId),
			events: readStoredEventsSync(db),
			artifacts: await storedArtifactTexts(db),
		});
		for (const sentinel of Object.values(sentinels)) {
			expect(firstExposedState).not.toContain(sentinel);
		}

		const second =
			await services.shellProcessCleanupService.cleanupManagedProcesses({
				flowRunId: started.flowRunId,
				reason: "turn_interrupted",
			});
		expect(second).toMatchObject({
			reason: "turn_interrupted",
			observations: [
				{
					processRef,
					status: "stopped",
				},
			],
			skipped: [],
		});
		expect(second).not.toHaveProperty("failures");
		expect(stopCalls).toEqual([
			{ processRef, reason: "turn_interrupted" },
			{ processRef, reason: "turn_interrupted" },
			{ processRef, reason: "turn_interrupted" },
		]);
		expect(shellTerminalEvents(db, processRef)).toHaveLength(1);
		expect(
			await listShellProcessesSync(db, { flowRunId: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				process_ref: processRef,
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "interrupted",
				}),
				terminal: { kind: "interrupted" },
			}),
		]);
		const secondRows = await listShellProcessesSync(db, {
			flowRunId: started.flowRunId,
		});
		expect(storedArtifactCount(db)).toBe(artifactCountBefore);

		const third =
			await services.shellProcessCleanupService.cleanupManagedProcesses({
				flowRunId: started.flowRunId,
				reason: "turn_interrupted",
			});
		expect(third).toEqual({
			reason: "turn_interrupted",
			observations: [],
			skipped: [
				{
					processRef,
					operationId: process?.process_ref,
					flowRunId: started.flowRunId,
					reason: "inactive",
				},
			],
		});
		expect(stopCalls).toHaveLength(3);
		expect(shellTerminalEvents(db, processRef)).toHaveLength(1);
		expect(storedArtifactCount(db)).toBe(artifactCountBefore);

		const nonInterruptDb = await openTempSessionDb();
		await persistCompiledGraph(
			nonInterruptDb,
			"graph_version_async_shell_returned_kill_failed_non_interrupt",
			scopedCleanupGraph(),
		);
		const nonInterruptClock = createDeterministicClock({
			now: "2026-05-16T00:00:48.750Z",
			step_ms: 1,
		});
		const nonInterruptStopCalls: Array<{
			processRef: string;
			reason: string | undefined;
		}> = [];
		let nonInterruptCanStop = false;
		let nonInterruptStopped = false;
		const nonInterruptToolIds = createDeterministicIdSource(
			"async-shell-returned-kill-failed-non-interrupt-tools",
		);
		const nonInterruptServices = createCurrentTestFlowServices({
			db: nonInterruptDb,
			ids: createDeterministicIdSource(
				"async-shell-returned-kill-failed-non-interrupt",
			),
			now: () => nonInterruptClock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: nonInterruptToolIds,
			shellProcessController: {
				snapshot(processRef) {
					return nonInterruptStopped
						? undefined
						: managedReadySnapshot(processRef);
				},
				async stop({ processRef, signal, reason }) {
					nonInterruptStopCalls.push({ processRef, reason });
					if (nonInterruptCanStop) {
						nonInterruptStopped = true;
						return {
							process_ref: processRef,
							found: true,
							status: "stopped" as const,
							stop_signal: signal ?? "SIGTERM",
							escalated: false,
							exit_code: null,
							signal: "SIGTERM",
							stdout: { text: "", bytes: 0, truncated: false },
							stderr: { text: "", bytes: 0, truncated: false },
							duration_ms: 1,
						};
					}
					return returnedKillFailedResult(processRef, signal, sentinels);
				},
			},
		});
		const nonInterrupt =
			await nonInterruptServices.flowRunService.startGraphVersionRun({
				graphVersionId:
					"graph_version_async_shell_returned_kill_failed_non_interrupt",
				clientCommandId:
					"client_command_async_shell_returned_kill_failed_non_interrupt",
				requestedBy: {
					actorId: "actor_captain",
					conversationId:
						"conversation_async_shell_returned_kill_failed_non_interrupt",
					turnId: "turn_async_shell_returned_kill_failed_non_interrupt",
				},
			});
		const { drain: nonInterruptDrain } = await runUntilWaitingInput(
			nonInterruptServices,
			nonInterruptDb,
			nonInterrupt.flowRunId,
		);
		const [nonInterruptProcess] = await listShellProcessesSync(
			nonInterruptDb,
			{
				flowRunId: nonInterrupt.flowRunId,
			},
		);
		const nonInterruptProcessRef = nonInterruptProcess?.process_ref ?? "";
		const nonInterruptResult =
			await nonInterruptServices.shellProcessCleanupService.cleanupManagedProcesses(
				{
					flowRunId: nonInterrupt.flowRunId,
					reason: "session_close",
				},
			);
		expect(nonInterruptResult).toEqual({
			reason: "session_close",
			observations: [],
			skipped: [],
			failures: [
				{
					component: "shell_process",
					code: "shell_process_cleanup_failed",
					processRef: nonInterruptProcessRef,
					retryable: true,
				},
			],
		});
		expect(nonInterruptStopCalls).toEqual([
			{ processRef: nonInterruptProcessRef, reason: "session_close" },
			{ processRef: nonInterruptProcessRef, reason: "session_close" },
		]);
		expect(
			shellTerminalEvents(nonInterruptDb, nonInterruptProcessRef),
		).toHaveLength(1);
		expect(
			await listShellProcessesSync(nonInterruptDb, {
				flowRunId: nonInterrupt.flowRunId,
			}),
		).toEqual([
			expect.objectContaining({
				process_ref: nonInterruptProcessRef,
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "cancelled",
				}),
				terminal: { kind: "cancelled" },
			}),
		]);
		const nonInterruptRows = await listShellProcessesSync(nonInterruptDb, {
			flowRunId: nonInterrupt.flowRunId,
		});
		const nonInterruptState = JSON.stringify({
			result: nonInterruptResult,
			rows: await listShellProcessesSync(nonInterruptDb, {
				flowRunId: nonInterrupt.flowRunId,
			}),
			events: readStoredEventsSync(nonInterruptDb),
			artifacts: await storedArtifactTexts(nonInterruptDb),
		});
		for (const sentinel of Object.values(sentinels)) {
			expect(nonInterruptState).not.toContain(sentinel);
		}
		nonInterruptCanStop = true;
		await cancelWaitingFlow(
			services,
			started.flowRunId,
			drain,
			"returned_kill_failed",
		);
		await cancelWaitingFlow(
			nonInterruptServices,
			nonInterrupt.flowRunId,
			nonInterruptDrain,
			"returned_kill_failed_non_interrupt",
		);
	});

	it("marks active managed async shell processes lost when FlowRun cancel has no cleanup controller", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_async_shell_cancel_lost",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("start_server", {
					label: "Start Server",
					tool_name: "tool:shell.exec",
					input: {
						command: "java SimpleHttpServer",
						mode: "background",
						readiness: { kind: "process_started" },
					},
				})
				.inputNode("confirm", {
					label: "Confirm",
					prompt: "Continue?",
				})
				.end("end")
				.edge("e_start_server", "start", "start_server")
				.edge("e_server_confirm", "start_server", "confirm")
				.edge("e_confirm_end", "confirm", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:47.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("async-shell-cancel-lost");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: ids,
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_cancel_lost",
			clientCommandId: "client_command_async_shell_cancel_lost",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_cancel_lost",
				turnId: "turn_captain",
			},
		});
		const { drain } = await runUntilWaitingInput(
			services,
			db,
			started.flowRunId,
		);

		const cancelled = await services.executionControlService.cancelFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_command_cancel_async_shell",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_cancel_lost",
				turnId: "turn_cancel",
			},
		});

		expect(cancelled).toMatchObject({
			status: "completed",
			targetStatus: "cancelled",
		});
		await expect(drain).resolves.toMatchObject({
			steps: [{ kind: "blocked", reason: "waiting_input" }],
		});
		await expect(
			services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId }),
		).resolves.toMatchObject({ terminalStatus: "cancelled" });
		expect(
			await listShellProcessesSync(db, { flowRunId: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				operation: expect.objectContaining({
					operation_status: "crashed",
					outcome: "unknown",
				}),
				terminal: { kind: "unknown" },
				diagnostics_json: expect.objectContaining({
					observation_kind: "lost",
					error: expect.objectContaining({
						code: "shell_process_lost",
					}),
				}),
			}),
		]);
	});

	it("cleans up active managed async shell processes on session close", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_async_shell_session_close",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("start_server", {
					label: "Start Server",
					tool_name: "tool:shell.exec",
					input: {
						command: "java SimpleHttpServer",
						mode: "background",
						readiness: { kind: "process_started" },
					},
				})
				.inputNode("confirm", {
					label: "Confirm",
					prompt: "Continue?",
				})
				.end("end")
				.edge("e_start_server", "start", "start_server")
				.edge("e_server_confirm", "start_server", "confirm")
				.edge("e_confirm_end", "confirm", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:49.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("async-shell-session-close");
		const stopCalls: string[] = [];
		const stoppedProcesses = new Set<string>();
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: ids,
			shellProcessController: {
				snapshot(processRef) {
					return stoppedProcesses.has(processRef)
						? undefined
						: managedReadySnapshot(processRef, "session close cleanup\n");
				},
				async stop({ processRef, signal, reason }) {
					stopCalls.push(`${processRef}:${signal}:${reason}`);
					stoppedProcesses.add(processRef);
					return {
						process_ref: processRef,
						found: true,
						status: "stopped",
						stop_signal: signal ?? "SIGTERM",
						escalated: false,
						exit_code: null,
						signal: "SIGTERM",
						stdout: {
							text: "session close cleanup\n",
							bytes: 22,
							truncated: false,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 6,
					};
				},
			},
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_session_close",
			clientCommandId: "client_command_async_shell_session_close",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_session_close",
				turnId: "turn_captain",
			},
		});
		const { drain } = await runUntilWaitingInput(
			services,
			db,
			started.flowRunId,
		);

		const cleanup =
			await services.shellProcessCleanupService.cleanupManagedProcesses({
				reason: "session_close",
			});

		const processRows = await listShellProcessesSync(db, {
			flowRunId: started.flowRunId,
		});
		expect(cleanup).toMatchObject({
			reason: "session_close",
			observations: [
				{
					processRef: processRows[0]?.process_ref,
					operationId: processRows[0]?.process_ref,
					flowRunId: started.flowRunId,
					status: "stopped",
				},
			],
			skipped: [],
			latestEventSeq: expect.any(Number),
		});
		expect(stopCalls).toEqual([
			`${processRows[0]?.process_ref}:SIGTERM:session_close`,
		]);
		expect(processRows).toEqual([
			expect.objectContaining({
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "cancelled",
				}),
				terminal: { kind: "cancelled" },
				stdout: {
					bytes: 22,
					truncated: false,
					tail: "session close cleanup\n",
				},
			}),
		]);
		expect(readNormalizedFlowRunStatus(db, started.flowRunId)).toBe(
			"waiting_input",
		);

		const duplicateCleanup =
			await services.shellProcessCleanupService.cleanupManagedProcesses({
				reason: "session_close",
			});

		expect(duplicateCleanup).toEqual({
			reason: "session_close",
			observations: [],
			skipped: [
				{
					processRef: processRows[0]?.process_ref,
					operationId: processRows[0]?.process_ref,
					flowRunId: started.flowRunId,
					reason: "inactive",
				},
			],
		});
		expect(stopCalls).toEqual([
			`${processRows[0]?.process_ref}:SIGTERM:session_close`,
		]);
		expect(
			await listShellProcessesSync(db, { flowRunId: started.flowRunId }),
		).toEqual(processRows);
		await cancelWaitingFlow(
			services,
			started.flowRunId,
			drain,
			"session_close",
		);
	});

	it("records natural exits for active managed async shell processes", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_async_shell_natural_exit",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("start_server", {
					label: "Start Server",
					tool_name: "tool:shell.exec",
					input: {
						command: "java SimpleHttpServer",
						mode: "background",
						readiness: { kind: "process_started" },
					},
				})
				.inputNode("confirm", {
					label: "Confirm",
					prompt: "Continue?",
				})
				.end("end")
				.edge("e_start_server", "start", "start_server")
				.edge("e_server_confirm", "start_server", "confirm")
				.edge("e_confirm_end", "confirm", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:53.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("async-shell-natural-exit");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: ids,
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_natural_exit",
			clientCommandId: "client_command_async_shell_natural_exit",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_natural_exit",
				turnId: "turn_captain",
			},
		});
		const { drain } = await runUntilWaitingInput(
			services,
			db,
			started.flowRunId,
		);
		const [processRow] = await listShellProcessesSync(db, {
			flowRunId: started.flowRunId,
		});
		expect(processRow).toMatchObject({
			operation: { operation_status: "running" },
		});
		const artifactCountBefore = storedArtifactCount(db);

		const observed =
			await services.shellProcessCleanupService.observeNaturalExitedProcesses({
				snapshots: [
					{
						process_ref: processRow?.process_ref ?? "",
						command: "java SimpleHttpServer",
						status: "exited",
						exit_code: 0,
						signal: null,
						stdout: {
							text: "BEGIN:\n...[truncated 70 byte(s)]...\n:END\n",
							bytes: 96,
							truncated: true,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 12,
					},
				],
			});

		expect(observed).toMatchObject({
			reason: "natural_exit",
			observations: [
				{
					processRef: processRow?.process_ref,
					operationId: processRow?.process_ref,
					flowRunId: started.flowRunId,
					status: "exited",
				},
			],
			skipped: [],
			latestEventSeq: expect.any(Number),
		});
		expect(
			await listShellProcessesSync(db, { flowRunId: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "success",
					terminal_at: expect.any(String),
				}),
				terminal: { kind: "exit", exit_code: 0, timed_out: false },
				stdout: {
					bytes: 96,
					truncated: true,
					tail: "BEGIN:\n...[truncated 70 byte(s)]...\n:END\n",
				},
			}),
		]);
		expect(storedArtifactCount(db)).toBe(artifactCountBefore);
		expect(
			shellTerminalEvents(db, processRow?.process_ref ?? "").at(0),
		).toMatchObject({
			payload: { operation_status: "finished", outcome: "success" },
		});
		await cancelWaitingFlow(services, started.flowRunId, drain, "natural_exit");
	});

	it("records lost observations for active managed async shell processes", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_async_shell_lost_reconciliation",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("start_server", {
					label: "Start Server",
					tool_name: "tool:shell.exec",
					input: {
						command: "java SimpleHttpServer",
						mode: "background",
						readiness: { kind: "process_started" },
					},
				})
				.inputNode("confirm", {
					label: "Confirm",
					prompt: "Continue?",
				})
				.end("end")
				.edge("e_start_server", "start", "start_server")
				.edge("e_server_confirm", "start_server", "confirm")
				.edge("e_confirm_end", "confirm", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:55.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("async-shell-lost-reconciliation");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: ids,
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_async_shell_lost_reconciliation",
			clientCommandId: "client_command_async_shell_lost_reconciliation",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_async_shell_lost_reconciliation",
				turnId: "turn_captain",
			},
		});
		const { drain } = await runUntilWaitingInput(
			services,
			db,
			started.flowRunId,
		);
		const [processRow] = await listShellProcessesSync(db, {
			flowRunId: started.flowRunId,
		});
		expect(processRow).toMatchObject({
			operation: { operation_status: "running" },
		});

		const observed =
			await services.shellProcessCleanupService.observeLostManagedProcesses({
				processRefs: [processRow?.process_ref ?? "", "process_missing"],
			});

		expect(observed).toMatchObject({
			reason: "lost_reconciliation",
			observations: [
				{
					processRef: processRow?.process_ref,
					operationId: processRow?.process_ref,
					flowRunId: started.flowRunId,
					status: "lost",
				},
			],
			skipped: [
				{
					processRef: "process_missing",
					operationId: "",
					reason: "not_found",
				},
			],
			latestEventSeq: expect.any(Number),
		});
		expect(
			await listShellProcessesSync(db, { flowRunId: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				operation: expect.objectContaining({
					operation_status: "crashed",
					outcome: "unknown",
				}),
				terminal: { kind: "unknown" },
				diagnostics_json: expect.objectContaining({
					observation_kind: "lost",
					error: expect.objectContaining({ code: "shell_process_lost" }),
				}),
			}),
		]);
		expect(
			shellTerminalEvents(db, processRow?.process_ref ?? "").at(0),
		).toMatchObject({
			payload: { operation_status: "crashed", outcome: "unknown" },
		});
		await cancelWaitingFlow(
			services,
			started.flowRunId,
			drain,
			"lost_reconciliation",
		);
	});
});

type ManagedShellTestServices = ReturnType<
	typeof createCurrentTestFlowServices
>;

async function runUntilWaitingInput(
	services: ManagedShellTestServices,
	db: SessionDbHandle,
	flowRunId: string,
): Promise<{
	drain: ReturnType<ManagedShellTestServices["drainSchedulerUntilIdle"]>;
}> {
	const drain = services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
	await waitForCondition(() => {
		const row = db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { status: string } | undefined;
		return row?.status === "waiting_input";
	}, 2_000);
	return { drain };
}

async function cancelWaitingFlow(
	services: ManagedShellTestServices,
	flowRunId: string,
	drain: ReturnType<ManagedShellTestServices["drainSchedulerUntilIdle"]>,
	commandSuffix: string,
): Promise<void> {
	await expect(drain).resolves.toMatchObject({
		steps: [{ kind: "blocked", reason: "waiting_input" }],
	});
	await expect(
		services.executionControlService.cancelFlowRun({
			flowRunId: flowRunId,
			clientCommandId: `client_command_managed_shell_cleanup_${commandSuffix}`,
			requestedBy: { actorId: "actor_captain" },
		}),
	).resolves.toMatchObject({
		status: "completed",
		targetStatus: "cancelled",
	});
	await expect(
		services.drainSchedulerUntilIdle({ flowRunId: flowRunId }),
	).resolves.toMatchObject({ terminalStatus: "cancelled" });
}

function returnedKillFailedResult(
	processRef: string,
	signal: string | undefined,
	sentinels: {
		preview: string;
		full: string;
		controllerError: string;
		privatePath: string;
	},
): ShellSupervisorStopResult & {
	controller_error: string;
	private_path: string;
} {
	return {
		process_ref: processRef,
		found: true,
		status: "kill_failed",
		stop_signal: signal ?? "SIGTERM",
		escalated: true,
		exit_code: null,
		signal: null,
		stdout: {
			text: sentinels.preview,
			bytes: Buffer.byteLength(sentinels.full),
			truncated: true,
		},
		stderr: {
			text: sentinels.controllerError,
			bytes: Buffer.byteLength(sentinels.controllerError),
			truncated: false,
		},
		duration_ms: 11,
		controller_error: sentinels.controllerError,
		private_path: sentinels.privatePath,
	};
}

function managedReadySnapshot(
	processRef: string,
	stdoutText = "",
): ManagedShellProcessSnapshot {
	return {
		process_ref: processRef,
		command: "java SimpleHttpServer",
		status: "ready",
		exit_code: null,
		signal: null,
		stdout: {
			text: stdoutText,
			bytes: Buffer.byteLength(stdoutText),
			truncated: false,
		},
		stderr: { text: "", bytes: 0, truncated: false },
		duration_ms: 1,
	};
}

function shellTerminalEvents(db: SessionDbHandle, processRef: string) {
	return readStoredEventsSync(db).filter(
		(event) =>
			event.event_type === "operation.terminal" &&
			event.operation_id === processRef,
	);
}

function storedArtifactCount(db: SessionDbHandle): number {
	const row = db.sqlite
		.prepare("SELECT COUNT(*) AS count FROM artifacts")
		.get() as { count: number };
	return row.count;
}

async function storedArtifactTexts(
	db: SessionDbHandle,
): Promise<Array<string | null>> {
	const rows = db.sqlite
		.prepare("SELECT artifact_id FROM artifacts ORDER BY artifact_id")
		.all() as Array<{ artifact_id: string }>;
	return rows.map((row) => getArtifactTextSync(db, row.artifact_id));
}

function readNormalizedFlowRunStatus(
	db: SessionDbHandle,
	flowRunId: string,
): string | undefined {
	return (
		db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { status: string } | undefined
	)?.status;
}
