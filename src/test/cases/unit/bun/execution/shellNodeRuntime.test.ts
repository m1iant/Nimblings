import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	createInMemoryFlowRunModelCancellationRegistry,
} from "../../../../../execution";
import type { GuardRunner } from "../../../../../guards";
import {
	completeNodeWithoutResult,
	createNodeRun,
	type SessionDbHandle,
	readOperationDetailFactsSync,
	recoverSessionStartup,
	startFlowRun,
	startNodeRun,
} from "../../../../../storage";
import {
	type ToolHandler,
	createForegroundRealShellToolHandlers,
} from "../../../../../tools";
import {
	createCurrentTestFlowServices,
	createFakeShellToolHandler,
	nodeCommand,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { waitForCondition } from "../../../../support/harnesses/toolsHarness";

describe("flow deterministic runtime slice: ShellNode runtime", () => {
	it("commits a passing ShellNode OutputGuard with its one accepted NodeResult", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_shell_node_output_guard_pass",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_echo", {
					command: "echo hello",
					cwd: "/workspace",
					timeout_ms: 1000,
					output_guard: enumOutputGuard(["hello"]),
				})
				.end("end")
				.edge("e_start_shell", "start", "shell_echo")
				.edge("e_shell_end", "shell_echo", "end")
				.build(),
		);
		let executions = 0;
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:55.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("shell-output-guard-pass"),
			now: () => clock.tick(),
			extraHandlers: [
				createFakeShellToolHandler(() => {
					executions += 1;
				}),
			],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_shell_node_output_guard_pass",
			clientCommandId: "client_shell_output_guard_pass",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(executions).toBe(1);
		expect(await listToolInvocations(db, { flow_run_id: started.flowRunId })).toHaveLength(1);
		expect(await listGuardChecks(db, started.flowRunId)).toMatchObject([
			{
				guard_kind: "output_guard",
				outcome: "success",
				result_json: { ok: true },
			},
		]);
		expect(await listNodeResults(db, started.flowRunId)).toMatchObject([
			{ graph_node_id: "shell_echo", value_kind: "json", json_body: { text: "hello" } },
		]);
	});

	it("fails a successful ShellNode when OutputGuard rejects without publishing the candidate", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_shell_node_output_guard_reject",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_echo", {
					command: "echo forbidden",
					cwd: "/workspace",
					timeout_ms: 1000,
					output_guard: enumOutputGuard(["allowed"]),
				})
				.end("end")
				.edge("e_start_shell", "start", "shell_echo")
				.edge("e_shell_end", "shell_echo", "end")
				.build(),
		);
		let executions = 0;
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:55.250Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("shell-output-guard-reject"),
			now: () => clock.tick(),
			runtimeLimits: { maxRepairAttemptsPerNode: 1 },
			extraHandlers: [
				createFakeShellToolHandler(() => {
					executions += 1;
				}),
			],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_shell_node_output_guard_reject",
			clientCommandId: "client_shell_output_guard_reject",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(executions).toBe(1);
		expect(await listToolInvocations(db, { flow_run_id: started.flowRunId })).toMatchObject([
			{ operation_status: "finished", outcome: "success" },
		]);
		const guards = await listGuardChecks(db, started.flowRunId);
		expect(guards).toHaveLength(1);
		expect(guards[0]).toMatchObject({
			guard_kind: "output_guard",
			outcome: "failure",
			result_json: {
				ok: false,
				reason: "Expected one of allowed.",
				expected: ["allowed"],
				repair: { selected: false, kind: "fail_node" },
			},
		});
		expect(guards[0]?.result_json).not.toHaveProperty("actual");
		expect(await listNodeResults(db, started.flowRunId)).toEqual([]);
		expect(
			(await listNodeRuns(db, started.flowRunId)).filter(
				(row) => row.graph_node_id === "shell_echo",
			),
		).toMatchObject([{ attempt: 1, status: "failed" }]);
	});

	it("fails closed when a malformed ShellNode OutputGuard checker throws", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_shell_node_output_guard_malformed",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_echo", {
					command: "echo candidate",
					cwd: "/workspace",
					timeout_ms: 1000,
					output_guard: enumOutputGuard(["candidate"]),
				})
				.end("end")
				.edge("e_start_shell", "start", "shell_echo")
				.edge("e_shell_end", "shell_echo", "end")
				.build(),
		);
		let executions = 0;
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:55.500Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("shell-output-guard-malformed"),
			now: () => clock.tick(),
			guard: createMalformedCheckerGuardRunner(),
			runtimeLimits: { maxRepairAttemptsPerNode: 1 },
			extraHandlers: [
				createFakeShellToolHandler(() => {
					executions += 1;
				}),
			],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_shell_node_output_guard_malformed",
			clientCommandId: "client_shell_output_guard_malformed",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(executions).toBe(1);
		expect(await listToolInvocations(db, { flow_run_id: started.flowRunId })).toHaveLength(1);
		expect(await listGuardChecks(db, started.flowRunId)).toEqual([]);
		const failedNodes = (await listNodeRuns(db, started.flowRunId)).filter(
			(row) => row.graph_node_id === "shell_echo",
		);
		expect(failedNodes).toHaveLength(1);
		expect(failedNodes[0]).toMatchObject({ attempt: 1, status: "failed" });
		expect(JSON.parse(failedNodes[0]?.error_json ?? "null")).toMatchObject({
			name: "SyntaxError",
			message: "malformed OutputGuard checker",
			guard_id: "output_guard",
			graph_node_id: "shell_echo",
			node_run_id: failedNodes[0]?.node_run_id,
		});
		expect(await listNodeResults(db, started.flowRunId)).toEqual([]);
	});

	it("reopens after one successful Shell Operation and applies OutputGuard without executing Shell again", async () => {
		let db = await openTempSessionDb();
		prepareSessionRuntimeStartup(db);
		const graphVersionId = "graph_version_shell_node_output_guard_reopen";
		await persistCompiledGraph(
			db,
			graphVersionId,
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_echo", {
					command: "echo durable",
					cwd: "/workspace",
					timeout_ms: 1000,
					output_guard: enumOutputGuard(["Durable shell summary."]),
				})
				.end("end")
				.edge("e_start_shell", "start", "shell_echo")
				.edge("e_shell_end", "shell_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:55.750Z",
			step_ms: 1,
		});
		let executions = 0;
		const initial = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("shell-output-guard-reopen-initial"),
			now: () => clock.tick(),
			extraHandlers: [
				createDurableSummaryShellHandler(() => executions += 1),
			],
		});
		const started = await initial.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "client_shell_output_guard_reopen",
			requestedBy: { actorId: "actor_captain" },
		});
		startFlowRun(db, started.flowRunId, clock.tick());
		createNodeRun(db, {
			node_run_id: "node_shell_output_guard_reopen_start",
			flow_run_id: started.flowRunId,
			graph_node_id: "start",
			status: "ready",
			created_at: clock.tick(),
		});
		startNodeRun(db, "node_shell_output_guard_reopen_start", clock.tick());
		completeNodeWithoutResult(
			db,
			"node_shell_output_guard_reopen_start",
			clock.tick(),
		);
		createNodeRun(db, {
			node_run_id: "node_shell_output_guard_reopen_shell",
			flow_run_id: started.flowRunId,
			graph_node_id: "shell_echo",
			status: "ready",
			created_at: clock.tick(),
		});
		startNodeRun(db, "node_shell_output_guard_reopen_shell", clock.tick());
		const external = await initial.toolInvocationService.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: "echo durable",
				mode: "foreground",
				cwd: "/workspace",
				timeout_ms: 1000,
			},
			surface: "shell_node",
			provenance: {
				session_id: db.session.session_id,
				actor_id: "flow_runtime",
				flow_run_id: started.flowRunId,
				node_run_id: "node_shell_output_guard_reopen_shell",
				graph_version_id: graphVersionId,
				graph_node_id: "shell_echo",
			},
			effectivePolicy: createCaptainEffectivePolicy(),
		});
		expect(external.result.ok).toBe(true);
		expect(executions).toBe(1);
		expect(await listToolInvocations(db, { flow_run_id: started.flowRunId })).toHaveLength(1);
		expect(await listGuardChecks(db, started.flowRunId)).toEqual([]);
		expect(await listNodeResults(db, started.flowRunId)).toEqual([]);

		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db, clock.tick());
		const recovery = recoverSessionStartup({ db, now: () => clock.tick() });
		expect(recovery.crashedOperationIds).toEqual([]);
		expect(recovery.interruptedNodeRunIds).toEqual([]);
		expect(recovery.flowRunIds).toEqual([]);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "paused" });
		const reopened = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("shell-output-guard-reopen-resume"),
			now: () => clock.tick(),
			extraHandlers: [
				createDurableSummaryShellHandler(() => executions += 1),
			],
		});
		expect(await reopened.executionControlService.resumeFlowRun({ flowRunId: started.flowRunId,
			clientCommandId: "continue_shell_output_guard", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
		const drained = await reopened.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(executions).toBe(1);
		expect(await listToolInvocations(db, { flow_run_id: started.flowRunId })).toHaveLength(1);
		expect(await listGuardChecks(db, started.flowRunId)).toMatchObject([
			{ guard_kind: "output_guard", outcome: "success" },
		]);
		expect(await listNodeResults(db, started.flowRunId)).toMatchObject([
			{
				graph_node_id: "shell_echo",
				value_kind: "json", json_body: { text: "Durable shell summary." },
			},
		]);
	});

	it("executes ShellNode through tool:shell.exec ToolInvocation", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_shell_node",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_echo", {
					label: "Echo Shell",
					command: "echo hello",
					cwd: "/workspace",
					timeout_ms: 1000,
				})
				.end("end")
				.edge("e_start_shell", "start", "shell_echo")
				.edge("e_shell_end", "shell_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:58.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("shell-node-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [createFakeShellToolHandler()],
			toolInvocationIds: ids,
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_shell_node",
			clientCommandId: "client_command_shell_node",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_shell_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		expect(drained.terminalStatus).toBe("succeeded");
		expect((await listNodeResults(db, started.flowRunId))[0]).toMatchObject({
			graph_node_id: "shell_echo",
			value_kind: "json", json_body: { text: "hello" },
			source_kind: "shell_summary",
			source_ref_json: {
				tool_id: "tool:shell.exec",
				tool_invocation_id: expect.any(String),
			},
		});
		expect(
			await listToolInvocations(db, { flow_run_id: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				tool_kind: "shell",
				tool_id: "tool:shell.exec",
				invocation_surface: "shell_node",
				outcome: "success",
				input_json: {
					command: "echo hello",
					mode: "foreground",
					cwd: "/workspace",
					timeout_ms: 1000,
				},
			}),
		]);
	});

	it("keeps ShellNode command static after incoming_contract typed enum validation", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_shell_node_typed_view_boundary",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", {
					context_mode: "fresh",
					label: "Produce shell hint",
					initial_prompt: "Return shell hint.",
				})
				.shellNode("shell_echo", {
					label: "Echo Shell",
					command: "echo static",
					cwd: "/workspace",
					timeout_ms: 1000,
					incoming_contract: {
						kind: "enum",
						values: ["ship"],
					},
				})
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("e_producer_shell", "producer", "shell_echo")
				.edge("e_shell_end", "shell_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:58.250Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("shell-node-typed-view-boundary");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [createFakeShellToolHandler()],
			toolInvocationIds: ids,
			modelScripts: [
				{
					script_id: "shell-node-typed-view-completion",
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_shell_node_typed_view_complete",
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: " SHIP " },
							},
						},
					],
				},
			],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_shell_node_typed_view_boundary",
			clientCommandId: "client_command_shell_node_typed_view_boundary",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_shell_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		expect(drained.terminalStatus).toBe("succeeded");
		expect(await listGuardChecks(db, started.flowRunId)).toMatchObject([
			{
				guard_kind: "incoming_contract",
				outcome: "success",
				result_json: {
					ok: true,
					typed_views: [
						{
							name: "producer",
							value_kind: "enum",
							value: "ship",
						},
					],
				},
			},
		]);
		expect(
			await listToolInvocations(db, { flow_run_id: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				tool_kind: "shell",
				tool_id: "tool:shell.exec",
				input_json: expect.objectContaining({
					command: "echo static",
				}),
				outcome: "success",
			}),
		]);
	});

	it("executes ShellNode through explicit foreground real shell runtime wiring", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_real_shell_node",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_real", {
					label: "Real Shell",
					command: nodeCommand("process.stdout.write('flow-real-shell');"),
					cwd: db.session.project_root,
					timeout_ms: 1000,
				})
				.end("end")
				.edge("e_start_shell_real", "start", "shell_real")
				.edge("e_shell_real_end", "shell_real", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:58.500Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("real-shell-node-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			toolInvocationIds: ids,
			extraHandlers: createForegroundRealShellToolHandlers(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_real_shell_node",
			clientCommandId: "client_command_real_shell_node",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_real_shell_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		const toolInvocations = await listToolInvocations(db, {
			flow_run_id: started.flowRunId,
		});
		expect(toolInvocations[0]?.artifact_ids).toBeUndefined();
		expect((await listNodeResults(db, started.flowRunId))[0]).toMatchObject({
			graph_node_id: "shell_real",
			value_kind: "json", json_body: { text: "flow-real-shell" },
			source_kind: "shell_summary",
		});
		expect(toolInvocations).toEqual([
			expect.objectContaining({
				tool_kind: "shell",
				tool_id: "tool:shell.exec",
				invocation_surface: "shell_node",
				outcome: "success",
				input_json: expect.objectContaining({
					command: nodeCommand("process.stdout.write('flow-real-shell');"),
					mode: "foreground",
				}),
				result_json: expect.objectContaining({
					structured: expect.objectContaining({
						stdout_preview: "flow-real-shell",
					}),
				}),
			}),
		]);
	});

	it("cancels active real ShellNode foreground execution on FlowRun cancel", async () => {
		const db = await openTempSessionDb();
		const markerPath = join(db.session.project_root, "shell-started.txt");
		await persistCompiledGraph(
			db,
			"graph_version_real_shell_node_cancel",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_cancel", {
					label: "Real Shell Cancel",
					command: nodeCommand(
						"const fs = require('fs'); fs.writeFileSync('shell-started.txt', 'yes'); setInterval(() => {}, 5000);",
					),
					cwd: db.session.project_root,
					timeout_ms: 10_000,
					output_guard: enumOutputGuard(["must never publish"]),
				})
				.end("end")
				.edge("e_start_shell_cancel", "start", "shell_cancel")
				.edge("e_shell_cancel_end", "shell_cancel", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:59.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("real-shell-node-cancel-flow");
		const cancellationRegistry = createInMemoryFlowRunModelCancellationRegistry();
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			modelCancellationRegistry: cancellationRegistry,
			toolInvocationIds: ids,
			extraHandlers: createForegroundRealShellToolHandlers(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_real_shell_node_cancel",
			clientCommandId: "client_command_real_shell_node_cancel_start",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_real_shell_node_cancel",
				turnId: "turn_captain",
			},
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await waitForCondition(() => existsSync(markerPath));

		const cancelled = await services.executionControlService.cancelFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_command_real_shell_node_cancel",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_real_shell_node_cancel",
				turnId: "turn_cancel",
			},
		});
		await running;

		expect(cancelled).toMatchObject({
			status: "completed",
			targetStatus: "cancelled",
		});
		expect(readNormalizedFlowStatus(db, started.flowRunId)).toBe("cancelled");
		expect(cancellationRegistry.activeCount()).toBe(0);
		expect(
			(await listNodeRuns(db, started.flowRunId)).find(
				(row) => row.graph_node_id === "shell_cancel",
			),
		).toMatchObject({ status: "cancelled" });
		expect(await listNodeResults(db, started.flowRunId)).toEqual([]);
		expect(await listGuardChecks(db, started.flowRunId)).toEqual([]);
		expect(
			await listToolInvocations(db, { flow_run_id: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				tool_kind: "shell",
				tool_id: "tool:shell.exec",
				invocation_surface: "shell_node",
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
	});

	it("suppresses late successful ShellNode results and OutputGuard facts after FlowRun cancel", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_shell_node_late_success",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_late_success", {
					command: "echo late",
					cwd: "/workspace",
					timeout_ms: 1000,
					output_guard: enumOutputGuard(["late shell success"]),
				})
				.end("end")
				.edge("e_start_shell", "start", "shell_late_success")
				.edge("e_shell_end", "shell_late_success", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:59.250Z",
			step_ms: 1,
		});
		const cancellationRegistry = createInMemoryFlowRunModelCancellationRegistry();
		const handler = createLateSuccessShellHandler();
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("shell-node-late-success"),
			now: () => clock.tick(),
			modelCancellationRegistry: cancellationRegistry,
			extraHandlers: [handler.handler],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_shell_node_late_success",
			clientCommandId: "client_shell_late_success_start",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await handler.started.promise;

		const cancelled = await services.executionControlService.cancelFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_shell_late_success_cancel",
			requestedBy: { actorId: "actor_captain" },
		});
		handler.release.resolve();
		await running;

		expect(cancelled).toMatchObject({
			status: "completed",
			targetStatus: "cancelled",
		});
		expect(cancellationRegistry.activeCount()).toBe(0);
		expect(readNormalizedFlowStatus(db, started.flowRunId)).toBe("cancelled");
		expect(
			(await listNodeRuns(db, started.flowRunId)).find(
				(row) => row.graph_node_id === "shell_late_success",
			),
		).toMatchObject({ status: "cancelled" });
		expect(await listNodeResults(db, started.flowRunId)).toEqual([]);
		expect(await listGuardChecks(db, started.flowRunId)).toEqual([]);
		expect(
			await listToolInvocations(db, { flow_run_id: started.flowRunId }),
		).toMatchObject([
			{
				tool_id: "tool:shell.exec",
				operation_status: "finished",
				outcome: "cancelled",
			},
		]);
	});

	it("denies ShellNode when shell policy is disabled", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_shell_node_denied",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_denied", {
					label: "Denied Shell",
					command: "echo blocked",
					ability_request: {
						id: "policy_disable_shellnode",
						profile: "custom",
						shell: { enabled: false },
					},
					output_guard: enumOutputGuard(["blocked"]),
				})
				.end("end")
				.edge("e_start_shell", "start", "shell_denied")
				.edge("e_shell_end", "shell_denied", "end")
				.build(),
		);
		let executed = false;
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:59.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("shell-node-denied-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [
				createFakeShellToolHandler(() => {
					executed = true;
				}),
			],
			toolInvocationIds: ids,
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_shell_node_denied",
			clientCommandId: "client_command_shell_node_denied",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_shell_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(executed).toBe(false);
		expect(
			await listToolInvocations(db, { flow_run_id: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				tool_id: "tool:shell.exec",
				invocation_surface: "shell_node",
				outcome: "denied",
			}),
		]);
		expect(
			(await listGuardPolicyDecisions(db, started.flowRunId)).map(
				(row) => row.reason_code,
			),
		).toContain("shell_disabled");
		expect(await listGuardChecks(db, started.flowRunId)).toEqual([]);
	});
});

function enumOutputGuard(values: string[]) {
	return {
		expression: {
			kind: "check" as const,
			checker: {
				kind: "enum" as const,
				input: { kind: "control_handoff" as const },
				values,
			},
		},
	};
}

function createMalformedCheckerGuardRunner(): GuardRunner {
	const fail = (): never => {
		throw new SyntaxError("malformed OutputGuard checker");
	};
	return {
		evaluateIncomingContract: fail,
		evaluateExpressionAsync: async () => fail(),
	};
}

function createDurableSummaryShellHandler(onExecute: () => void): ToolHandler {
	const base = createFakeShellToolHandler();
	return {
		...base,
		execute() {
			onExecute();
			return { ok: true, summary: "Durable shell summary." };
		},
	};
}

function createLateSuccessShellHandler(): {
	handler: ToolHandler;
	started: Deferred<void>;
	release: Deferred<void>;
} {
	const started = deferred<void>();
	const release = deferred<void>();
	const base = createFakeShellToolHandler();
	return {
		started,
		release,
		handler: {
			...base,
			async execute() {
				started.resolve();
				await release.promise;
				return {
					ok: true,
					summary: "late shell success",
					modelText: "late shell success",
				};
			},
		},
	};
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((innerResolve) => {
		resolve = innerResolve;
	});
	return { promise, resolve };
}

function readNormalizedFlowStatus(
	db: SessionDbHandle,
	flowRunId: string,
): string | undefined {
	return (
		db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { status: string } | undefined
	)?.status;
}

async function listToolInvocations(
	db: SessionDbHandle,
	input: { flow_run_id: string },
) {
	const ids = db.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id
			FROM tool_invocations tool
			JOIN operations operation
			  ON operation.operation_id=tool.tool_invocation_id
			LEFT JOIN model_calls model
			  ON model.model_call_id=tool.source_model_call_id
			LEFT JOIN turns source_turn ON source_turn.turn_id=model.turn_id
			LEFT JOIN node_runs direct_node
			  ON direct_node.node_run_id=tool.direct_node_run_id
			LEFT JOIN node_runs source_node
			  ON source_node.node_run_id=source_turn.node_run_id
			WHERE tool.tool_id='tool:shell.exec'
			  AND COALESCE(direct_node.flow_run_id, source_node.flow_run_id)=?
			ORDER BY operation.created_at, tool.tool_invocation_id
		`)
		.all(input.flow_run_id) as Array<{ tool_invocation_id: string }>;
	return ids.map(({ tool_invocation_id: toolInvocationId }) => {
		const facts = readOperationDetailFactsSync(db, toolInvocationId, {
			resolveToolKind: (toolId) =>
				toolId === "tool:shell.exec" ? "shell" : undefined,
		});
		const tool = facts?.toolInvocation;
		if (!facts || !tool) {
			throw new Error(`Fresh ToolInvocation missing: ${toolInvocationId}`);
		}
		const artifactIds = (
			db.sqlite
				.prepare(`
					SELECT artifact_id FROM artifact_links
					WHERE operation_id=? ORDER BY ordinal, artifact_id
				`)
				.all(toolInvocationId) as Array<{ artifact_id: string }>
		).map((row) => row.artifact_id);
		return {
			tool_invocation_id: toolInvocationId,
			operation_id: toolInvocationId,
			tool_kind: tool.tool_kind,
			tool_id: tool.tool_id,
			invocation_surface: tool.invocation_surface,
			operation_status: facts.operation.operation_status,
			outcome: facts.operation.outcome,
			input_json: tool.input_json,
			result_json: tool.result_json,
			...(artifactIds.length > 0 ? { artifact_ids: artifactIds } : {}),
		};
	});
}

async function listNodeResults(db: SessionDbHandle, flowRunId: string) {
	const rows = db.sqlite
		.prepare(`
			SELECT result.node_result_id, result.node_run_id, result.value_kind,
			       result.text_body, result.json_body, result.created_at,
			       node.graph_node_id, node.attempt,
			       tool.tool_invocation_id, tool.tool_id
			FROM node_results result
			JOIN node_runs node ON node.node_run_id=result.node_run_id
			LEFT JOIN tool_invocations tool
			  ON tool.direct_node_run_id=result.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY result.created_at, result.node_result_id
		`)
		.all(flowRunId) as Array<{
		node_result_id: string;
		node_run_id: string;
		value_kind: "text" | "json" | "artifact";
		text_body: string | null;
		json_body: string | null;
		created_at: string;
		graph_node_id: string;
		attempt: number;
		tool_invocation_id: string | null;
		tool_id: string | null;
	}>;
	return rows.map((row) => ({
		node_result_id: row.node_result_id,
		node_run_id: row.node_run_id,
		flow_run_id: flowRunId,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		value_kind: row.value_kind,
		json_body: row.json_body === null ? null : JSON.parse(row.json_body),
		result_text:
			row.text_body ??
			(row.json_body === null ? "" : JSON.stringify(JSON.parse(row.json_body))),
		source_kind:
			row.tool_id === "tool:shell.exec" ? "shell_summary" : "flow",
		source_ref_json: row.tool_invocation_id
			? {
					tool_id: row.tool_id,
					tool_invocation_id: row.tool_invocation_id,
				}
			: {},
		created_at: row.created_at,
	}));
}

async function listGuardChecks(db: SessionDbHandle, flowRunId: string) {
	const rows = db.sqlite
		.prepare(`
			SELECT guard.guard_check_id, guard.guard_id, guard.outcome,
			       guard.result_json
			FROM guard_checks guard
			JOIN node_runs node ON node.node_run_id=guard.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY guard.created_at, guard.guard_check_id
		`)
		.all(flowRunId) as Array<{
		guard_check_id: string;
		guard_id: string;
		outcome: "passed" | "failed";
		result_json: string | null;
	}>;
	return rows.map((row) => ({
		guard_check_id: row.guard_check_id,
		guard_kind: row.guard_id,
		outcome: row.outcome === "passed" ? "success" : "failure",
		result_json: parseJson(row.result_json),
	}));
}

async function listGuardPolicyDecisions(
	db: SessionDbHandle,
	flowRunId: string,
) {
	return db.sqlite
		.prepare(`
			SELECT decision.policy_decision_id, decision.reason_code,
			       decision.outcome, decision.detail_json
			FROM guard_policy_decisions decision
			JOIN node_runs node ON node.node_run_id=decision.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY decision.created_at, decision.policy_decision_id
		`)
		.all(flowRunId) as Array<{
		policy_decision_id: string;
		reason_code: string;
		outcome: "allowed" | "denied";
		detail_json: string | null;
	}>;
}

async function listNodeRuns(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT node_run_id, graph_node_id, attempt, status, error_json
			FROM node_runs WHERE flow_run_id=?
			ORDER BY created_at, node_run_id
		`)
		.all(flowRunId) as Array<{
		node_run_id: string;
		graph_node_id: string;
		attempt: number;
		status: string;
		error_json: string | null;
	}>;
}

function parseJson(value: string | null): unknown {
	return value === null ? undefined : JSON.parse(value);
}
