import { describe, expect, it, vi } from "vitest";
import type {
	FlowRunMcpRuntimeCleanupService,
	FlowRunShellProcessController,
} from "../../../../../execution";
import {
	createAINodeExecutionServices,
	createInMemoryFlowRunModelCancellationRegistry,
	createRuntimeToolInvocationService,
} from "../../../../../execution";
import type {
	AdapterStreamInput,
	ModelCancellationToken,
	ModelCapabilities,
	ModelErrorCode,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelStreamEvent,
} from "../../../../../model";
import {
	applyQueuedCommand,
	ensureCaptainActorConversation,
	listShellProcessesSync,
	readCommandByClientIdSync,
	readShellProcess,
	type SessionDbHandle,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import {
	type ToolCancellationToken,
	type ToolHandler,
} from "../../../../../tools";
import type { TypeScriptExecutionService } from "../../../../../typescriptExecution";
import {
	buildLinearDraftGraph,
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	persistCompiledGraph,
	testGraphIdForVersion,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil as waitForCondition } from "../../../../support/common/wait";

describe("flow: model hard cancellation dispatch", () => {
	it.each(["Stop Run", "abortCancelledFlowRun"] as const)(
		"%s notifies its Flow exactly once when post-commit cleanup rejects",
		async (entry) => {
			const fixture = await startAbortableAINodeFlow(`cleanup_rejection_${entry}`);
			const control = {
				flowRunId: fixture.flowRunId,
				clientCommandId: "stop_before_cleanup_rejects",
				requestedBy: { actorId: "actor_captain" },
			};
			if (entry === "abortCancelledFlowRun") {
				await fixture.services.executionControlService.cancelFlowRun(control);
				await fixture.aiNodeKick;
			}
			const cleanupError = new Error("test-owned post-commit Flow cleanup rejected");
			const cleanup = vi.spyOn(fixture.services.toolInvocationService, "retryPendingTerminalPersistenceCleanups")
				.mockImplementationOnce(async () => {
					expect(await readFlowRun(fixture.db, fixture.flowRunId)).toMatchObject({ status: "cancelled", active: false });
					throw cleanupError;
				});
			const notify = vi.spyOn(fixture.services.graphFlowRuntime, "notifyControl");
			try {
				const stopping = entry === "Stop Run"
					? fixture.services.executionControlService.cancelFlowRun(control)
					: fixture.services.executionControlService.abortCancelledFlowRun!({ flowRunId: fixture.flowRunId });
				await expect(stopping).rejects.toBe(cleanupError);
				expect(cleanup).toHaveBeenCalledTimes(1);
				expect(await readFlowRun(fixture.db, fixture.flowRunId)).toMatchObject({ status: "cancelled", active: false });
				expect(await readConversationTurn(fixture.db, fixture.nodeRun.turn_id!)).toMatchObject({ status: "cancelled" });
				expect((await listNodeRuns(fixture.db, fixture.flowRunId)).find((node) => node.node_run_id === fixture.nodeRun.node_run_id))
					.toMatchObject({ status: "cancelled" });
				const terminal = fixture.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='flow_run.terminal' AND subject_id=?")
					.all(fixture.flowRunId) as Array<{ payload_json: string }>;
				expect(terminal).toHaveLength(1);
				expect(JSON.parse(terminal[0]!.payload_json)).toMatchObject({ status: "cancelled" });
				expect(notify, "committed cancellation must notify its Flow exactly once even if cleanup rejects").toHaveBeenCalledTimes(1);
				expect(notify).toHaveBeenCalledWith(fixture.flowRunId);
			} finally {
				cleanup.mockRestore();
				notify.mockRestore();
				// Test-finally only: a red assertion must not leave this test's kick parked.
				fixture.services.graphFlowRuntime.notifyControl(fixture.flowRunId);
				await fixture.aiNodeKick;
			}
		},
	);

	it("Stop Run wakes its paused kick even when post-commit cleanup rejects", async () => {
		const adapter = new LateCompletingProviderAdapter();
		const fixture = await startAbortableAINodeFlow("paused_cleanup_rejection", { adapter });
		let kickResult: Awaited<typeof fixture.aiNodeKick> | undefined;
		let kickError: unknown;
		const completion = fixture.aiNodeKick.then((result) => { kickResult = result; }, (error) => { kickError = error; });
		const cleanupError = new Error("test-owned paused Flow cleanup rejected");
		const control = { flowRunId: fixture.flowRunId, requestedBy: { actorId: "actor_captain" } };
		let cleanup: ReturnType<typeof vi.spyOn> | undefined;
		try {
			expect(await fixture.services.executionControlService.pauseFlowRun({ ...control, clientCommandId: "pause_before_failed_stop" }))
				.toMatchObject({ status: "completed" });
			adapter.releaseFirst.resolve();
			await waitForCondition(async () => (await readFlowRun(fixture.db, fixture.flowRunId))?.status === "paused", "the Flow to settle to paused");
			expect(kickError).toBeUndefined();
			expect(kickResult).toBeUndefined();
			cleanup = vi.spyOn(fixture.services.toolInvocationService, "retryPendingTerminalPersistenceCleanups")
				.mockRejectedValueOnce(cleanupError);
			await expect(fixture.services.executionControlService.cancelFlowRun({ ...control, clientCommandId: "stop_paused_with_cleanup_error" }))
				.rejects.toBe(cleanupError);
			expect(await readFlowRun(fixture.db, fixture.flowRunId)).toMatchObject({ status: "cancelled", active: false });
			// No extra kick, resume, notify or provider release before this assertion.
			await expect.poll(() => kickResult, { timeout: testTime(1_000), message: "Stop Run must wake its paused kick after cleanup rejects" })
				.toMatchObject({ result: { kind: "terminal", status: "cancelled" } });
			expect(kickError).toBeUndefined();
		} finally {
			adapter.releaseFirst.resolve();
			cleanup?.mockRestore();
			if ((await readFlowRun(fixture.db, fixture.flowRunId))?.status !== "cancelled") {
				await fixture.services.executionControlService.cancelFlowRun({ ...control, clientCommandId: "cleanup_paused_test" });
			}
			fixture.services.graphFlowRuntime.notifyControl(fixture.flowRunId);
			await completion;
		}
	});

	it("aborts an in-flight AINode provider call when the FlowRun is cancelled", async () => {
		const mcpCleanup = createObservedMcpCleanupService();
		const fixture = await startAbortableAINodeFlow("cancel", {
			mcpRuntimeCleanupService: mcpCleanup.service,
		});

		const cancelled = await fixture.services.executionControlService.cancelFlowRun({
			flowRunId: fixture.flowRunId,
			clientCommandId: "client_command_cancel_model",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_cancel",
				turnId: "turn_cancel",
			},
		});
		const reason = await fixture.adapter.aborted.promise;
		await fixture.aiNodeKick;

		expect(cancelled).toMatchObject({
			status: "completed",
		});
		expect(reason).toBe("cancelled");
		expect(mcpCleanup.calls).toEqual([
			{
				flowRunId: fixture.flowRunId,
				reason: "flow_terminal",
			},
		]);
		expect(await readFlowRun(fixture.db, fixture.flowRunId)).toMatchObject({
			status: "cancelled",
			active: false,
		});
		expect(fixture.registry.activeCount()).toBe(0);
		expect(
			(await listNodeRuns(fixture.db, fixture.flowRunId)).find(
				(row) => row.graph_node_id === "ai_complete",
			),
		).toMatchObject({ status: "cancelled" });
		expect(
			await listModelCalls(fixture.db, { flow_run_id: fixture.flowRunId }),
		).toEqual([
			expect.objectContaining({
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
	});

	it("durable guidance does not interrupt the active provider call", async () => {
		const mcpCleanup = createObservedMcpCleanupService();
		const fixture = await startAbortableAINodeFlow("interrupt", {
			mcpRuntimeCleanupService: mcpCleanup.service,
		});
		const activeTurnId = fixture.nodeRun.turn_id;
		expect(activeTurnId).toBeTruthy();
		const activeCancellationScopes = fixture.registry.activeCount();

		const guided =
			await fixture.services.executionControlService.submitAINodeUserMessage?.({
				nodeRunId: fixture.nodeRun.node_run_id,
				messageText: "Queue this guidance for the next turn.",
				clientCommandId: "client_command_interrupt_model",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_interrupt",
					turnId: "turn_interrupt",
				},
			});
		expect(guided).toMatchObject({
			status: "retry_same",
			flowRunId: "",
		});
		expect(
			readCommandByClientIdSync(fixture.db, "client_command_interrupt_model"),
		).toMatchObject({ status: "queued" });
		expect(fixture.registry.activeCount()).toBe(activeCancellationScopes);
		expect(
			await readConversationTurn(fixture.db, activeTurnId ?? ""),
		).toMatchObject({ status: "running" });
		await fixture.services.executionControlService.cancelFlowRun({
			flowRunId: fixture.flowRunId,
			clientCommandId: "client_command_cancel_guided_model",
			requestedBy: { actorId: "actor_captain" },
		});
		const reason = await fixture.adapter.aborted.promise;
		await fixture.aiNodeKick;

		expect(reason).toBe("cancelled");
		expect(mcpCleanup.calls).toEqual([
			{
				flowRunId: fixture.flowRunId,
				reason: "flow_terminal",
			},
		]);
		expect(fixture.registry.activeCount()).toBe(0);
		expect(
			await readConversationTurn(fixture.db, activeTurnId ?? ""),
		).toMatchObject({ status: "cancelled" });
		expect(
			(await listNodeRuns(fixture.db, fixture.flowRunId)).find(
				(row) => row.graph_node_id === "ai_complete",
			),
		).toMatchObject({ status: "cancelled" });
		expect(
			await listModelCalls(fixture.db, { flow_run_id: fixture.flowRunId }),
		).toEqual([
			expect.objectContaining({
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
	});

	it("durable guidance leaves an in-flight tool running until explicit Flow cancel", async () => {
		const tool = createAbortableToolHandler();
		const fixture = await startAbortableAINodeFlow("tool_interrupt", {
			adapter: new ToolThenAbortAwareProviderAdapter(),
			extraHandlers: [tool.handler],
		});
		const toolToken = await tool.started.promise;
		expect(toolToken).toBeDefined();

		const guided =
			await fixture.services.executionControlService.submitAINodeUserMessage?.({
				nodeRunId: fixture.nodeRun.node_run_id,
				messageText: "Queue guidance while the tool runs.",
				clientCommandId: "client_command_interrupt_tool",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_tool_interrupt",
					turnId: "turn_tool_interrupt",
				},
			});
		expect(guided).toMatchObject({ status: "retry_same", flowRunId: "" });
		expect(
			readCommandByClientIdSync(fixture.db, "client_command_interrupt_tool"),
		).toMatchObject({ status: "queued" });
		expect(fixture.registry.activeCount()).toBeGreaterThan(0);
		await fixture.services.executionControlService.cancelFlowRun({
			flowRunId: fixture.flowRunId,
			clientCommandId: "client_command_cancel_guided_tool",
			requestedBy: { actorId: "actor_captain" },
		});
		const toolReason = await tool.aborted.promise;
		await fixture.aiNodeKick;

		expect(toolReason).toBe("cancelled");
		expect(fixture.registry.activeCount()).toBe(0);
		expect(
			await listToolInvocations(fixture.db, {
				flow_run_id: fixture.flowRunId,
			}),
		).toEqual([
			expect.objectContaining({
				tool_id: ABORTABLE_TOOL_ID,
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
	});

	it("durably stops an uncooperative model after preserving an already-completed independent branch", async () => {
		const adapter = new LateCompletingProviderAdapter();
		const fixture = await startAbortableAINodeFlow("stop_late_model", {
			adapter,
			graph: parallelStopGraph(),
			typescript: createImmediateTypeScriptService(),
		});
		const oldTurnId = fixture.nodeRun.turn_id;
		if (!oldTurnId) throw new Error("Expected the active AINode Turn.");

		const stopped = await fixture.services.executionControlService.cancelFlowRun({
			flowRunId: fixture.flowRunId,
			clientCommandId: "client_command_stop_late_model",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(await adapter.aborted.promise).toBe("cancelled");
		expect(stopped).toMatchObject({
			status: "completed",
		});
		expect(await readConversationTurn(fixture.db, oldTurnId)).toMatchObject({
			status: "cancelled",
		});
		expect(
			(await listNodeRuns(fixture.db, fixture.flowRunId)).find(
				(row) => row.node_run_id === fixture.nodeRun.node_run_id,
			),
		).toMatchObject({ status: "cancelled", turn_id: oldTurnId });
		const stoppedKick = await settleWithin(
			fixture.aiNodeKick,
			"stopped parallel AINode kick",
		);
		expect(stoppedKick).toMatchObject({
			result: { kind: "terminal", status: "cancelled" },
		});
		expect(await readFlowRun(fixture.db, fixture.flowRunId)).toMatchObject({
			status: "cancelled",
			active: false,
		});
		expect(
			(await listNodeRuns(fixture.db, fixture.flowRunId)).find(
				(row) => row.graph_node_id === "independent",
			),
		).toMatchObject({ status: "succeeded" });
		expect(await listNodeResults(fixture.db, fixture.flowRunId)).toEqual([
			expect.objectContaining({ graph_node_id: "fork" }),
			expect.objectContaining({ graph_node_id: "independent" }),
		]);
		expect(adapter.firstCallSettled).toBe(false);

		adapter.releaseFirst.resolve(undefined);
		await waitUntil(() => adapter.firstCallSettled);
		expect(adapter.firstCallSettled).toBe(true);
		expect(
			(await listNodeResults(fixture.db, fixture.flowRunId)).filter(
				(result) => result.node_run_id === fixture.nodeRun.node_run_id,
			),
		).toEqual([]);
		expect(
			await listMessages(fixture.db, {
				flow_run_id: fixture.flowRunId,
				node_run_id: fixture.nodeRun.node_run_id,
				kinds: ["assistant_output"],
			}),
		).toEqual([]);
		expect(
			(
				await listModelCalls(fixture.db, { flow_run_id: fixture.flowRunId })
			).filter((call) => call.node_run_id === fixture.nodeRun.node_run_id),
		).toEqual([
			expect.objectContaining({
				turn_id: oldTurnId,
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
	});

	it("cancels an uncooperative model without awaiting it and admits a later Flow", async () => {
		const adapter = new LateCompletingProviderAdapter();
		const fixture = await startAbortableAINodeFlow("cancel_late_model", {
			adapter,
		});
		const oldTurnId = fixture.nodeRun.turn_id;
		if (!oldTurnId) throw new Error("Expected the active AINode Turn.");

		const cancelled = await fixture.services.executionControlService.cancelFlowRun({
			flowRunId: fixture.flowRunId,
			clientCommandId: "client_command_cancel_late_model",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(await adapter.aborted.promise).toBe("cancelled");
		await settleWithin(fixture.aiNodeKick, "cancelled AINode kick");

		expect(cancelled).toMatchObject({
			status: "completed",
		});
		expect(adapter.firstCallSettled).toBe(false);
		expect(fixture.registry.activeCount({ flowRunId: fixture.flowRunId })).toBe(
			0,
		);
		expect(activeNormalizedOperations(fixture.db, fixture.flowRunId)).toEqual(
			[],
		);
		expect(activeNormalizedTurns(fixture.db, fixture.flowRunId)).toEqual([]);
		expect(
			await listModelCalls(fixture.db, { flow_run_id: fixture.flowRunId }),
		).toEqual([
			expect.objectContaining({
				turn_id: oldTurnId,
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);

		const next = await fixture.services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_model_cancellation_cancel_late_model",
			clientCommandId: "client_command_start_after_cancel_late_model",
			requestedBy: { actorId: "actor_captain" },
		});
		await expect(
			fixture.services.drainSchedulerUntilIdle({ flowRunId: next.flowRunId }),
		).resolves.toMatchObject({ terminalStatus: "succeeded" });
		expect(adapter.callCount).toBe(2);

		adapter.releaseFirst.resolve(undefined);
		await waitUntil(() => adapter.firstCallSettled);
		expect(
			(await listNodeResults(fixture.db, fixture.flowRunId)).filter(
				(result) => result.node_run_id === fixture.nodeRun.node_run_id,
			),
		).toEqual([]);
		expect(
			await listMessages(fixture.db, {
				flow_run_id: fixture.flowRunId,
				node_run_id: fixture.nodeRun.node_run_id,
				kinds: ["assistant_output"],
			}),
		).toEqual([]);
		expect(
			await listModelCalls(fixture.db, { flow_run_id: fixture.flowRunId }),
		).toEqual([
			expect.objectContaining({
				turn_id: oldTurnId,
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
	});

	it("fences a late successful tool result after terminal Flow Stop", async () => {
		const tool = createUncooperativeToolHandler();
		const fixture = await startAbortableAINodeFlow("stop_late_tool", {
			adapter: new ToolThenAbortAwareProviderAdapter(),
			extraHandlers: [tool.handler],
		});
		const token = await tool.started.promise;
		expect(token).toBeDefined();

		const stopped = await fixture.services.executionControlService.cancelFlowRun({
			flowRunId: fixture.flowRunId,
			clientCommandId: "client_command_stop_late_tool",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(stopped).toMatchObject({ status: "completed" });
		expect(await tool.aborted.promise).toBe("cancelled");
		await settleWithin(fixture.aiNodeKick, "stopped AINode Tool kick");
		tool.release.resolve(undefined);
		await tool.settled.promise;

		expect(
			await listToolInvocations(fixture.db, {
				flow_run_id: fixture.flowRunId,
			}),
		).toEqual([
			expect.objectContaining({
				tool_id: ABORTABLE_TOOL_ID,
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
		expect(await listNodeResults(fixture.db, fixture.flowRunId)).toEqual([]);
		expect(
			(await listNodeRuns(fixture.db, fixture.flowRunId)).find(
				(row) => row.node_run_id === fixture.nodeRun.node_run_id,
			),
		).toMatchObject({ status: "cancelled" });
	});

	it("cleans only the stopped Flow's managed shell and MCP scope", async () => {
		const mcpCleanup = createObservedMcpCleanupService();
		const stopCalls: string[] = [];
		const stoppedProcessRefs = new Set<string>();
		const shellProcessController: FlowRunShellProcessController = {
			snapshot(processRef) {
				if (stoppedProcessRefs.has(processRef)) return undefined;
				return {
					process_ref: processRef,
					command: "managed fixture",
					status: "ready",
					exit_code: null,
					signal: null,
					stdout: { text: "", bytes: 0, truncated: false },
					stderr: { text: "", bytes: 0, truncated: false },
					duration_ms: 1,
				};
			},
			async stop({ processRef, reason }) {
				stopCalls.push(`${processRef}:${reason}`);
				stoppedProcessRefs.add(processRef);
				return {
					process_ref: processRef,
					found: true,
					status: "stopped",
					stop_signal: "SIGTERM",
					escalated: false,
					exit_code: null,
					signal: "SIGTERM",
					stdout: { text: "", bytes: 0, truncated: false },
					stderr: { text: "", bytes: 0, truncated: false },
					duration_ms: 1,
				};
			},
		};
		const fixture = await startAbortableAINodeFlow("stop_shell_scope", {
			mcpRuntimeCleanupService: mcpCleanup.service,
			shellProcessController,
		});
		const targetTurnId = fixture.nodeRun.turn_id;
		if (!targetTurnId) throw new Error("Expected target Turn provenance.");
		const shellClock = createDeterministicClock({
			now: "2026-05-19T00:00:00.004Z",
			step_ms: 1,
		});
		const shellService = createRuntimeToolInvocationService({
			db: fixture.db,
			now: () => shellClock.tick(),
			extraHandlers: createFakeShellToolHandlers(),
			toolInvocationIds: createDeterministicIdSource("stop-shell-scope-tools"),
		});
		const targetShell = await shellService.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: "target server",
				mode: "background",
			},
			surface: "ai_node_tool_call",
			provenance: {
				flow_run_id: fixture.flowRunId,
				node_run_id: fixture.nodeRun.node_run_id,
				turn_id: targetTurnId,
			},
		});
		ensureCaptainActorConversation(fixture.db, {
			actor_id: "actor_other_shell_scope",
			conversation_id: "conversation_other_shell_scope",
			created_at: "2026-05-19T00:00:00.001Z",
		});
		const otherCaptain = submitCommand(fixture.db, {
			client_command_id: "client_other_shell_scope",
			command_type: "captain.send_message",
			conversation_id: "conversation_other_shell_scope",
			input: { text: "Own a shell outside the stopped Flow." },
			server_ids: {
				command_id: "command_other_shell_scope",
				input_item_id: "item_other_shell_scope",
			},
			now: "2026-05-19T00:00:00.002Z",
		});
		expect(otherCaptain.kind).toBe("accepted");
		applyQueuedCommand(
			fixture.db,
			"command_other_shell_scope",
			{ turn_id: "turn_other_shell_scope" },
			"2026-05-19T00:00:00.003Z",
		);
		startTurn(fixture.db, "turn_other_shell_scope", "2026-05-19T00:00:00.004Z");
		const otherShell = await shellService.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: "outside flow server",
				mode: "background",
			},
			surface: "captain_agent_tool_call",
			provenance: {
				actor_id: "actor_other_shell_scope",
				conversation_id: "conversation_other_shell_scope",
				turn_id: "turn_other_shell_scope",
			},
		});
		const targetProcessRef = `process_${targetShell.tool_invocation_id}`;
		const otherProcessRef = `process_${otherShell.tool_invocation_id}`;
		expect(
			await readShellProcess(fixture.db, targetProcessRef),
		).toMatchObject({
			operation: { operation_status: "running" },
		});
		expect(
			await readShellProcess(fixture.db, otherProcessRef),
		).toMatchObject({
			operation: { operation_status: "running" },
		});
		expect(
			await listShellProcessesSync(fixture.db, {
				flowRunId: fixture.flowRunId,
			}),
		).toEqual([
			expect.objectContaining({
				process_ref: targetProcessRef,
				operation: expect.objectContaining({ operation_status: "running" }),
			}),
		]);

		await fixture.services.executionControlService.cancelFlowRun({
			flowRunId: fixture.flowRunId,
			clientCommandId: "client_command_stop_shell_scope",
			requestedBy: { actorId: "actor_captain" },
		});
		await fixture.adapter.aborted.promise;
		await fixture.aiNodeKick;
		const processes = await listShellProcessesSync(fixture.db, {
			flowRunId: fixture.flowRunId,
		});
		expect(stopCalls).toEqual([`${targetProcessRef}:flow_terminal`]);
		expect(processes).toEqual([
			expect.objectContaining({
				process_ref: targetProcessRef,
				operation: expect.objectContaining({
					operation_status: "finished",
					outcome: "cancelled",
				}),
				terminal: { kind: "cancelled" },
			}),
		]);
		expect(
			await readShellProcess(fixture.db, otherProcessRef),
		).toMatchObject({
			process_ref: otherProcessRef,
			operation: { operation_status: "running" },
		});
		expect(mcpCleanup.calls).toEqual([
			{
				flowRunId: fixture.flowRunId,
				reason: "flow_terminal",
			},
		]);
	});
});

async function startAbortableAINodeFlow(
	label: string,
	options: {
		adapter?: ObservedProviderAdapter;
		extraHandlers?: readonly ToolHandler[];
		mcpRuntimeCleanupService?: FlowRunMcpRuntimeCleanupService;
		shellProcessController?: FlowRunShellProcessController;
		graph?: ReturnType<typeof buildLinearDraftGraph>;
		typescript?: TypeScriptExecutionService;
	} = {},
) {
	const db = await openTempSessionDb();
	const graphVersionId = `graph_version_model_cancellation_${label}`;
	await persistCompiledGraph(
		db,
		graphVersionId,
		options.graph ?? buildLinearDraftGraph(),
		{},
	);
	const clock = createDeterministicClock({
		now: "2026-05-19T00:00:00.000Z",
		step_ms: 1,
	});
	const ids = createDeterministicIdSource(`model-cancel-${label}`);
	const adapter = options.adapter ?? new AbortAwareProviderAdapter();
	const registry = createInMemoryFlowRunModelCancellationRegistry();
	const services = createAINodeExecutionServices({
		db,
		ids,
		now: () => clock.tick(),
		modelCancellationRegistry: registry,
		model: { provider_id: adapter.id, model_id: "abortable" },
		adapter,
		typescript: options.typescript,
		extraHandlers: options.extraHandlers,
		mcpRuntimeCleanupService: options.mcpRuntimeCleanupService,
		shellProcessController: options.shellProcessController,
	});

	const started = await services.flowRunService.startGraphVersionRun({
		graphId: testGraphIdForVersion(graphVersionId),
		graphVersionId,
		clientCommandId: `client_command_start_model_cancel_${label}`,
		requestedBy: {
			actorId: "actor_captain",
			conversationId: `conversation_${label}`,
			turnId: `turn_captain_${label}`,
		},
	});
	const aiNodeKick = services.flowRuntimeService.kick({
		flowRunId: started.flowRunId,
	});
	const token = await adapter.started.promise;
	const nodeRun = (await listNodeRuns(db, started.flowRunId)).find(
		(row) => row.graph_node_id === "ai_complete",
	);

	expect(token).toBeDefined();
	expect(nodeRun).toMatchObject({ status: "running" });
	if (!nodeRun) throw new Error("AINode NodeRun was not started.");
	return {
		db,
		services,
		adapter,
		registry,
		flowRunId: started.flowRunId,
		nodeRun,
		aiNodeKick,
	};
}

function createObservedMcpCleanupService() {
	const calls: Array<
		Parameters<FlowRunMcpRuntimeCleanupService["cleanupMcpRuntime"]>[0]
	> = [];
	const service: FlowRunMcpRuntimeCleanupService = {
		cleanupMcpRuntime(input) {
			calls.push({ ...input });
			return {
				reason: input.reason,
				stoppedServerIds: [],
			};
		},
	};
	return { calls, service };
}

type ObservedProviderAdapter = ModelProviderAdapter & {
	readonly started: Deferred<ModelCancellationToken | undefined>;
	readonly aborted: Deferred<string>;
};

class AbortAwareProviderAdapter implements ObservedProviderAdapter {
	readonly id = "abort-aware";
	readonly started = deferred<ModelCancellationToken | undefined>();
	readonly aborted = deferred<string>();

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.started.resolve(input.cancellation);
		const reason = await waitForAbort(input.cancellation);
		this.aborted.resolve(reason);
		const code: ModelErrorCode =
			reason === "interrupted" || reason === "shutdown"
				? "interrupted"
				: "cancelled";
		yield {
			kind: "failed",
			error: {
				code,
				message: `Provider call ${code}.`,
				retryable: false,
			},
		};
	}
}

class LateCompletingProviderAdapter implements ObservedProviderAdapter {
	readonly id = "late-completing";
	readonly started = deferred<ModelCancellationToken | undefined>();
	readonly aborted = deferred<string>();
	readonly releaseFirst = deferred<void>();
	callCount = 0;
	firstCallSettled = false;

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.callCount += 1;
		this.started.resolve(input.cancellation);
		if (this.callCount === 1) {
			try {
				input.cancellation?.onAbort((reason) => this.aborted.resolve(reason));
				await this.releaseFirst.promise;
				yield { kind: "text_delta", text: "late stopped output" };
				yield {
					kind: "completed",
					response: { status: "completed", stop_reason: "stop" },
				};
			} finally {
				this.firstCallSettled = true;
			}
			return;
		}
		const toolCall = {
			tool_call_id: `call_complete_${this.callCount}`,
			tool_id: "tool:ai_node.complete",
			arguments_json: {
				text: `completed generation ${this.callCount}`,
			},
		};
		yield { kind: "tool_call_completed", tool_call: toolCall };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				tool_calls: [toolCall],
				stop_reason: "tool_calls",
			},
		};
	}
}

const ABORTABLE_TOOL_ID = "tool:test.abortable";

class ToolThenAbortAwareProviderAdapter implements ObservedProviderAdapter {
	readonly id = "abort-aware-tool";
	readonly started = deferred<ModelCancellationToken | undefined>();
	readonly aborted = deferred<string>();
	private calls = 0;

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.started.resolve(input.cancellation);
		this.calls += 1;
		if (this.calls === 1) {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: "call_abortable_tool",
					tool_id: ABORTABLE_TOOL_ID,
					arguments_json: {},
				},
			};
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "tool_calls" },
			};
			return;
		}

		const reason = await waitForAbort(input.cancellation);
		this.aborted.resolve(reason);
		yield failedCancellationEvent(reason);
	}
}

function createAbortableToolHandler(): {
	handler: ToolHandler;
	started: Deferred<ToolCancellationToken | undefined>;
	aborted: Deferred<string>;
} {
	const started = deferred<ToolCancellationToken | undefined>();
	const aborted = deferred<string>();
	return {
		started,
		aborted,
		handler: {
			spec: {
				tool_id: ABORTABLE_TOOL_ID,
				display_name: "Abortable test tool",
				description: "Waits until the Flow cancellation token aborts.",
				input_schema: { type: "object", additionalProperties: true },
				kind: "builtin",
			},
			async execute(ignoredInput, context) {
				started.resolve(context.cancellation);
				const reason = await waitForToolAbort(context.cancellation);
				aborted.resolve(reason);
				return {
					ok: false,
					summary: `Tool ${reason}.`,
					error: {
						code:
							reason === "interrupted" ? "tool_interrupted" : "tool_cancelled",
						message: `Tool invocation ${reason}.`,
						retryable: false,
					},
				};
			},
		},
	};
}

function createUncooperativeToolHandler(): {
	handler: ToolHandler;
	started: Deferred<ToolCancellationToken | undefined>;
	aborted: Deferred<string>;
	release: Deferred<void>;
	settled: Deferred<void>;
} {
	const started = deferred<ToolCancellationToken | undefined>();
	const aborted = deferred<string>();
	const release = deferred<void>();
	const settled = deferred<void>();
	return {
		started,
		aborted,
		release,
		settled,
		handler: {
			spec: {
				tool_id: ABORTABLE_TOOL_ID,
				display_name: "Uncooperative test tool",
				description: "Ignores cancellation and resolves successfully later.",
				input_schema: { type: "object", additionalProperties: true },
				kind: "builtin",
			},
			async execute(ignoredInput, context) {
				started.resolve(context.cancellation);
				context.cancellation?.onAbort?.((reason) => aborted.resolve(reason));
				await release.promise;
				settled.resolve(undefined);
				return {
					ok: true,
					summary: "Late tool side effect may have happened.",
				};
			},
		},
	};
}

function parallelStopGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("fork", { code: 'return JSON.stringify({target: "target", independent: "independent"});' })
		.typeScriptNode("independent", {
			code: 'return "independent branch completed"',
		})
		.aiNode("ai_complete", {
			context_mode: "fresh",
			initial_prompt: "Wait until explicitly released.",
		})
		.typeScriptNode("join", { code: 'return "branches joined"' })
		.end("end")
		.edge("start_fork", "start", "fork")
		.edge("e_start_target", "fork", "ai_complete")
		.edge("e_start_independent", "fork", "independent")
		.edge("d_target_join", "ai_complete", "join", { input_name: "target" })
		.edge("d_independent_join", "independent", "join", { input_name: "independent" })
		.edge("e_join_end", "join", "end")
		.build();
}

function createImmediateTypeScriptService(): TypeScriptExecutionService {
	return {
		async runTypeScriptNode(input) {
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				resultText: input.code === 'return JSON.stringify({target: "target", independent: "independent"});' ? JSON.stringify({target: "target", independent: "independent"}) : "completed",
				requestedVariableWrites: [],
				diagnostics: [],
				logs: [],
			};
		},
		async runTypeScriptDecision() {
			throw new Error("Unexpected TypeScript decision execution.");
		},
		async runTypeScriptGuard() {
			throw new Error("Unexpected TypeScript guard execution.");
		},
	};
}

function readFlowRun(db: SessionDbHandle, flowRunId: string) {
	const row = db.sqlite
		.prepare(
			`SELECT flow_run_id, graph_snapshot_id, status,
			        created_at, started_at, terminal_at
			 FROM flow_runs WHERE flow_run_id=?`,
		)
		.get(flowRunId) as
		| {
				flow_run_id: string;
				graph_snapshot_id: string;
				status: string;
				created_at: string;
				started_at: string | null;
				terminal_at: string | null;
		  }
		| undefined;
	return row
		? {
				...row,
				active: !["succeeded", "failed", "cancelled", "interrupted"].includes(
					row.status,
				),
			}
		: undefined;
}

function listNodeRuns(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(
			`SELECT node.node_run_id, node.flow_run_id, node.graph_node_id,
			        node.attempt, node.status, node.error_json, node.created_at,
			        node.started_at, node.terminal_at,
			        (SELECT turn.turn_id FROM turns turn
			         WHERE turn.node_run_id=node.node_run_id
			         ORDER BY turn.turn_ordinal DESC LIMIT 1) AS turn_id
			 FROM node_runs node WHERE node.flow_run_id=?
			 ORDER BY node.created_at, node.node_run_id`,
		)
		.all(flowRunId) as Array<{
		node_run_id: string;
		flow_run_id: string;
		graph_node_id: string;
		attempt: number;
		status: string;
		error_json: string | null;
		created_at: string;
		started_at: string | null;
		terminal_at: string | null;
		turn_id: string | null;
	}>;
}

function readConversationTurn(db: SessionDbHandle, turnId: string) {
	return db.sqlite
		.prepare(
			`SELECT turn_id, conversation_id, input_item_id, actor_id,
			        actor_discriminator, node_run_id, parent_turn_id,
			        retry_of_turn_id, execution_teammate_id, status,
			        turn_ordinal, created_at, started_at, terminal_at
			 FROM turns WHERE turn_id=?`,
		)
		.get(turnId) as
		| {
				turn_id: string;
				conversation_id: string;
				input_item_id: string;
				actor_id: string | null;
				actor_discriminator: string | null;
				node_run_id: string | null;
				parent_turn_id: string | null;
				retry_of_turn_id: string | null;
				execution_teammate_id: string | null;
				status: string;
				turn_ordinal: number;
				created_at: string;
				started_at: string | null;
				terminal_at: string | null;
		  }
		| undefined;
}

function listModelCalls(db: SessionDbHandle, input: { flow_run_id: string }) {
	return db.sqlite
		.prepare(
			`SELECT call.model_call_id, call.turn_id, call.call_ordinal,
			        call.provider_id, call.model_id, call.stop_reason,
			        call.error_json, operation.operation_status,
			        operation.outcome, turn.node_run_id
			 FROM model_calls call
			 JOIN operations operation ON operation.operation_id=call.model_call_id
			 JOIN turns turn ON turn.turn_id=call.turn_id
			 JOIN node_runs node ON node.node_run_id=turn.node_run_id
			 WHERE node.flow_run_id=?
			 ORDER BY operation.created_at, call.model_call_id`,
		)
		.all(input.flow_run_id) as Array<{
		model_call_id: string;
		turn_id: string;
		call_ordinal: number;
		provider_id: string;
		model_id: string;
		stop_reason: string | null;
		error_json: string | null;
		operation_status: string;
		outcome: string;
		node_run_id: string;
	}>;
}

function listToolInvocations(
	db: SessionDbHandle,
	input: { flow_run_id: string },
) {
	return db.sqlite
		.prepare(
			`SELECT tool.tool_invocation_id, tool.tool_id,
			        tool.source_model_call_id, tool.result_item_id,
			        tool.result_json, tool.error_json,
			        operation.operation_status, operation.outcome,
			        COALESCE(source_node.node_run_id, direct_node.node_run_id,
			                 direct_turn_node.node_run_id) AS node_run_id
			 FROM tool_invocations tool
			 JOIN operations operation
			   ON operation.operation_id=tool.tool_invocation_id
			 LEFT JOIN model_calls source_call
			   ON source_call.model_call_id=tool.source_model_call_id
			 LEFT JOIN turns source_turn ON source_turn.turn_id=source_call.turn_id
			 LEFT JOIN node_runs source_node
			   ON source_node.node_run_id=source_turn.node_run_id
			 LEFT JOIN node_runs direct_node
			   ON direct_node.node_run_id=tool.direct_node_run_id
			 LEFT JOIN turns direct_turn ON direct_turn.turn_id=tool.direct_turn_id
			 LEFT JOIN node_runs direct_turn_node
			   ON direct_turn_node.node_run_id=direct_turn.node_run_id
			 WHERE COALESCE(source_node.flow_run_id, direct_node.flow_run_id,
			                direct_turn_node.flow_run_id)=?
			 ORDER BY operation.created_at, tool.tool_invocation_id`,
		)
		.all(input.flow_run_id) as Array<{
		tool_invocation_id: string;
		tool_id: string;
		source_model_call_id: string | null;
		result_item_id: string | null;
		result_json: string | null;
		error_json: string | null;
		operation_status: string;
		outcome: string;
		node_run_id: string | null;
	}>;
}

function listNodeResults(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(
			`SELECT result.node_result_id, result.node_run_id, result.value_kind,
			        result.text_body, result.json_body, result.created_at,
			        node.graph_node_id
			 FROM node_results result
			 JOIN node_runs node ON node.node_run_id=result.node_run_id
			 WHERE node.flow_run_id=?
			 ORDER BY result.created_at, result.node_result_id`,
		)
		.all(flowRunId) as Array<{
		node_result_id: string;
		node_run_id: string;
		value_kind: string;
		text_body: string | null;
		json_body: string | null;
		created_at: string;
		graph_node_id: string;
	}>;
}

function listMessages(
	db: SessionDbHandle,
	input: {
		flow_run_id: string;
		node_run_id?: string;
		kinds?: string[];
	},
) {
	const rows = db.sqlite
		.prepare(
			`SELECT item.item_id, item.item_kind, item.text_body, item.json_body,
			        item.producer_turn_id, turn.node_run_id
			 FROM conversation_items item
			 JOIN turns turn ON turn.turn_id=item.producer_turn_id
			 JOIN node_runs node ON node.node_run_id=turn.node_run_id
			 WHERE node.flow_run_id=?
			 ORDER BY item.created_at, item.item_id`,
		)
		.all(input.flow_run_id) as Array<{
		item_id: string;
		item_kind: string;
		text_body: string | null;
		json_body: string | null;
		producer_turn_id: string;
		node_run_id: string;
	}>;
	return rows.filter(
		(row) =>
			(input.node_run_id === undefined ||
				row.node_run_id === input.node_run_id) &&
			(input.kinds === undefined || input.kinds.includes(row.item_kind)),
	);
}

function activeNormalizedOperations(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(
			`WITH flow_operations(operation_id) AS (
			   SELECT call.model_call_id FROM model_calls call
			   JOIN turns turn ON turn.turn_id=call.turn_id
			   JOIN node_runs node ON node.node_run_id=turn.node_run_id
			   WHERE node.flow_run_id=?
			   UNION
			   SELECT tool.tool_invocation_id FROM tool_invocations tool
			   LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			   LEFT JOIN turns source_turn ON source_turn.turn_id=call.turn_id
			   LEFT JOIN node_runs source_node
			     ON source_node.node_run_id=source_turn.node_run_id
			   LEFT JOIN node_runs direct_node
			     ON direct_node.node_run_id=tool.direct_node_run_id
			   LEFT JOIN turns direct_turn ON direct_turn.turn_id=tool.direct_turn_id
			   LEFT JOIN node_runs direct_turn_node
			     ON direct_turn_node.node_run_id=direct_turn.node_run_id
			   WHERE COALESCE(source_node.flow_run_id, direct_node.flow_run_id,
			                  direct_turn_node.flow_run_id)=?
			   UNION
			   SELECT execution.typescript_execution_id
			   FROM typescript_executions execution
			   JOIN node_runs node ON node.node_run_id=execution.node_run_id
			   WHERE node.flow_run_id=?
			 )
			 SELECT operation.operation_id, operation.operation_status,
			        operation.outcome
			 FROM operations operation JOIN flow_operations flow_operation
			   ON flow_operation.operation_id=operation.operation_id
			 WHERE operation.operation_status NOT IN ('finished','crashed')
			    OR operation.outcome='unknown'`,
		)
		.all(flowRunId, flowRunId, flowRunId);
}

function activeNormalizedTurns(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(
			`SELECT turn.turn_id, turn.status
			 FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id
			 WHERE node.flow_run_id=?
			   AND turn.status NOT IN ('completed','failed','cancelled','interrupted')`,
		)
		.all(flowRunId);
}

async function settleWithin<T>(promise: Promise<T>, label: string): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((ignoredResolve, reject) => {
				timeout = setTimeout(
					() => reject(new Error(`${label} did not settle.`)),
					2_000,
				);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

async function waitUntil(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (predicate()) return;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	throw new Error("Detached execution did not settle.");
}

function waitForAbort(
	token: ModelCancellationToken | undefined,
): Promise<string> {
	if (!token) return Promise.resolve("missing_token");
	if (token.aborted) return Promise.resolve(token.reason ?? "cancelled");
	return new Promise((resolve) => token.onAbort(resolve));
}

function waitForToolAbort(
	token: ToolCancellationToken | undefined,
): Promise<string> {
	if (!token) return Promise.resolve("missing_token");
	if (token.aborted) return Promise.resolve(token.reason ?? "cancelled");
	if (!token.onAbort) return Promise.resolve("missing_listener");
	return new Promise((resolve) => token.onAbort?.(resolve));
}

function failedCancellationEvent(reason: string): ModelStreamEvent {
	const code: ModelErrorCode =
		reason === "interrupted" || reason === "shutdown"
			? "interrupted"
			: "cancelled";
	return {
		kind: "failed",
		error: {
			code,
			message: `Provider call ${code}.`,
			retryable: false,
		},
	};
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((next) => {
		resolve = next;
	});
	return { promise, resolve };
}
