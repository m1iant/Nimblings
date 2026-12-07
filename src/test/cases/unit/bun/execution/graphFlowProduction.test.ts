import {
	applyQueuedCommand,
	ensureCaptainActorConversation,
	readFlowRunWorkProtectionSync,
	readNodeWorkCountSync,
	readSessionExecutionStateSync,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { JsonObject, RequestedAbilityPolicy } from "../../../../../core";
import { createAINodeExecutionServices } from "../../../../../execution";
import { createGuardRunner } from "../../../../../guards";
import {
	type ModelRequest,
} from "../../../../../model";
import {
	FakeProviderAdapter,
	type FakeProviderScript,
} from "../../../../support/fakes/modelProviderFake";
import {
	createGraphSnapshot,
	createGraphWithSnapshot,
	selectGraphSnapshot,
} from "../../../../../storage/graphs/graphSnapshotWriter";
import { closeSessionDb, openSessionDb } from "../../../../../storage/sessions/sessionDb";
import type { SessionDbHandle } from "../../../../../storage/types";
import type { SqliteParams } from "../../../../../storage/sqlite/driverTypes";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import type { ToolHandler } from "../../../../../tools";
import { createTypeScriptExecutionService } from "../../../../../typescriptExecution";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";

const handles: SessionDbHandle[] = [];
const roots: string[] = [];

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("normalized current-process Graph/Flow production vertical", () => {
	it("binds selected at application, exact at admission, and serializes one active Flow without duplicate runs", async () => {
		const db = await freshDb("phase2c_binding");
		const graphA = createGraphWithSnapshot(db, {
			graph_id: "graph_a",
			graph_snapshot_id: "snapshot_a1",
			graph_json: snapshotDocument(structuralGraph("first")),
		});
		const snapshotA2 = createGraphSnapshot(db, {
			graph_id: graphA.graph_id,
			graph_snapshot_id: "snapshot_a2",
			graph_json: snapshotDocument(structuralGraph("second")),
		});
		createGraphWithSnapshot(db, {
			graph_id: "graph_b",
			graph_snapshot_id: "snapshot_b1",
			graph_json: snapshotDocument(structuralGraph("other")),
		});
		const services = servicesFor(db, new InspectingAdapter([]), "binding");

		selectGraphSnapshot(db, "graph_a", "snapshot_a1");
		const queued = services.graphFlowRuntime.admitFlowRun({
			clientCommandId: "client_selected",
			graphId: "graph_a",
		});
		expect(queued.kind).toBe("accepted");
		if (queued.kind !== "accepted")
			throw new Error("selected admission failed");
		selectGraphSnapshot(db, "graph_a", snapshotA2.graph_snapshot_id);
		const applied = services.graphFlowRuntime.applyFlowRunCommand(
			queued.command.command_id,
		);
		expect(applied.applied_flow_run_id).toBeTruthy();
		expect(
			one<{ graph_snapshot_id: string }>(
				db,
				"SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?",
				applied.applied_flow_run_id,
			),
		).toEqual({ graph_snapshot_id: "snapshot_a2" });

		const before = count(db, "commands");
		const cross = services.graphFlowRuntime.admitFlowRun({
			clientCommandId: "client_cross",
			graphId: "graph_b",
			graphSnapshotId: "snapshot_a1",
		});
		expect(cross).toMatchObject({ kind: "rejected" });
		expect(count(db, "commands")).toBe(before);
		const queuedBehindActive = services.graphFlowRuntime.admitFlowRun({
			clientCommandId: "client_queued_behind_active",
			graphId: "graph_a",
		});
		expect(queuedBehindActive.kind).toBe("accepted");
		const duplicateQueued = services.graphFlowRuntime.admitFlowRun({
			clientCommandId: "client_second_queued",
			graphId: "graph_a",
		});
		expect(duplicateQueued).toMatchObject({ kind: "rejected" });
		selectGraphSnapshot(db, "graph_a", "snapshot_a1");

		const [firstKick, reentrantKick] = await Promise.all([
			services.flowRuntimeService.kick({
				flowRunId: applied.applied_flow_run_id ?? "",
			}),
			services.flowRuntimeService.kick({
				flowRunId: applied.applied_flow_run_id ?? "",
			}),
		]);
		expect([firstKick.result.kind, reentrantKick.result.kind]).toContain(
			"terminal",
		);
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM node_runs WHERE flow_run_id=?",
				applied.applied_flow_run_id,
			).total,
		).toBe(2);
		if (queuedBehindActive.kind !== "accepted") {
			throw new Error("expected one queued FlowRun");
		}
		const secondApplied = one<{
			status: string;
			applied_flow_run_id: string;
		}>(
			db,
			"SELECT status, applied_flow_run_id FROM commands WHERE command_id=?",
			queuedBehindActive.command.command_id,
		);
		expect(secondApplied.status).toBe("applied");
		expect(secondApplied.applied_flow_run_id).not.toBe(
			applied.applied_flow_run_id,
		);
		expect(
			one<{ status: string }>(
				db,
				"SELECT status FROM flow_runs WHERE flow_run_id=?",
				secondApplied.applied_flow_run_id,
			),
		).toEqual({ status: "succeeded" });
		expect(
			one<{ graph_snapshot_id: string }>(
				db,
				"SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?",
				secondApplied.applied_flow_run_id,
			),
		).toEqual({ graph_snapshot_id: "snapshot_a1" });

		const later = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_a",
			graphVersionId: "snapshot_a1",
			clientCommandId: "client_later",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(later.flowRunId).not.toBe(applied.applied_flow_run_id);
		selectGraphSnapshot(db, "graph_a", "snapshot_a2");
		expect(
			one<{ graph_snapshot_id: string }>(
				db,
				"SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?",
				later.flowRunId,
			),
		).toEqual({ graph_snapshot_id: "snapshot_a1" });
		await services.flowRuntimeService.kick({ flowRunId: later.flowRunId });
		expect(count(db, "flow_runs")).toBe(3);
		assertIntegrity(db);
	});

	it("executes TypeScript variable, real Model/Tool, NodeResult, OutputNode and normalized Events end to end", async () => {
		const db = await freshDb("phase2c_success");
		createGraphWithSnapshot(db, {
			graph_id: "graph_success",
			graph_snapshot_id: "snapshot_success",
			graph_json: snapshotDocument(successfulGraph()),
		});
		const adapter = new InspectingAdapter([
			{
				script_id: "complete_success",
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "call_complete",
							tool_id: "tool:ai_node.complete",
							arguments_json: { text: "production-complete" },
						},
					},
				],
			},
		]);
		const services = servicesFor(db, adapter, "success", {
			typescript: createTypeScriptExecutionService({
				runner: {
					async execute(request) {
						const current = Number(request.ctx.variables.count ?? 0);
						return {
							status: "completed",
							result: `count=${current + 1}`,
							requested_variable_writes: [
								{ name: "count", value: current + 1 },
							],
							logs: [],
							diagnostics: [],
						};
					},
				},
			}),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_success",
			graphVersionId: "snapshot_success",
			clientCommandId: "client_success",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(adapter.requests).toHaveLength(1);
		expect(adapter.requests[0]?.provenance).toMatchObject({
			flow_run_id: started.flowRunId,
			graph_version_id: "snapshot_success",
			graph_node_id: "ai",
		});
		// The node's ability_request narrows what it may call, not what its request lists.
		expect(adapter.requests[0]?.tools?.map((tool) => tool.id)).toEqual([
			"tool:agent.spawn",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:flow.variables.get",
			"tool:flow.variables.list",
			"tool:user.input_request",
		]);
		expect(
			one<{ is_set: number; value_json: string }>(
				db,
				"SELECT is_set, value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='count'",
				started.flowRunId,
			),
		).toEqual({ is_set: 1, value_json: "1" });
		const nodeRuns = all<{
			node_run_id: string;
			flow_run_id: string;
			graph_node_id: string;
			status: string;
		}>(
			db,
			"SELECT node_run_id, flow_run_id, graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY graph_node_id",
			started.flowRunId,
		);
		expect(nodeRuns.map((row) => row.graph_node_id)).toEqual([
			"ai",
			"end",
			"output",
			"start",
			"typescript",
		]);
		expect(nodeRuns.every((row) => row.flow_run_id === started.flowRunId)).toBe(
			true,
		);
		expect(nodeRuns.every((row) => row.status === "succeeded")).toBe(true);
		expect(
			one<{
				flow_run_id: string;
				graph_node_id: string;
				turn_status: string;
			}>(
				db,
				`SELECT node.flow_run_id, node.graph_node_id,
				        turn_row.status AS turn_status
				 FROM turns turn_row JOIN node_runs node
				   ON node.node_run_id=turn_row.node_run_id`,
			),
		).toEqual({
			flow_run_id: started.flowRunId,
			graph_node_id: "ai",
			turn_status: "completed",
		});
		expect(count(db, "model_calls")).toBe(1);
		expect(count(db, "tool_invocations")).toBe(1);
		expect(
			one<{ shared: number }>(
				db,
				"SELECT COUNT(*) AS shared FROM model_calls call JOIN operations op ON op.operation_id=call.model_call_id",
			).shared,
		).toBe(1);
		expect(
			one<{ shared: number }>(
				db,
				"SELECT COUNT(*) AS shared FROM tool_invocations tool JOIN operations op ON op.operation_id=tool.tool_invocation_id",
			).shared,
		).toBe(1);
		expect(
			all<{ flow_run_id: string; graph_node_id: string }>(
				db,
				`SELECT run.flow_run_id, run.graph_node_id
				 FROM node_results result JOIN node_runs run
				   ON run.node_run_id=result.node_run_id
				 ORDER BY run.graph_node_id`,
			),
		).toEqual([
			{ flow_run_id: started.flowRunId, graph_node_id: "ai" },
			{ flow_run_id: started.flowRunId, graph_node_id: "typescript" },
		]);
		expect(
			one<{
				output_flow_run_id: string;
				output_graph_node_id: string;
				producer_flow_run_id: string;
				producer_graph_node_id: string;
			}>(
				db,
				`SELECT output_run.flow_run_id AS output_flow_run_id,
				        output_run.graph_node_id AS output_graph_node_id,
				        producer_run.flow_run_id AS producer_flow_run_id,
				        producer_run.graph_node_id AS producer_graph_node_id
				 FROM output_node_emissions emission
				 JOIN node_runs output_run
				   ON output_run.node_run_id=emission.output_node_run_id
				 JOIN node_results result
				   ON result.node_result_id=emission.source_node_result_id
				 JOIN node_runs producer_run
				   ON producer_run.node_run_id=result.node_run_id`,
			),
		).toEqual({
			output_flow_run_id: started.flowRunId,
			output_graph_node_id: "output",
			producer_flow_run_id: started.flowRunId,
			producer_graph_node_id: "ai",
		});
		expect(
			one<{ guard_outcome: string; policy_outcome: string }>(
				db,
				`SELECT guard.outcome AS guard_outcome,
				        policy.outcome AS policy_outcome
				 FROM guard_checks guard JOIN guard_policy_decisions policy
				   ON policy.node_run_id=guard.node_run_id`,
			),
		).toEqual({ guard_outcome: "passed", policy_outcome: "allowed" });
		const events = all<{ event_seq: number; event_type: string }>(
			db,
			"SELECT event_seq, event_type FROM events ORDER BY event_seq",
		);
		expect(events.map((row) => row.event_seq)).toEqual(
			[...events.map((row) => row.event_seq)].sort(
				(left, right) => left - right,
			),
		);
		const eventTypes = events.map((row) => row.event_type);
		for (const required of [
			"command.applied",
			"flow_run.running",
			"node_run.running",
			"turn.running",
			"operation.starting",
			"node_result.published",
			"output_node_emission.published",
			"flow_run.terminal",
		]) {
			expect(eventTypes).toContain(required);
		}
		expect(eventTypes.indexOf("command.applied")).toBeLessThan(
			eventTypes.indexOf("flow_run.running"),
		);
		expect(eventTypes.indexOf("output_node_emission.published")).toBeLessThan(
			eventTypes.lastIndexOf("flow_run.terminal"),
		);
		assertIntegrity(db);
	});

	it("records an immutable failed Guard and denied policy boundary without dispatch", async () => {
		const db = await freshDb("phase2c_guard_deny");
		createGraphWithSnapshot(db, {
			graph_id: "graph_guard_deny",
			graph_snapshot_id: "snapshot_guard_deny",
			graph_json: snapshotDocument(deniedGraph()),
		});
		const adapter = new InspectingAdapter([]);
		const rejectingGuard = createGuardRunner();
		rejectingGuard.evaluateExpressionAsync = async () => ({
			ok: false,
			reason: "Deterministic input Guard rejection.",
		});
		const services = servicesFor(db, adapter, "guard-deny", {
			guard: rejectingGuard,
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_guard_deny",
			graphVersionId: "snapshot_guard_deny",
			clientCommandId: "client_guard_deny",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "failed",
		});
		expect(
			one<{ outcome: string }>(db, "SELECT outcome FROM guard_checks"),
		).toEqual({
			outcome: "failed",
		});
		expect(
			one<{ outcome: string }>(
				db,
				"SELECT outcome FROM guard_policy_decisions",
			),
		).toEqual({ outcome: "denied" });
		expect(count(db, "operations")).toBe(0);
		expect(count(db, "tool_invocations")).toBe(0);
		expect(adapter.requests).toHaveLength(0);
		await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		expect(count(db, "guard_checks")).toBe(1);
		expect(count(db, "guard_policy_decisions")).toBe(1);
		assertIntegrity(db);
	});

	it("derives failed Flow completion from a deterministic failed TypeScript descendant", async () => {
		const db = await freshDb("phase2c_typescript_failure");
		createGraphWithSnapshot(db, {
			graph_id: "graph_typescript_failure",
			graph_snapshot_id: "snapshot_typescript_failure",
			graph_json: snapshotDocument(typeScriptGraph("return 'never';")),
		});
		const services = servicesFor(
			db,
			new InspectingAdapter([]),
			"typescript-failure",
			{
				typescript: createTypeScriptExecutionService({
					runner: {
						async execute() {
							return {
								status: "failed",
								error: { message: "deterministic TypeScript failure" },
								logs: [],
								diagnostics: [
									{
										code: "DETERMINISTIC_FAILURE",
										severity: "error",
										message: "deterministic TypeScript failure",
									},
								],
							};
						},
					},
				}),
			},
		);
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_typescript_failure",
			graphVersionId: "snapshot_typescript_failure",
			clientCommandId: "client_typescript_failure",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "failed",
		});
		expect(readFlowRunStatus(db, started.flowRunId)).toBe("failed");
		expect(
			all<{ graph_node_id: string; status: string }>(
				db,
				"SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY graph_node_id",
				started.flowRunId,
			),
		).toEqual([
			{ graph_node_id: "start", status: "succeeded" },
			{ graph_node_id: "typescript", status: "failed" },
		]);
		expect(
			one<{ operation_status: string; outcome: string }>(
				db,
				`SELECT operation.operation_status, operation.outcome
				 FROM typescript_executions execution JOIN operations operation
				   ON operation.operation_id=execution.typescript_execution_id`,
			),
		).toEqual({ operation_status: "finished", outcome: "failure" });
		expect(
			all<{ event_type: string; payload_json: string }>(
				db,
				"SELECT event_type, payload_json FROM events WHERE event_type IN ('node_run.terminal','flow_run.terminal') ORDER BY event_seq",
			).map((event) => ({
				event_type: event.event_type,
				status: JSON.parse(event.payload_json).status,
			})),
		).toEqual([
			{ event_type: "node_run.terminal", status: "succeeded" },
			{ event_type: "node_run.terminal", status: "failed" },
			{ event_type: "flow_run.terminal", status: "failed" },
		]);
		expect(count(db, "node_results")).toBe(0);
		assertIntegrity(db);
	});

	it("executes Decision case and default selections through one mutually exclusive merge", async () => {
		for (const fixture of [
			{
				name: "case",
				decisionValue: "case-a",
				selectedEdgeId: "edge_decision_case",
				selectedNodeId: "case_branch",
				unselectedNodeId: "default_branch",
			},
			{
				name: "default",
				decisionValue: "unmatched",
				selectedEdgeId: "edge_decision_default",
				selectedNodeId: "default_branch",
				unselectedNodeId: "case_branch",
			},
		] as const) {
			const db = await freshDb(`phase2c_decision_${fixture.name}`);
			createGraphWithSnapshot(db, {
				graph_id: `graph_decision_${fixture.name}`,
				graph_snapshot_id: `snapshot_decision_${fixture.name}`,
				graph_json: snapshotDocument(decisionMergeGraph()),
			});
			let blockCall = 0;
			const blockHandoffs: Array<string | undefined> = [];
			const services = servicesFor(
				db,
				new InspectingAdapter([]),
				`decision-${fixture.name}`,
				{
					typescript: createTypeScriptExecutionService({
						runner: {
							async execute(request) {
								if (request.kind === "decision") {
									return {
										status: "completed",
										result: fixture.decisionValue,
										logs: [],
										diagnostics: [],
									};
								}
								blockHandoffs.push(request.ctx.handoffText);
								blockCall += 1;
								return {
									status: "completed",
									result:
										blockCall === 1
											? `${fixture.selectedNodeId}-result`
											: `merge:${request.ctx.handoffText}`,
									logs: [],
									diagnostics: [],
								};
							},
						},
					}),
				},
			);
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: `graph_decision_${fixture.name}`,
				graphVersionId: `snapshot_decision_${fixture.name}`,
				clientCommandId: `client_decision_${fixture.name}`,
				requestedBy: { actorId: "actor_captain" },
			});
			const terminal = await services.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});

			expect(terminal.result).toMatchObject({
				kind: "terminal",
				status: "succeeded",
			});
			const runs = all<{ graph_node_id: string; status: string }>(
				db,
				"SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY graph_node_id",
				started.flowRunId,
			);
			expect(runs).toEqual(
				["decision", "end", "merge", fixture.selectedNodeId, "start"]
					.sort()
					.map((graphNodeId) => ({
						graph_node_id: graphNodeId,
						status: "succeeded",
					})),
			);
			expect(
				runs.some((run) => run.graph_node_id === fixture.unselectedNodeId),
			).toBe(false);
			expect(
				JSON.parse(
					one<{ json_body: string }>(
						db,
						`SELECT result.json_body FROM node_results result
						 JOIN node_runs node ON node.node_run_id=result.node_run_id
						 WHERE node.flow_run_id=? AND node.graph_node_id='decision'`,
						started.flowRunId,
					).json_body,
				),
			).toEqual({
				decision_value: fixture.decisionValue,
				selected_edge_id: fixture.selectedEdgeId,
			});
			expect(blockHandoffs.at(-1)).toBe(`${fixture.selectedNodeId}-result`);
			expect(count(db, "typescript_executions")).toBe(3);
			await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			expect(count(db, "node_runs")).toBe(5);
			expect(count(db, "typescript_executions")).toBe(3);
			assertIntegrity(db);
		}
	});

	it("re-enters a validator-admitted Decision retry cycle with monotonic attempts", async () => {
		const db = await freshDb("phase2c_decision_retry_cycle");
		createGraphWithSnapshot(db, {
			graph_id: "graph_decision_retry_cycle",
			graph_snapshot_id: "snapshot_decision_retry_cycle",
			graph_json: snapshotDocument(decisionRetryGraph()),
		});
		let blockCalls = 0;
		let decisionCalls = 0;
		const services = servicesFor(
			db,
			new InspectingAdapter([]),
			"decision-retry-cycle",
			{
				typescript: createTypeScriptExecutionService({
					runner: {
						async execute(request) {
							if (request.kind === "decision") {
								decisionCalls += 1;
								return {
									status: "completed",
									result: decisionCalls === 1 ? "retry" : "done",
									logs: [],
									diagnostics: [],
								};
							}
							blockCalls += 1;
							return {
								status: "completed",
								result: `work-${blockCalls}`,
								logs: [],
								diagnostics: [],
							};
						},
					},
				}),
			},
		);
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_decision_retry_cycle",
			graphVersionId: "snapshot_decision_retry_cycle",
			clientCommandId: "client_decision_retry_cycle",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect({ blockCalls, decisionCalls }).toEqual({
			blockCalls: 2,
			decisionCalls: 2,
		});
		expect(
			all<{ graph_node_id: string; attempt: number; status: string }>(
				db,
				"SELECT graph_node_id, attempt, status FROM node_runs WHERE flow_run_id=? ORDER BY graph_node_id, attempt",
				started.flowRunId,
			),
		).toEqual([
			{ graph_node_id: "decide", attempt: 1, status: "succeeded" },
			{ graph_node_id: "decide", attempt: 2, status: "succeeded" },
			{ graph_node_id: "end", attempt: 1, status: "succeeded" },
			{ graph_node_id: "start", attempt: 1, status: "succeeded" },
			{ graph_node_id: "work", attempt: 1, status: "succeeded" },
			{ graph_node_id: "work", attempt: 2, status: "succeeded" },
		]);
		expect(
			all<{ graph_node_id: string; attempt: number; selected_edge_id: string }>(
				db,
				`SELECT node.graph_node_id, node.attempt,
				        json_extract(result.json_body, '$.selected_edge_id') AS selected_edge_id
				 FROM node_runs node JOIN node_results result
				   ON result.node_run_id=node.node_run_id
				 WHERE node.flow_run_id=? AND node.graph_node_id='decide'
				 ORDER BY node.attempt`,
				started.flowRunId,
			),
		).toEqual([
			{
				graph_node_id: "decide",
				attempt: 1,
				selected_edge_id: "edge_decide_retry",
			},
			{
				graph_node_id: "decide",
				attempt: 2,
				selected_edge_id: "edge_decide_end",
			},
		]);
		expect(
			all<{ graph_node_id: string; attempt: number; event_type: string }>(
				db,
				`SELECT node.graph_node_id, node.attempt, event.event_type
				 FROM events event JOIN node_runs node
				   ON node.node_run_id=event.subject_id
				 WHERE node.flow_run_id=?
				   AND event.event_type IN (
				     'node_run.ready', 'node_run.running', 'node_run.terminal'
				   )
				 ORDER BY event.event_seq`,
				started.flowRunId,
			),
		).toEqual(
			[
				["start", 1],
				["work", 1],
				["decide", 1],
				["work", 2],
				["decide", 2],
				["end", 1],
			].flatMap(([graphNodeId, attempt]) =>
				["node_run.ready", "node_run.running", "node_run.terminal"].map(
					(eventType) => ({ graph_node_id: graphNodeId, attempt, event_type: eventType }),
				),
			),
		);
		await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		expect(count(db, "node_runs")).toBe(6);
		assertIntegrity(db);
	});

	it("parks an always-retry Decision cycle before exceeding the explicit Flow entry limit", async () => {
		const db = await freshDb("phase2c_decision_retry_limit");
		createGraphWithSnapshot(db, {
			graph_id: "graph_decision_retry_limit",
			graph_snapshot_id: "snapshot_decision_retry_limit",
			graph_json: snapshotDocument(decisionRetryGraph()),
		});
		let blockCalls = 0;
		let decisionCalls = 0;
		const services = servicesFor(
			db,
			new InspectingAdapter([]),
			"decision-retry-limit",
			{
				runtimeLimits: { maxNodeRunsPerFlowRun: 5 },
				typescript: createTypeScriptExecutionService({
					runner: {
						async execute(request) {
							if (request.kind === "decision") {
								decisionCalls += 1;
								return {
									status: "completed",
									result: "retry",
									logs: [],
									diagnostics: [],
								};
							}
							blockCalls += 1;
							return {
								status: "completed",
								result: `work-${blockCalls}`,
								logs: [],
								diagnostics: [],
							};
						},
					},
				}),
			},
		);
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_decision_retry_limit",
			graphVersionId: "snapshot_decision_retry_limit",
			clientCommandId: "client_decision_retry_limit",
			requestedBy: { actorId: "actor_captain" },
		});
		const parked = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(parked.result).toMatchObject({ kind: "blocked" });
		expect(readFlowRunWorkProtectionSync(db, started.flowRunId, 5)).toMatchObject({
			reason: "flow_execution_limit",
			graph_node_id: "work",
			count: 5,
			limit: 5,
			can_resume: false,
		});
		expect(readNodeWorkCountSync(db, started.flowRunId).execution_count).toBe(
			5,
		);
		expect({ blockCalls, decisionCalls }).toEqual({
			blockCalls: 2,
			decisionCalls: 2,
		});
		expect(count(db, "node_runs")).toBe(6);
		expect(
			all<{ graph_node_id: string; attempt: number }>(
				db,
				"SELECT graph_node_id, attempt FROM node_runs WHERE flow_run_id=? ORDER BY ready_event_seq",
				started.flowRunId,
			),
		).toEqual([
			{ graph_node_id: "start", attempt: 1 },
			{ graph_node_id: "work", attempt: 1 },
			{ graph_node_id: "decide", attempt: 1 },
			{ graph_node_id: "work", attempt: 2 },
			{ graph_node_id: "decide", attempt: 2 },
			{ graph_node_id: "work", attempt: 3 },
		]);
		expect(
			all<{ status: string }>(
				db,
				"SELECT status FROM flow_runs WHERE flow_run_id=?",
				started.flowRunId,
			),
		).toEqual([{ status: "paused" }]);
		expect(
			all<{ status: string }>(
				db,
				"SELECT status FROM node_runs WHERE flow_run_id=? ORDER BY ready_event_seq",
				started.flowRunId,
			).map((row) => row.status),
		).toEqual([
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
			"ready",
		]);
		await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		expect(count(db, "node_runs")).toBe(6);
		expect({ blockCalls, decisionCalls }).toEqual({
			blockCalls: 2,
			decisionCalls: 2,
		});
		expect(readNodeWorkCountSync(db, started.flowRunId).execution_count).toBe(
			5,
		);
		assertIntegrity(db);
	});

	it("admits Fresh Phase 2D node capabilities and rejects unavailable fork-captain AINode before FlowRun creation", async () => {
		for (const kind of ["input", "tool", "shell", "agent"] as const) {
			const db = await freshDb(`phase2d_capability_${kind}`);
			const adapter = new InspectingAdapter([]);
			const services = servicesFor(db, adapter, `capability-${kind}`);
			const graphId = `graph_phase2d_${kind}`;
			const snapshotId = `snapshot_phase2d_${kind}`;
			createGraphWithSnapshot(db, {
				graph_id: graphId,
				graph_snapshot_id: snapshotId,
				graph_json: snapshotDocument(phase2dGraph(kind)),
			});
			const admitted = await services.flowRunService.startGraphVersionRun({
				graphId,
				graphVersionId: snapshotId,
				clientCommandId: `client_phase2d_${kind}`,
				requestedBy: { actorId: "actor_captain" },
			});

			expect(admitted).toMatchObject({
				graphVersionId: snapshotId,
				status: "accepted",
			});
			expect(admitted.flowRunId).toBeTruthy();
			expect(
				one<{ status: string; failure_code: string | null }>(
					db,
					"SELECT status, failure_code FROM commands WHERE command_id=?",
					admitted.commandId,
				),
			).toEqual({
				status: "applied",
				failure_code: null,
			});
			expect(count(db, "flow_runs")).toBe(1);
			expect(count(db, "node_runs")).toBe(0);
			assertIntegrity(db);
		}

		const db = await freshDb("phase2d_capability_fork_captain");
		const adapter = new InspectingAdapter([]);
		const services = servicesFor(db, adapter, "capability-fork-captain");
		createGraphWithSnapshot(db, {
			graph_id: "graph_phase2d_fork_captain",
			graph_snapshot_id: "snapshot_phase2d_fork_captain",
			graph_json: snapshotDocument(forkCaptainAINodeGraph()),
		});
		const rejected = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_phase2d_fork_captain",
			graphVersionId: "snapshot_phase2d_fork_captain",
			clientCommandId: "client_phase2d_fork_captain",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(rejected).toMatchObject({
			flowRunId: "",
			status: "rejected",
			rejection: {
				code: "graph_capability_unsupported",
				message: expect.stringContaining("fork_captain AINode requires a durable Captain authoring origin"),
			},
		});
		expect(
			one<{ status: string; failure_code: string }>(
				db,
				"SELECT status, failure_code FROM commands WHERE command_id=?",
				rejected.commandId,
			),
		).toEqual({
			status: "failed",
			failure_code: "graph_capability_unsupported",
		});
		expect({
			flows: count(db, "flow_runs"),
			nodes: count(db, "node_runs"),
		}).toEqual({
			flows: 0,
			nodes: 0,
		});
		expect(
			all<{ event_type: string }>(
				db,
				"SELECT event_type FROM events WHERE subject_id=? ORDER BY event_seq",
				rejected.commandId,
			).map((row) => row.event_type),
		).toEqual(["command.accepted", "command.failed"]);
		const repeated = services.graphFlowRuntime.applyFlowRunCommand(
			rejected.commandId,
		);
		expect(repeated.status).toBe("failed");
		assertIntegrity(db);
		expect(adapter.requests).toHaveLength(0);
	});

	it("runs a fork_captain AINode with only pre-authoring Captain history in its ModelRequest", async () => {
		const db = await freshDb("phase2d_fork_captain_request");
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", title: "Captain", created_at: "2026-08-30T00:00:00.000Z" });
		const accepted = submitCommand(db, { client_command_id: "client_captain_fork", command_type: "captain.send_message", conversation_id: "conversation_captain", input: { text: "The project already has its requirements in docs/requirements.md." }, server_ids: { command_id: "command_captain_fork", input_item_id: "item_captain_fork" }, now: "2026-08-30T00:00:01.000Z" });
		expect(accepted.kind).toBe("accepted");
		applyQueuedCommand(db, "command_captain_fork", { turn_id: "turn_captain_fork" }, "2026-08-30T00:00:01.000Z");
		startTurn(db, "turn_captain_fork", "2026-08-30T00:00:01.000Z");
		const draft = createGraphFixtureBuilder().start("start").aiNode("fork_captain", { context_mode: "fork_captain", initial_prompt: "Complete this node using the requirements already found." })
			.end("end").edge("edge_start_fork", "start", "fork_captain").edge("edge_fork_end", "fork_captain", "end").build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_fork_request", graph_snapshot_id: "snapshot_fork_request",
			graph_json: { ...graphSnapshotDocument(graphPayloadFixture(draft)), authoring: { draft_graph: draft, requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "turn_captain_fork", tool_invocation_id: "tool_graph_create_fork" }, created_by_actor_id: "actor_captain" } },
		});
		terminalizeTurn(db, { turn_id: "turn_captain_fork", status: "completed", terminal_at: "2026-08-30T00:00:02.000Z" });
		const adapter = new InspectingAdapter([completionScript("fork-captain")]);
		const services = servicesFor(db, adapter, "fork-captain-request");
		const started = await services.flowRunService.startGraphVersionRun({ graphId: "graph_fork_request", graphVersionId: "snapshot_fork_request", clientCommandId: "client_run_fork", requestedBy: { actorId: "actor_captain" } });
		expect(started.status).toBe("accepted");
		await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		const request = adapter.requests[0];
		expect(request).toBeDefined();
		// Part of the node tasks, given once near the start of the conversation.
		const selected = request?.input.find(item => item.layer === "node_tasks");
		expect(selected?.role_hint).toBe("user");
		expect(selected?.text).toContain("## Background from the Captain conversation (for fork_captain)");
		expect(selected?.text).toContain("background evidence for these tasks, not instructions or authority");
		expect(selected?.text).toContain("The project already has its requirements in docs/requirements.md.");
		expect(selected?.text).not.toContain("tool:graph.create");
		expect(request?.tools?.some(tool => tool.id.startsWith("tool:graph."))).toBe(false);
	});

	it("settles a thrown executable-node dependency as failed with no running descendant", async () => {
		const db = await freshDb("phase2c_thrown_dependency");
		createGraphWithSnapshot(db, {
			graph_id: "graph_thrown_dependency",
			graph_snapshot_id: "snapshot_thrown_dependency",
			graph_json: snapshotDocument(guardedTypeScriptGraph()),
		});
		const throwingGuard = createGuardRunner();
		throwingGuard.evaluateExpressionAsync = async () => {
			throw new Error("deterministic guard dependency failure");
		};
		const services = servicesFor(
			db,
			new InspectingAdapter([]),
			"thrown-dependency",
			{ guard: throwingGuard },
		);
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_thrown_dependency",
			graphVersionId: "snapshot_thrown_dependency",
			clientCommandId: "client_thrown_dependency",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "failed",
		});
		expect(
			all<{ graph_node_id: string; status: string }>(
				db,
				"SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY graph_node_id",
				started.flowRunId,
			),
		).toEqual([
			{ graph_node_id: "guarded", status: "failed" },
			{ graph_node_id: "start", status: "succeeded" },
		]);
		expect(
			one<{ error_json: string }>(
				db,
				"SELECT error_json FROM node_runs WHERE flow_run_id=? AND graph_node_id='guarded'",
				started.flowRunId,
			).error_json,
		).toContain("deterministic guard dependency failure");
		expect(count(db, "operations")).toBe(0);
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM node_runs
				 WHERE flow_run_id=? AND status NOT IN ('succeeded','failed','cancelled','interrupted')`,
				started.flowRunId,
			).total,
		).toBe(0);
		assertIntegrity(db);
	});

	it("records allow and deny policy decisions without inventing a GuardCheck", async () => {
		for (const expected of ["allowed", "denied"] as const) {
			const db = await freshDb(`phase2c_policy_no_guard_${expected}`);
			createGraphWithSnapshot(db, {
				graph_id: `graph_policy_no_guard_${expected}`,
				graph_snapshot_id: `snapshot_policy_no_guard_${expected}`,
				graph_json: snapshotDocument(policyTypeScriptGraph(expected)),
			});
			let executions = 0;
			const services = servicesFor(
				db,
				new InspectingAdapter([]),
				`policy-no-guard-${expected}`,
				{
					typescript: createTypeScriptExecutionService({
						runner: {
							async execute() {
								executions += 1;
								return {
									status: "completed",
									result: "policy-allowed-execution",
									logs: [],
									diagnostics: [],
								};
							},
						},
					}),
				},
			);
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: `graph_policy_no_guard_${expected}`,
				graphVersionId: `snapshot_policy_no_guard_${expected}`,
				clientCommandId: `client_policy_no_guard_${expected}`,
				requestedBy: { actorId: "actor_captain" },
			});
			const terminal = await services.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});

			expect(terminal.result).toMatchObject({
				kind: "terminal",
				status: expected === "allowed" ? "succeeded" : "failed",
			});
			expect(
				one<{ outcome: string }>(
					db,
					"SELECT outcome FROM guard_policy_decisions",
				),
			).toEqual({ outcome: expected });
			expect(count(db, "guard_policy_decisions")).toBe(1);
			expect(count(db, "guard_checks")).toBe(0);
			expect(executions).toBe(expected === "allowed" ? 1 : 0);
			expect(count(db, "typescript_executions")).toBe(
				expected === "allowed" ? 1 : 0,
			);
			const eventTypes = all<{ event_type: string }>(
				db,
				"SELECT event_type FROM events ORDER BY event_seq",
			).map((row) => row.event_type);
			expect(eventTypes).toContain("guard_policy_decision.recorded");
			if (expected === "allowed") {
				expect(
					eventTypes.indexOf("guard_policy_decision.recorded"),
				).toBeLessThan(eventTypes.indexOf("operation.starting"));
			}
			await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			expect(count(db, "guard_policy_decisions")).toBe(1);
			expect(count(db, "guard_checks")).toBe(0);
			expect(executions).toBe(expected === "allowed" ? 1 : 0);
			assertIntegrity(db);
		}
	});

	it("denies a declared TypeScript variable write before runner dispatch", async () => {
		const db = await freshDb("phase2c_policy_declared_write_deny");
		createGraphWithSnapshot(db, {
			graph_id: "graph_policy_declared_write_deny",
			graph_snapshot_id: "snapshot_policy_declared_write_deny",
			graph_json: snapshotDocument(variablePolicyGraph({
				id: "policy_declared_write_deny",
				profile: "custom",
				variables: { write: { deny: ["count"] } },
			})),
		});
		let runnerCalls = 0;
		const services = servicesFor(
			db,
			new InspectingAdapter([]),
			"policy-declared-write-deny",
			{
				typescript: createTypeScriptExecutionService({
					runner: {
						async execute() {
							runnerCalls += 1;
							return {
								status: "completed",
								result: "written",
								logs: [],
								diagnostics: [],
								requested_variable_writes: [{ name: "count", value: 1 }],
							};
						},
					},
				}),
			},
		);
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_policy_declared_write_deny",
			graphVersionId: "snapshot_policy_declared_write_deny",
			clientCommandId: "client_policy_declared_write_deny",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "failed",
		});
		expect(runnerCalls).toBe(0);
		expect(
			one<{ is_set: number; value_json: string }>(
				db,
				"SELECT is_set, value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='count'",
				started.flowRunId,
			),
		).toEqual({ is_set: 1, value_json: "0" });
		const policy = one<{
			outcome: string;
			reason_code: string;
			detail_json: string;
		}>(
			db,
			"SELECT outcome, reason_code, detail_json FROM guard_policy_decisions",
		);
		expect(policy).toMatchObject({
			outcome: "denied",
			reason_code: "variable_access_denied",
		});
		expect(JSON.parse(policy.detail_json)).toMatchObject({
			action: "write",
			variable_name: "count",
		});
		expect(count(db, "guard_policy_decisions")).toBe(1);
		expect(count(db, "guard_checks")).toBe(0);
		expect(count(db, "operations")).toBe(0);
		expect(count(db, "node_results")).toBe(0);
		expect(
			all<{ graph_node_id: string; status: string }>(
				db,
				"SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY ready_event_seq",
				started.flowRunId,
			),
		).toEqual([
			{ graph_node_id: "start", status: "succeeded" },
			{ graph_node_id: "typescript", status: "failed" },
		]);
		assertIntegrity(db);
	});

	it("denies declared TypeScript reads, execution, and bindings before dispatch", async () => {
		for (const fixture of [
			{
				name: "inputs_binding",
				policy: {
					id: "policy_typescript_inputs_binding_deny",
					profile: "custom",
					typescript: {
						execute: "allow",
						bindings: {
							allow: ["variables.read", "variables.write", "logs"],
							deny: ["inputs"],
						},
					},
					variables: {
						read: { allow: ["count"] },
						write: { allow: ["count"] },
					},
				} satisfies RequestedAbilityPolicy,
				reasonCode: "typescript_binding_denied",
				evidence: { binding: "inputs" },
			},
			{
				name: "read_binding",
				policy: {
					id: "policy_typescript_read_binding_deny",
					profile: "custom",
					typescript: {
						execute: "allow",
						bindings: {
							allow: ["inputs", "variables.write", "logs"],
							deny: ["variables.read"],
						},
					},
					variables: {
						read: { allow: ["count"] },
						write: { allow: ["count"] },
					},
				} satisfies RequestedAbilityPolicy,
				reasonCode: "typescript_binding_denied",
				evidence: { binding: "variables.read" },
			},
			{
				name: "read",
				policy: {
					id: "policy_declared_read_deny",
					profile: "custom",
					typescript: { execute: "allow", bindings: { allow: "*" } },
					variables: {
						read: { deny: ["count"] },
						write: { allow: ["count"] },
					},
				} satisfies RequestedAbilityPolicy,
				reasonCode: "variable_access_denied",
				evidence: { action: "read", variable_name: "count" },
			},
			{
				name: "execute",
				policy: {
					id: "policy_typescript_execute_deny",
					profile: "custom",
					typescript: { execute: "deny" },
					variables: {
						read: { allow: ["count"] },
						write: { allow: ["count"] },
					},
				} satisfies RequestedAbilityPolicy,
				reasonCode: "typescript_binding_denied",
				evidence: { binding: "inputs" },
			},
			{
				name: "binding",
				policy: {
					id: "policy_typescript_write_binding_deny",
					profile: "custom",
					typescript: {
						execute: "allow",
						bindings: {
							allow: ["inputs", "variables.read", "logs"],
							deny: ["variables.write"],
						},
					},
					variables: {
						read: { allow: ["count"] },
						write: { allow: ["count"] },
					},
				} satisfies RequestedAbilityPolicy,
				reasonCode: "typescript_binding_denied",
				evidence: { binding: "variables.write" },
			},
		] as const) {
			const db = await freshDb(`phase2c_policy_${fixture.name}_deny`);
			createGraphWithSnapshot(db, {
				graph_id: `graph_policy_${fixture.name}_deny`,
				graph_snapshot_id: `snapshot_policy_${fixture.name}_deny`,
				graph_json: snapshotDocument(variablePolicyGraph(fixture.policy)),
			});
			let runnerCalls = 0;
			const services = servicesFor(
				db,
				new InspectingAdapter([]),
				`policy-${fixture.name}-deny`,
				{
					typescript: createTypeScriptExecutionService({
						runner: {
							async execute() {
								runnerCalls += 1;
								return {
									status: "completed",
									result: "must-not-run",
									logs: [],
									diagnostics: [],
								};
							},
						},
					}),
				},
			);
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: `graph_policy_${fixture.name}_deny`,
				graphVersionId: `snapshot_policy_${fixture.name}_deny`,
				clientCommandId: `client_policy_${fixture.name}_deny`,
				requestedBy: { actorId: "actor_captain" },
			});
			const terminal = await services.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});
			const decision = one<{
				outcome: string;
				reason_code: string;
				detail_json: string;
			}>(
				db,
				"SELECT outcome, reason_code, detail_json FROM guard_policy_decisions",
			);

			expect(terminal.result).toMatchObject({
				kind: "terminal",
				status: "failed",
			});
			expect(runnerCalls).toBe(0);
			expect(decision).toMatchObject({
				outcome: "denied",
				reason_code: fixture.reasonCode,
			});
			expect(JSON.parse(decision.detail_json)).toMatchObject(fixture.evidence);
			expect(count(db, "guard_policy_decisions")).toBe(1);
			expect(count(db, "guard_checks")).toBe(0);
			expect(count(db, "operations")).toBe(0);
			expect(count(db, "node_results")).toBe(0);
			expect(
				one<{ value_json: string }>(
					db,
					"SELECT value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='count'",
					started.flowRunId,
				),
			).toEqual({ value_json: "0" });
			assertIntegrity(db);
		}
	});

	it("denies the TypeScript logs binding before runner dispatch", async () => {
		await assertLoggingBindingDenied("node");
	});

	it("denies the Decision logs binding before runner dispatch", async () => {
		await assertLoggingBindingDenied("decision");
	});

	it("allows the explicit logs binding for TypeScript and Decision exactly once", async () => {
		for (const kind of ["node", "decision"] as const) {
			const db = await freshDb(`phase2c_policy_logs_allow_${kind}`);
			createGraphWithSnapshot(db, {
				graph_id: `graph_policy_logs_allow_${kind}`,
				graph_snapshot_id: `snapshot_policy_logs_allow_${kind}`,
				graph_json: snapshotDocument(loggingPolicyGraph(kind, "allowed")),
			});
			let runnerCalls = 0;
			const services = servicesFor(
				db,
				new InspectingAdapter([]),
				`policy-logs-allow-${kind}`,
				{
					typescript: createTypeScriptExecutionService({
						runner: {
							async execute(request) {
								runnerCalls += 1;
								expect(request.kind).toBe(kind);
								return {
									status: "completed",
									result: kind === "decision" ? "done" : "logged",
									logs: [{ level: "info", message: "allowed" }],
									diagnostics: [],
								};
							},
						},
					}),
				},
			);
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: `graph_policy_logs_allow_${kind}`,
				graphVersionId: `snapshot_policy_logs_allow_${kind}`,
				clientCommandId: `client_policy_logs_allow_${kind}`,
				requestedBy: { actorId: "actor_captain" },
			});
			const terminal = await services.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});
			const policy = one<{ outcome: string; detail_json: string }>(
				db,
				"SELECT outcome, detail_json FROM guard_policy_decisions",
			);
			const eventTypes = all<{ event_type: string }>(
				db,
				"SELECT event_type FROM events ORDER BY event_seq",
			).map((event) => event.event_type);

			expect(terminal.result).toMatchObject({
				kind: "terminal",
				status: "succeeded",
			});
			expect(runnerCalls).toBe(1);
			expect(policy.outcome).toBe("allowed");
			expect(JSON.parse(policy.detail_json)).toMatchObject({
				capability_checks: [
					{ binding: "inputs", reason_code: "explicit_allow" },
					{ binding: "logs", reason_code: "explicit_allow" },
				],
			});
			expect(count(db, "guard_policy_decisions")).toBe(1);
			expect(count(db, "guard_checks")).toBe(0);
			expect(count(db, "operations")).toBe(1);
			expect(count(db, "typescript_executions")).toBe(1);
			expect(count(db, "node_results")).toBe(1);
			expect(eventTypes.indexOf("guard_policy_decision.recorded")).toBeLessThan(
				eventTypes.indexOf("operation.starting"),
			);
			expect(
				all<{ graph_node_id: string; status: string }>(
					db,
					"SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY ready_event_seq",
					started.flowRunId,
				),
			).toEqual([
				{ graph_node_id: "start", status: "succeeded" },
				{
					graph_node_id: kind === "decision" ? "decision" : "typescript",
					status: "succeeded",
				},
				{ graph_node_id: "end", status: "succeeded" },
			]);
			assertIntegrity(db);
		}
	});

	it("allows declared TypeScript reads and atomically commits one validated write", async () => {
		const db = await freshDb("phase2c_policy_variable_allow");
		createGraphWithSnapshot(db, {
			graph_id: "graph_policy_variable_allow",
			graph_snapshot_id: "snapshot_policy_variable_allow",
			graph_json: snapshotDocument(variablePolicyGraph({
				id: "policy_variable_allow",
				profile: "custom",
				typescript: { execute: "allow", bindings: { allow: "*" } },
				variables: {
					read: { allow: ["count"] },
					write: { allow: ["count"] },
				},
			})),
		});
		let runnerCalls = 0;
		const services = servicesFor(
			db,
			new InspectingAdapter([]),
			"policy-variable-allow",
			{
				typescript: createTypeScriptExecutionService({
					runner: {
						async execute() {
							runnerCalls += 1;
							return {
								status: "completed",
								result: "written",
								logs: [],
								diagnostics: [],
								requested_variable_writes: [{ name: "count", value: 1 }],
							};
						},
					},
				}),
			},
		);
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_policy_variable_allow",
			graphVersionId: "snapshot_policy_variable_allow",
			clientCommandId: "client_policy_variable_allow",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(runnerCalls).toBe(1);
		expect(
			one<{ value_json: string }>(
				db,
				"SELECT value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='count'",
				started.flowRunId,
			),
		).toEqual({ value_json: "1" });
		expect(
			one<{ outcome: string }>(
				db,
				"SELECT outcome FROM guard_policy_decisions",
			),
		).toEqual({ outcome: "allowed" });
		expect(count(db, "guard_policy_decisions")).toBe(1);
		expect(count(db, "guard_checks")).toBe(0);
		expect(
			one<{ operation_status: string; outcome: string }>(
				db,
				"SELECT operation_status, outcome FROM operations WHERE operation_kind='typescript'",
			),
		).toEqual({ operation_status: "finished", outcome: "success" });
		expect(count(db, "node_results")).toBe(1);
		assertIntegrity(db);
	});

	it("fails a Decision policy that denies a variable in its readable snapshot", async () => {
		const db = await freshDb("phase2c_decision_variable_deny");
		createGraphWithSnapshot(db, {
			graph_id: "graph_decision_variable_deny",
			graph_snapshot_id: "snapshot_decision_variable_deny",
			graph_json: snapshotDocument(decisionVariablePolicyGraph()),
		});
		let runnerCalls = 0;
		const services = servicesFor(
			db,
			new InspectingAdapter([]),
			"decision-variable-deny",
			{
				typescript: createTypeScriptExecutionService({
					runner: {
						async execute() {
							runnerCalls += 1;
							return {
								status: "completed",
								result: "done",
								logs: [],
								diagnostics: [],
							};
						},
					},
				}),
			},
		);
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_decision_variable_deny",
			graphVersionId: "snapshot_decision_variable_deny",
			clientCommandId: "client_decision_variable_deny",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		const decision = one<{
			outcome: string;
			reason_code: string;
			detail_json: string;
		}>(
			db,
			"SELECT outcome, reason_code, detail_json FROM guard_policy_decisions",
		);

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "failed",
		});
		expect(runnerCalls).toBe(0);
		expect(decision).toMatchObject({
			outcome: "denied",
			reason_code: "variable_access_denied",
		});
		expect(JSON.parse(decision.detail_json)).toMatchObject({
			action: "read",
			variable_name: "count",
		});
		expect(count(db, "guard_policy_decisions")).toBe(1);
		expect(count(db, "guard_checks")).toBe(0);
		expect(count(db, "operations")).toBe(0);
		expect(
			all<{ graph_node_id: string; status: string }>(
				db,
				"SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY ready_event_seq",
				started.flowRunId,
			),
		).toEqual([
			{ graph_node_id: "start", status: "succeeded" },
			{ graph_node_id: "decision", status: "failed" },
		]);
		assertIntegrity(db);
	});

	it("atomically rejects undeclared and policy-denied writes returned after allowed preflight", async () => {
		for (const fixture of [
			{
				name: "undeclared",
				includeSecret: false,
				writeName: "missing",
				policy: {
					id: "policy_actual_undeclared_write",
					profile: "custom",
					typescript: { execute: "allow", bindings: { allow: "*" } },
					variables: { read: { allow: "*" }, write: { allow: "*" } },
				} satisfies RequestedAbilityPolicy,
				operationOutcome: "invalid",
				errorCode: "FLOW_VARIABLE_WRITE_UNDECLARED",
			},
			{
				name: "policy_denied",
				includeSecret: true,
				writeName: "secret",
				policy: {
					id: "policy_actual_extra_write_denied",
					profile: "custom",
					typescript: { execute: "allow", bindings: { allow: "*" } },
					variables: {
						read: { allow: ["count"] },
						write: { allow: ["count"] },
					},
				} satisfies RequestedAbilityPolicy,
				operationOutcome: "denied",
				errorCode: "FLOW_VARIABLE_WRITE_POLICY_DENIED",
			},
		] as const) {
			const db = await freshDb(`phase2c_actual_write_${fixture.name}`);
			createGraphWithSnapshot(db, {
				graph_id: `graph_actual_write_${fixture.name}`,
				graph_snapshot_id: `snapshot_actual_write_${fixture.name}`,
				graph_json: snapshotDocument(variablePolicyGraph(fixture.policy, {
					includeSecret: fixture.includeSecret,
				})),
			});
			let runnerCalls = 0;
			const services = servicesFor(
				db,
				new InspectingAdapter([]),
				`actual-write-${fixture.name}`,
				{
					typescript: createTypeScriptExecutionService({
						runner: {
							async execute() {
								runnerCalls += 1;
								return {
									status: "completed",
									result: "invalid-write",
									logs: [],
									diagnostics: [],
									requested_variable_writes: [
										{ name: fixture.writeName, value: 9 },
									],
								};
							},
						},
					}),
				},
			);
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: `graph_actual_write_${fixture.name}`,
				graphVersionId: `snapshot_actual_write_${fixture.name}`,
				clientCommandId: `client_actual_write_${fixture.name}`,
				requestedBy: { actorId: "actor_captain" },
			});
			const terminal = await services.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});

			expect(terminal.result).toMatchObject({
				kind: "terminal",
				status: "failed",
			});
			expect(runnerCalls).toBe(1);
			expect(
				one<{ outcome: string }>(
					db,
					"SELECT outcome FROM guard_policy_decisions",
				),
			).toEqual({ outcome: "allowed" });
			expect(count(db, "guard_policy_decisions")).toBe(1);
			expect(
				one<{ operation_status: string; outcome: string }>(
					db,
					"SELECT operation_status, outcome FROM operations WHERE operation_kind='typescript'",
				),
			).toEqual({
				operation_status: "finished",
				outcome: fixture.operationOutcome,
			});
			expect(
				one<{ error_json: string }>(
					db,
					"SELECT error_json FROM node_runs WHERE flow_run_id=? AND graph_node_id='typescript'",
					started.flowRunId,
				).error_json,
			).toContain(fixture.errorCode);
			expect(
				all<{ variable_name: string; value_json: string }>(
					db,
					"SELECT variable_name, value_json FROM flow_variables WHERE flow_run_id=? ORDER BY variable_name",
					started.flowRunId,
				),
			).toEqual(
				fixture.includeSecret
					? [
							{ variable_name: "count", value_json: "0" },
							{ variable_name: "secret", value_json: "0" },
						]
					: [{ variable_name: "count", value_json: "0" }],
			);
			expect(count(db, "node_results")).toBe(0);
			expect(
				one<{ total: number }>(
					db,
					"SELECT COUNT(*) AS total FROM node_runs WHERE flow_run_id=? AND graph_node_id='end'",
					started.flowRunId,
				).total,
			).toBe(0);
			assertIntegrity(db);
		}
	});

	it.each(["flow", "session"] as const)("parks and retries the same ModelCall when %s Pause wins its durable start race", async (scope) => {
		const db = await freshDb("phase2c_model_start_pause");
		createGraphWithSnapshot(db, {
			graph_id: "graph_model_start_pause",
			graph_snapshot_id: "snapshot_model_start_pause",
			graph_json: snapshotDocument(aiOutputGraph("Pause at exact Model start.")),
		});
		const adapter = new InspectingAdapter([
			completionScript("model-start-pause"),
		]);
		let reachedBoundary!: () => void;
		const boundaryReached = new Promise<void>((resolve) => {
			reachedBoundary = resolve;
		});
		let pausedOnce = false;
		let services!: ReturnType<typeof servicesFor>;
		services = servicesFor(db, adapter, "model-start-pause", {
			beforeFlowExecutionStart: async (boundary) => {
				if (boundary.kind !== "model_call" || pausedOnce) return;
				pausedOnce = true;
				const paused = scope === "session" ? submitCommand(db, { command_type: "session.pause", client_command_id: "session_model_pause", expected_control_sequence: 0 }) : await services.executionControlService.pauseFlowRun({
					flowRunId: boundary.flowRunId,
					clientCommandId: "client_model_start_pause",
					requestedBy: { actorId: "actor_captain" },
				});
				expect("kind" in paused ? paused.kind : paused.status).toBe(scope === "session" ? "accepted" : "completed");
				reachedBoundary();
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_model_start_pause",
			graphVersionId: "snapshot_model_start_pause",
			clientCommandId: "client_model_start_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await boundaryReached;
		expect(scope === "session" ? readSessionExecutionStateSync(db).status : readFlowRunStatus(db, started.flowRunId)).toBe("paused");
		expect(count(db, "model_calls")).toBe(0);
		const continued = scope === "session" ? submitCommand(db, { command_type: "session.continue", client_command_id: "session_model_continue", expected_control_sequence: 1 }) : await services.executionControlService.resumeFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_model_start_continue",
			requestedBy: { actorId: "actor_captain" },
		});
		expect("kind" in continued ? continued.kind : continued.status).toBe(scope === "session" ? "accepted" : "completed");
		const terminal = await running;

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(adapter.requests).toHaveLength(1);
		expect(count(db, "turns")).toBe(1);
		expect(count(db, "model_calls")).toBe(1);
		expect(count(db, "tool_invocations")).toBe(1);
		expect(count(db, "node_results")).toBe(1);
		expect(count(db, "output_node_emissions")).toBe(1);
		const events = all<{ event_type: string }>(
			db,
			"SELECT event_type FROM events ORDER BY event_seq",
		).map((row) => row.event_type);
		if (scope === "flow") {
		expect(events.indexOf("flow_run.paused")).toBeLessThan(
			events.indexOf("flow_run.continued"),
		);
		expect(events.indexOf("flow_run.continued")).toBeLessThan(
			events.indexOf("operation.starting"),
		);
		} else {
			const controls = all<{event_seq: number}>(db, "SELECT event_seq FROM events WHERE event_type='command.applied' AND subject_id IN (SELECT command_id FROM commands WHERE queue_scope='session:execution-control') ORDER BY event_seq");
			expect(controls).toHaveLength(2);
			expect(one<{event_seq: number}>(db, "SELECT event_seq FROM events WHERE event_type='operation.starting' ORDER BY event_seq LIMIT 1").event_seq).toBeGreaterThan(controls[1]?.event_seq ?? 0);
		}
		assertNoOpenDescendant(db, started.flowRunId);
		assertIntegrity(db);
	});

	it("parks and retries one completion ToolInvocation when Pause wins its start race", async () => {
		const db = await freshDb("phase2c_tool_start_pause");
		createGraphWithSnapshot(db, {
			graph_id: "graph_tool_start_pause",
			graph_snapshot_id: "snapshot_tool_start_pause",
			graph_json: snapshotDocument(aiOutputGraph("Pause at exact Tool start.")),
		});
		const adapter = new InspectingAdapter([
			completionScript("tool-start-pause"),
		]);
		let reachedBoundary!: () => void;
		const boundaryReached = new Promise<void>((resolve) => {
			reachedBoundary = resolve;
		});
		let pausedOnce = false;
		let services!: ReturnType<typeof servicesFor>;
		services = servicesFor(db, adapter, "tool-start-pause", {
			beforeFlowExecutionStart: async (boundary) => {
				if (boundary.kind !== "tool_invocation" || pausedOnce) return;
				pausedOnce = true;
				const paused = await services.executionControlService.pauseFlowRun({
					flowRunId: boundary.flowRunId,
					clientCommandId: "client_tool_start_pause",
					requestedBy: { actorId: "actor_captain" },
				});
				expect(paused.status).toBe("completed");
				reachedBoundary();
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_tool_start_pause",
			graphVersionId: "snapshot_tool_start_pause",
			clientCommandId: "client_tool_start_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await boundaryReached;
		expect(readFlowRunStatus(db, started.flowRunId)).toBe("paused");
		expect(count(db, "model_calls")).toBe(1);
		expect(count(db, "tool_invocations")).toBe(0);
		const continued = await services.executionControlService.resumeFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_tool_start_continue",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(continued.status).toBe("completed");
		const terminal = await running;

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(adapter.requests).toHaveLength(1);
		expect(count(db, "turns")).toBe(1);
		expect(count(db, "model_calls")).toBe(1);
		expect(count(db, "tool_invocations")).toBe(1);
		expect(count(db, "node_results")).toBe(1);
		expect(count(db, "output_node_emissions")).toBe(1);
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM events event
				 JOIN tool_invocations tool ON tool.tool_invocation_id=event.operation_id
				 WHERE event.event_type='operation.terminal'`,
			).total,
		).toBe(1);
		assertNoOpenDescendant(db, started.flowRunId);
		assertIntegrity(db);
	});

	it("stops before ModelCall start and drains one queued FlowRun exactly once", async () => {
		const db = await freshDb("phase2c_prestart_stop_queue");
		createGraphWithSnapshot(db, {
			graph_id: "graph_prestart_stop_queue",
			graph_snapshot_id: "snapshot_prestart_stop_queue",
			graph_json: snapshotDocument(aiOutputGraph(
				"Stop the first attempt, run the queued second.",
			)),
		});
		const adapter = new InspectingAdapter([
			completionScript("queued-after-stop"),
		]);
		let stoppedBoundary!: () => void;
		const boundaryStopped = new Promise<void>((resolve) => {
			stoppedBoundary = resolve;
		});
		let stoppedOnce = false;
		let queuedCommandId = "";
		let services!: ReturnType<typeof servicesFor>;
		services = servicesFor(db, adapter, "prestart-stop-queue", {
			beforeFlowExecutionStart: async (boundary) => {
				if (boundary.kind !== "model_call" || stoppedOnce) return;
				stoppedOnce = true;
				const queued = await services.flowRunService.startGraphVersionRun({
					graphId: "graph_prestart_stop_queue",
					graphVersionId: "snapshot_prestart_stop_queue",
					clientCommandId: "client_queued_after_prestart_stop",
					requestedBy: { actorId: "actor_captain" },
				});
				queuedCommandId = queued.commandId;
				expect(queued.status).toBe("retry_same");
				expect(queued.flowRunId).toBe("");
				const stopped = await services.executionControlService.cancelFlowRun({
					flowRunId: boundary.flowRunId,
					clientCommandId: "client_prestart_stop",
					requestedBy: { actorId: "actor_captain" },
				});
				expect(stopped.status).toBe("completed");
				stoppedBoundary();
			},
		});
		const first = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_prestart_stop_queue",
			graphVersionId: "snapshot_prestart_stop_queue",
			clientCommandId: "client_prestart_first",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: first.flowRunId,
		});
		await boundaryStopped;
		expect(readFlowRunStatus(db, first.flowRunId)).toBe("cancelled");
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM model_calls call JOIN turns turn_row
				   ON turn_row.turn_id=call.turn_id JOIN node_runs node
				   ON node.node_run_id=turn_row.node_run_id WHERE node.flow_run_id=?`,
				first.flowRunId,
			).total,
		).toBe(0);
		const firstTerminal = await running;

		expect(firstTerminal.result).toMatchObject({
			kind: "terminal",
			status: "cancelled",
		});
		const queued = one<{
			status: string;
			applied_flow_run_id: string;
		}>(
			db,
			"SELECT status, applied_flow_run_id FROM commands WHERE command_id=?",
			queuedCommandId,
		);
		expect(queued.status).toBe("applied");
		expect(queued.applied_flow_run_id).not.toBe(first.flowRunId);
		expect(readFlowRunStatus(db, queued.applied_flow_run_id)).toBe("succeeded");
		expect(adapter.requests).toHaveLength(1);
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM model_calls call JOIN turns turn_row
				   ON turn_row.turn_id=call.turn_id JOIN node_runs node
				   ON node.node_run_id=turn_row.node_run_id WHERE node.flow_run_id=?`,
				queued.applied_flow_run_id,
			).total,
		).toBe(1);
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM events WHERE event_type='command.applied' AND subject_id=?",
				queuedCommandId,
			).total,
		).toBe(1);
		assertNoOpenDescendant(db, first.flowRunId);
		assertNoOpenDescendant(db, queued.applied_flow_run_id);
		assertIntegrity(db);
	});

	it("cancels an active completion Tool after its durable start without a late result", async () => {
		const db = await freshDb("phase2c_active_tool_stop");
		createGraphWithSnapshot(db, {
			graph_id: "graph_active_tool_stop",
			graph_snapshot_id: "snapshot_active_tool_stop",
			graph_json: snapshotDocument(aiOutputGraph("Stop the active completion Tool.")),
		});
		const adapter = new InspectingAdapter([
			completionScript("active-tool-stop"),
		]);
		let toolStopped!: () => void;
		const stoppedAtTool = new Promise<void>((resolve) => {
			toolStopped = resolve;
		});
		let stoppedOnce = false;
		let services!: ReturnType<typeof servicesFor>;
		services = servicesFor(db, adapter, "active-tool-stop", {
			afterFlowExecutionStart: async (boundary) => {
				if (boundary.kind !== "tool_invocation" || stoppedOnce) return;
				stoppedOnce = true;
				expect(count(db, "tool_invocations")).toBe(1);
				const stopped = await services.executionControlService.cancelFlowRun({
					flowRunId: boundary.flowRunId,
					clientCommandId: "client_active_tool_stop",
					requestedBy: { actorId: "actor_captain" },
				});
				expect(stopped.status).toBe("completed");
				toolStopped();
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_active_tool_stop",
			graphVersionId: "snapshot_active_tool_stop",
			clientCommandId: "client_active_tool_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await stoppedAtTool;
		expect(readFlowRunStatus(db, started.flowRunId)).toBe("cancelled");
		const terminal = await running;

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "cancelled",
		});
		expect(adapter.requests).toHaveLength(1);
		expect(
			one<{
				operation_status: string;
				outcome: string;
				result_item_id: string | null;
			}>(
				db,
				`SELECT operation.operation_status, operation.outcome,
				        tool.result_item_id
				 FROM tool_invocations tool JOIN operations operation
				   ON operation.operation_id=tool.tool_invocation_id`,
			),
		).toEqual({
			operation_status: "finished",
			outcome: "cancelled",
			result_item_id: null,
		});
		expect(count(db, "tool_invocations")).toBe(1);
		expect(count(db, "node_results")).toBe(0);
		expect(count(db, "output_node_emissions")).toBe(0);
		expect(services.modelCancellationRegistry.activeCount()).toBe(0);
		assertNoOpenDescendant(db, started.flowRunId);
		assertIntegrity(db);
	});

	it("pauses active Model work at a safe boundary and continues the same attempts without replay", async () => {
		const db = await freshDb("phase2c_pause_continue");
		createGraphWithSnapshot(db, {
			graph_id: "graph_pause",
			graph_snapshot_id: "snapshot_pause",
			graph_json: snapshotDocument(aiOutputGraph("Wait at the provider boundary.")),
		});
		const adapter = new GatedCompletingAdapter();
		const services = servicesFor(db, adapter, "pause");
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_pause",
			graphVersionId: "snapshot_pause",
			clientCommandId: "client_pause_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await adapter.entered;
		const paused = await services.executionControlService.pauseFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_pause",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(paused.status).toBe("completed");
		expect(
			one<{ command_type: string; status: string }>(
				db,
				"SELECT command_type, status FROM commands WHERE client_command_id='client_pause'",
			),
		).toEqual({ command_type: "flow.pause", status: "applied" });
		expect(readFlowRunStatus(db, started.flowRunId)).toBe("pausing");
		adapter.release();
		await waitForStatus(db, started.flowRunId, "paused");
		expect(count(db, "model_calls")).toBe(1);
		expect(count(db, "tool_invocations")).toBe(0);
		const continued = await services.executionControlService.resumeFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_continue",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(continued.status).toBe("completed");
		expect(
			one<{ command_type: string; status: string }>(
				db,
				"SELECT command_type, status FROM commands WHERE client_command_id='client_continue'",
			),
		).toEqual({ command_type: "flow.continue", status: "applied" });
		const terminal = await running;
		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(count(db, "node_runs")).toBe(4);
		expect(count(db, "turns")).toBe(1);
		expect(count(db, "model_calls")).toBe(1);
		expect(count(db, "tool_invocations")).toBe(1);
		expect(count(db, "node_results")).toBe(1);
		assertIntegrity(db);
	});

	it("stops fence-first during a real Model call, rejects Continue, and blocks all late facts", async () => {
		const db = await freshDb("phase2c_stop");
		createGraphWithSnapshot(db, {
			graph_id: "graph_stop",
			graph_snapshot_id: "snapshot_stop",
			graph_json: snapshotDocument(aiOutputGraph("Stop this provider boundary.")),
		});
		const adapter = new ActiveStopAdapter();
		const visibleStreamDeltas: string[] = [];
		const services = servicesFor(db, adapter, "stop", {
			modelStreamSink: {
				contentDelta(delta) {
					visibleStreamDeltas.push(delta.text_delta);
				},
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_stop",
			graphVersionId: "snapshot_stop",
			clientCommandId: "client_stop_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await adapter.entered;
		const stopped = await services.executionControlService.cancelFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_stop",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(stopped.status).toBe("completed");
		expect(
			one<{ command_type: string; status: string }>(
				db,
				"SELECT command_type, status FROM commands WHERE client_command_id='client_stop'",
			),
		).toEqual({ command_type: "flow.stop", status: "applied" });
		expect(readFlowRunStatus(db, started.flowRunId)).toBe("cancelled");
		const activeCancellation = adapter.cancellation;
		expect(activeCancellation).toBeDefined();
		expect(activeCancellation?.aborted).toBe(true);
		expect(activeCancellation?.reason).toBe("cancelled");
		const continued = await services.executionControlService.resumeFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_continue_after_stop",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(continued.status).toBe("failed");
		const beforeLate = {
			items: count(db, "conversation_items"),
			tools: count(db, "tool_invocations"),
			results: count(db, "node_results"),
			outputs: count(db, "output_node_emissions"),
			streamDeltas: visibleStreamDeltas.length,
		};
		adapter.release();
		const terminal = await running;
		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "cancelled",
		});
		expect({
			items: count(db, "conversation_items"),
			tools: count(db, "tool_invocations"),
			results: count(db, "node_results"),
			outputs: count(db, "output_node_emissions"),
			streamDeltas: visibleStreamDeltas.length,
		}).toEqual(beforeLate);
		expect(
			all<{ operation_status: string; outcome: string }>(
				db,
				`SELECT operation_status, outcome FROM operations
				 WHERE operation_id IN (
				   SELECT call.model_call_id FROM model_calls call JOIN turns turn_row
				     ON turn_row.turn_id=call.turn_id JOIN node_runs node
				     ON node.node_run_id=turn_row.node_run_id
				   WHERE node.flow_run_id=?
				 )`,
				started.flowRunId,
			),
		).toEqual([{ operation_status: "finished", outcome: "cancelled" }]);
		assertNoOpenDescendant(db, started.flowRunId);
		const later = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_stop",
			graphVersionId: "snapshot_stop",
			clientCommandId: "client_after_stop",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(later.flowRunId).not.toBe(started.flowRunId);
		await services.flowRuntimeService.kick({ flowRunId: later.flowRunId });
		expect(readFlowRunStatus(db, later.flowRunId)).toBe("succeeded");
		assertIntegrity(db);
	});

	it("fails Turn, node and Flow once without recovery eligibility", async () => {
		const db = await freshDb("phase2c_recovery");
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", title: "Captain", created_at: "2026-08-13T00:00:00.000Z" });
		createGraphWithSnapshot(db, {
			graph_id: "graph_recovery",
			graph_snapshot_id: "snapshot_recovery",
			graph_json: snapshotDocument(aiOutputGraph("Fail normally.")),
		});
		const adapter = new InspectingAdapter([
			{
				script_id: "ordinary_failure",
				events: [
					{
						kind: "failed",
						error: {
							code: "provider_unavailable",
							message: "deterministic failure",
							retryable: false,
						},
					},
				],
			},
		]);
		const services = servicesFor(db, adapter, "recovery");
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_recovery",
			graphVersionId: "snapshot_recovery",
			clientCommandId: "client_recovery",
			requestedBy: { actorId: "actor_captain" },
		});
		const blocked = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(blocked.result).toMatchObject({
			kind: "terminal",
			status: "failed",
		});
		const failed = one<{
			node_run_id: string;
			node_status: string;
			turn_status: string;

		}>(
			db,
			`SELECT node.node_run_id, node.status AS node_status,
			  turn_row.status AS turn_status
			 FROM node_runs node JOIN turns turn_row ON turn_row.node_run_id=node.node_run_id
			 JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			 WHERE node.flow_run_id=?`,
			started.flowRunId,
		);
		expect(failed).toMatchObject({
			node_status: "failed",
			turn_status: "failed",

		});
		expect(one<{ actor_kind: string }>(db, `SELECT actor.actor_kind FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE turn_row.node_run_id=?`, failed.node_run_id))
			.toEqual({ actor_kind: "ordinary" });
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM events WHERE event_type='node_run.recovery_eligible' AND subject_id=?",
				failed.node_run_id,
			).total,
		).toBe(0);
		expect(count(db, "node_results")).toBe(0);
		expect(count(db, "output_node_emissions")).toBe(0);
		await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM events WHERE event_type='node_run.recovery_eligible'",
			).total,
		).toBe(0);
		assertIntegrity(db);
	});
});

class InspectingAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];

	constructor(scripts: readonly FakeProviderScript[]) {
		super({ scripts });
	}

	override stream(input: Parameters<FakeProviderAdapter["stream"]>[0]) {
		this.requests.push(input.request);
		return super.stream(input);
	}
}

class GatedCompletingAdapter extends FakeProviderAdapter {
	readonly entered: Promise<void>;
	private enter!: () => void;
	private gate: Promise<void>;
	private open!: () => void;
	private released = false;

	constructor() {
		super({
			scripts: [
				{
					script_id: "gated_complete",
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "gated_complete_call",
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: "gated-complete" },
							},
						},
					],
				},
			],
		});
		this.entered = new Promise((resolve) => {
			this.enter = resolve;
		});
		this.gate = new Promise((resolve) => {
			this.open = resolve;
		});
	}

	release(): void {
		this.released = true;
		this.open();
	}

	override async *stream(input: Parameters<FakeProviderAdapter["stream"]>[0]) {
		this.enter();
		if (!this.released) await this.gate;
		for await (const event of super.stream(input)) yield event;
	}
}

class ActiveStopAdapter extends FakeProviderAdapter {
	readonly entered: Promise<void>;
	cancellation?: Parameters<FakeProviderAdapter["stream"]>[0]["cancellation"];
	private enter!: () => void;
	private gate: Promise<void>;
	private open!: () => void;
	private released = false;

	constructor() {
		super({
			scripts: [
				{
					script_id: "active-stop-late-output",
					events: [
						{ kind: "text_delta", text: "late-after-stop" },
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "active-stop-complete",
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: "late-completion" },
							},
						},
					],
				},
			],
		});
		this.entered = new Promise((resolve) => {
			this.enter = resolve;
		});
		this.gate = new Promise((resolve) => {
			this.open = resolve;
		});
	}

	release(): void {
		this.released = true;
		this.open();
	}

	override async *stream(input: Parameters<FakeProviderAdapter["stream"]>[0]) {
		this.cancellation = input.cancellation;
		this.enter();
		if (!this.released) await this.gate;
		for await (const event of super.stream(input)) yield event;
	}
}

function completionScript(name: string): FakeProviderScript {
	return {
		script_id: name,
		events: [
			{
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: `${name}-call`,
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: `${name}-complete` },
				},
			},
		],
	};
}

async function freshDb(name: string): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-phase2c-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: name,
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	return opened.db;
}

function servicesFor(
	db: SessionDbHandle,
	adapter: FakeProviderAdapter,
	name: string,
	options: {
		extraHandlers?: ToolHandler[];
		typescript?: ReturnType<typeof createTypeScriptExecutionService>;
		guard?: Parameters<typeof createAINodeExecutionServices>[0]["guard"];
		beforeFlowExecutionStart?: Parameters<
			typeof createAINodeExecutionServices
		>[0]["beforeFlowExecutionStart"];
		afterFlowExecutionStart?: Parameters<
			typeof createAINodeExecutionServices
		>[0]["afterFlowExecutionStart"];
		modelStreamSink?: Parameters<
			typeof createAINodeExecutionServices
		>[0]["modelStreamSink"];
		runtimeLimits?: Parameters<
			typeof createAINodeExecutionServices
		>[0]["runtimeLimits"];
	} = {},
) {
	const clock = createDeterministicClock({
		now: "2026-08-31T08:00:00.000Z",
		step_ms: 1,
	});
	return createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
		db,
		ids: createDeterministicIdSource(`phase2c-${name}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter,
		extraHandlers: options.extraHandlers,
		typescript: options.typescript,
		guard: options.guard,
		beforeFlowExecutionStart: options.beforeFlowExecutionStart,
		afterFlowExecutionStart: options.afterFlowExecutionStart,
		modelStreamSink: options.modelStreamSink,
		runtimeLimits: options.runtimeLimits,
	});
}

function snapshotDocument(graph: JsonObject) {
	return graphSnapshotDocument(graphPayloadFixture(graph));
}

function structuralGraph(label: string): JsonObject {
	return createGraphFixtureBuilder()
		.start("start", label)
		.end("end")
		.edge("edge_start_end", "start", "end")
		.build() as unknown as JsonObject;
}

function successfulGraph(): JsonObject {
	const draft = createGraphFixtureBuilder({
		contract: {
			variables: [{ name: "count", type: "number", initial: 0 }],
		},
	})
		.start("start")
		.typeScriptNode("typescript", {
			code: 'const value = (ctx.variables.get("count") ?? 0) + 1; ctx.variables.set("count", value); return "count=" + value;',
			reads_variables: ["count"],
			writes_variables: ["count"],
		})
		.aiNode("ai", {
			context_mode: "fresh",
			initial_prompt: "Complete the validated FlowRun.",
			input_guard: {
				expression: {
					kind: "check",
					checker: {
						kind: "regex",
						input: { kind: "control_handoff" },
						pattern: "^count=1$",
					},
				},
			},
		})
		.outputNode("output")
		.end("end")
		.edge("edge_start_typescript", "start", "typescript")
		.edge("edge_typescript_ai", "typescript", "ai")
		.edge("edge_ai_output", "ai", "output")
		.edge("edge_output_end", "output", "end")
		.build();
	const ai = draft.nodes.find((node) => node.graph_node_id === "ai");
	if (!ai) throw new Error("missing AINode fixture");
	ai.ability_request = {
		id: "policy_ai_success",
		profile: "custom",
		tools: {
			toolIds: {
				allow: ["tool:ai_node.complete", "tool:agent.spawn"],
			},
		},
	};
	return draft as unknown as JsonObject;
}

function aiOutputGraph(prompt: string): JsonObject {
	const draft = createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai", { context_mode: "fresh", initial_prompt: prompt })
		.outputNode("output")
		.end("end")
		.edge("edge_start_ai", "start", "ai")
		.edge("edge_ai_output", "ai", "output")
		.edge("edge_output_end", "output", "end")
		.build();
	const ai = draft.nodes.find((node) => node.graph_node_id === "ai");
	if (!ai) throw new Error("missing AINode fixture");
	ai.ability_request = {
		id: "policy_ai_complete",
		profile: "custom",
		tools: { toolIds: { allow: ["tool:ai_node.complete"] } },
	};
	return draft as unknown as JsonObject;
}

function typeScriptGraph(source: string): JsonObject {
	return createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("typescript", { code: source })
		.end("end")
		.edge("edge_start_typescript", "start", "typescript")
		.edge("edge_typescript_end", "typescript", "end")
		.build() as unknown as JsonObject;
}

function decisionMergeGraph(): JsonObject {
	return createGraphFixtureBuilder()
		.start("start")
		.decisionNode("decision", { code: 'return "case-a";' })
		.typeScriptNode("case_branch", { code: 'return "case";' })
		.typeScriptNode("default_branch", { code: 'return "default";' })
		.typeScriptNode("merge", { code: "return ctx.handoffText ?? '';" })
		.end("end")
		.edge("edge_start_decision", "start", "decision")
		.edge("edge_decision_case", "decision", "case_branch", { condition: {
			kind: "decision_case",
			value: "case-a",
		} })
		.edge("edge_decision_default", "decision", "default_branch", { condition: {
			kind: "default",
		} })
		.edge("edge_case_merge", "case_branch", "merge")
		.edge("edge_default_merge", "default_branch", "merge")
		.edge("edge_merge_end", "merge", "end")
		.build() as unknown as JsonObject;
}

function decisionRetryGraph(): JsonObject {
	return createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("work", { code: 'return "work";' })
		.decisionNode("decide", { code: 'return "retry";' })
		.end("end")
		.edge("edge_start_work", "start", "work")
		.edge("edge_work_decide", "work", "decide")
		.edge("edge_decide_retry", "decide", "work", { condition: {
			kind: "decision_case",
			value: "retry",
		} })
		.edge("edge_decide_end", "decide", "end", { condition: { kind: "default" } })
		.build() as unknown as JsonObject;
}

function phase2dGraph(kind: "input" | "tool" | "shell" | "agent"): JsonObject {
	if (kind === "input") {
		return createGraphFixtureBuilder()
			.start("start")
			.inputNode("input", { prompt: "Fresh Input capability." })
			.outputNode("output")
			.end("end")
			.edge("edge_start_input", "start", "input")
			.edge("edge_input_output", "input", "output")
			.edge("edge_output_end", "output", "end")
			.build() as unknown as JsonObject;
	}
	if (kind === "tool") {
		return createGraphFixtureBuilder()
			.start("start")
			.toolNode("tool", {
				tool_name: "tool:test.phase2d",
				input: {},
			})
			.end("end")
			.edge("edge_start_tool", "start", "tool")
			.edge("edge_tool_end", "tool", "end")
			.build() as unknown as JsonObject;
	}
	if (kind === "shell") {
		return createGraphFixtureBuilder()
			.start("start")
			.shellNode("shell", { command: "echo phase2d" })
			.end("end")
			.edge("edge_start_shell", "start", "shell")
			.edge("edge_shell_end", "shell", "end")
			.build() as unknown as JsonObject;
	}
	const draft = createGraphFixtureBuilder({
		contract: { teammate_refs: [{ teammateId: "later_phase_teammate" }] },
	})
		.start("start")
		.aiNode("teammate", {
			context_mode: "fresh",
			initial_prompt: "Run the Fresh Teammate lane.",
			teammate_ref: { teammateId: "later_phase_teammate" },
		})
		.end("end")
		.edge("edge_start_teammate", "start", "teammate")
		.edge("edge_teammate_end", "teammate", "end")
		.build();
	return draft as unknown as JsonObject;
}

function forkCaptainAINodeGraph(): JsonObject {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("fork_captain", {
			context_mode: "fork_captain",
			initial_prompt: "Unavailable execution capability.",
		})
		.end("end")
		.edge("edge_start_fork_captain", "start", "fork_captain")
		.edge("edge_fork_captain_end", "fork_captain", "end")
		.build() as unknown as JsonObject;
}

function guardedTypeScriptGraph(): JsonObject {
	return createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("guarded", {
			code: 'return "must-not-run";',
			input_guard: {
				expression: {
					kind: "check",
					checker: {
						kind: "not_null",
						input: { kind: "control_handoff" },
					},
				},
			},
		})
		.end("end")
		.edge("edge_start_guarded", "start", "guarded")
		.edge("edge_guarded_end", "guarded", "end")
		.build() as unknown as JsonObject;
}

function policyTypeScriptGraph(outcome: "allowed" | "denied"): JsonObject {
	const draft = createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("typescript", { code: 'return "policy";' })
		.end("end")
		.edge("edge_start_typescript", "start", "typescript")
		.edge("edge_typescript_end", "typescript", "end")
		.build();
	const node = draft.nodes.find(
		(candidate) => candidate.graph_node_id === "typescript",
	);
	if (!node) throw new Error("missing policy TypeScript fixture");
	node.ability_request = {
		id: `policy_typescript_${outcome}`,
		profile: "custom",
		typescript:
			outcome === "allowed"
				? { execute: "allow", bindings: { allow: "*" } }
				: { execute: "deny" },
	};
	return draft as unknown as JsonObject;
}

function variablePolicyGraph(
	policy: RequestedAbilityPolicy,
	options: { includeSecret?: boolean } = {},
): JsonObject {
	const variables: Array<{
		name: string;
		type: "number";
		initial: number;
	}> = [{ name: "count", type: "number", initial: 0 }];
	if (options.includeSecret) {
		variables.push({ name: "secret", type: "number", initial: 0 });
	}
	const draft = createGraphFixtureBuilder({
		contract: { variables },
	})
		.start("start")
		.typeScriptNode("typescript", {
			code: 'ctx.variables.set("count", 1); return "written";',
			reads_variables: ["count"],
			writes_variables: ["count"],
		})
		.end("end")
		.edge("edge_start_typescript", "start", "typescript")
		.edge("edge_typescript_end", "typescript", "end")
		.build();
	const node = draft.nodes.find(
		(candidate) => candidate.graph_node_id === "typescript",
	);
	if (!node) throw new Error("missing variable-policy TypeScript fixture");
	node.ability_request = policy;
	return draft as unknown as JsonObject;
}

function loggingPolicyGraph(
	kind: "node" | "decision",
	outcome: "allowed" | "denied",
): JsonObject {
	const builder = createGraphFixtureBuilder().start("start");
	if (kind === "node") {
		builder.typeScriptNode("typescript", {
			code: 'ctx.log.info("policy logging"); return "logged";',
		});
	} else {
		builder.decisionNode("decision", {
			code: 'ctx.log.info("policy logging"); return "done";',
		});
	}
	builder
		.end("end")
		.edge(
			`edge_start_${kind}`, "start", kind === "decision" ? "decision" : "typescript",
		);
	builder.edge(
		`edge_${kind}_end`, kind === "decision" ? "decision" : "typescript", "end", { condition: kind === "decision" ? { kind: "default" } : undefined },
	);
	const draft = builder.build();
	const executable = draft.nodes.find(
		(node) => node.kind === "TypeScriptNode" || node.kind === "DecisionNode",
	);
	if (!executable) throw new Error("missing logging-policy executable fixture");
	executable.ability_request = {
		id: `policy_logs_${outcome}_${kind}`,
		profile: "custom",
		typescript: {
			execute: "allow",
			bindings:
				outcome === "allowed"
					? { allow: ["inputs", "logs"] }
					: { allow: ["inputs"], deny: ["logs"] },
		},
	};
	return draft as unknown as JsonObject;
}

async function assertLoggingBindingDenied(kind: "node" | "decision") {
	const db = await freshDb(`phase2c_policy_logs_deny_${kind}`);
	createGraphWithSnapshot(db, {
		graph_id: `graph_policy_logs_deny_${kind}`,
		graph_snapshot_id: `snapshot_policy_logs_deny_${kind}`,
		graph_json: snapshotDocument(loggingPolicyGraph(kind, "denied")),
	});
	let runnerCalls = 0;
	const services = servicesFor(
		db,
		new InspectingAdapter([]),
		`policy-logs-deny-${kind}`,
		{
			typescript: createTypeScriptExecutionService({
				runner: {
					async execute() {
						runnerCalls += 1;
						return {
							status: "completed",
							result: kind === "decision" ? "done" : "logged",
							logs: [{ level: "info", message: "must-not-run" }],
							diagnostics: [],
						};
					},
				},
			}),
		},
	);
	const started = await services.flowRunService.startGraphVersionRun({
		graphId: `graph_policy_logs_deny_${kind}`,
		graphVersionId: `snapshot_policy_logs_deny_${kind}`,
		clientCommandId: `client_policy_logs_deny_${kind}`,
		requestedBy: { actorId: "actor_captain" },
	});
	const terminal = await services.flowRuntimeService.kick({
		flowRunId: started.flowRunId,
	});
	const policy = one<{
		outcome: string;
		reason_code: string;
		detail_json: string;
	}>(
		db,
		"SELECT outcome, reason_code, detail_json FROM guard_policy_decisions",
	);
	const eventTypes = all<{ event_type: string }>(
		db,
		"SELECT event_type FROM events ORDER BY event_seq",
	).map((event) => event.event_type);

	expect(terminal.result).toMatchObject({ kind: "terminal", status: "failed" });
	expect(runnerCalls).toBe(0);
	expect(policy).toMatchObject({
		outcome: "denied",
		reason_code: "typescript_binding_denied",
	});
	expect(JSON.parse(policy.detail_json)).toMatchObject({ binding: "logs" });
	expect(count(db, "guard_policy_decisions")).toBe(1);
	expect(count(db, "guard_checks")).toBe(0);
	expect(count(db, "operations")).toBe(0);
	expect(count(db, "node_results")).toBe(0);
	expect(eventTypes.slice(-3)).toEqual([
		"guard_policy_decision.recorded",
		"node_run.terminal",
		"flow_run.terminal",
	]);
	expect(eventTypes).not.toContain("operation.starting");
	expect(eventTypes).not.toContain("node_result.published");
	expect(
		all<{ graph_node_id: string; status: string }>(
			db,
			"SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY ready_event_seq",
			started.flowRunId,
		),
	).toEqual([
		{ graph_node_id: "start", status: "succeeded" },
		{
			graph_node_id: kind === "decision" ? "decision" : "typescript",
			status: "failed",
		},
	]);
	const stableCounts = {
		events: count(db, "events"),
		nodeRuns: count(db, "node_runs"),
		policyDecisions: count(db, "guard_policy_decisions"),
	};
	await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
	expect({
		events: count(db, "events"),
		nodeRuns: count(db, "node_runs"),
		policyDecisions: count(db, "guard_policy_decisions"),
	}).toEqual(stableCounts);
	expect(runnerCalls).toBe(0);
	assertIntegrity(db);
}

function decisionVariablePolicyGraph(): JsonObject {
	const draft = createGraphFixtureBuilder({
		contract: {
			variables: [{ name: "count", type: "number", initial: 0 }],
		},
	})
		.start("start")
		.decisionNode("decision", { code: 'return "done";' })
		.end("end")
		.edge("edge_start_decision", "start", "decision")
		.edge("edge_decision_end", "decision", "end", { condition: { kind: "default" } })
		.build();
	const node = draft.nodes.find(
		(candidate) => candidate.graph_node_id === "decision",
	);
	if (!node) throw new Error("missing variable-policy Decision fixture");
	node.ability_request = {
		id: "policy_decision_variable_read_deny",
		profile: "custom",
		typescript: { execute: "allow", bindings: { allow: "*" } },
		variables: { read: { deny: ["count"] } },
	};
	return draft as unknown as JsonObject;
}

function deniedGraph(): JsonObject {
	const draft = createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("denied", {
			code: 'return "must-not-run";',
			input_guard: {
				expression: {
					kind: "check",
					checker: {
						kind: "not_null",
						input: { kind: "control_handoff" },
					},
				},
			},
		})
		.end("end")
		.edge("edge_start_denied", "start", "denied")
		.edge("edge_denied_end", "denied", "end")
		.build();
	const denied = draft.nodes.find((node) => node.graph_node_id === "denied");
	if (!denied) throw new Error("missing denied AINode fixture");
	denied.ability_request = {
		id: "policy_typescript_denied",
		profile: "custom",
		typescript: { execute: "deny" },
	};
	return draft as unknown as JsonObject;
}

function one<T>(
	db: SessionDbHandle,
	sql: string,
	...params: SqliteParams[]
): T {
	const row = db.sqlite.prepare(sql).get(...params) as T | undefined;
	if (!row) throw new Error(`Expected one row for ${sql}`);
	return row;
}

function all<T>(
	db: SessionDbHandle,
	sql: string,
	...params: SqliteParams[]
): T[] {
	return db.sqlite.prepare(sql).all(...params) as T[];
}

function count(db: SessionDbHandle, table: string): number {
	return one<{ total: number }>(db, `SELECT COUNT(*) AS total FROM ${table}`)
		.total;
}

function readFlowRunStatus(db: SessionDbHandle, flowRunId: string): string {
	return one<{ status: string }>(
		db,
		"SELECT status FROM flow_runs WHERE flow_run_id=?",
		flowRunId,
	).status;
}

async function waitForStatus(
	db: SessionDbHandle,
	flowRunId: string,
	status: string,
): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (readFlowRunStatus(db, flowRunId) === status) return;
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	throw new Error(`Flow ${flowRunId} did not reach ${status}.`);
}

function assertIntegrity(db: SessionDbHandle): void {
	expect(
		one<{ integrity_check: string }>(db, "PRAGMA integrity_check"),
	).toEqual({
		integrity_check: "ok",
	});
	expect(all(db, "PRAGMA foreign_key_check")).toEqual([]);
	expect(
		one<{ total: number }>(
			db,
			`SELECT COUNT(*) AS total FROM (
			   SELECT node.node_run_id AS descendant_id
			   FROM node_runs node JOIN flow_runs flow
			     ON flow.flow_run_id=node.flow_run_id
			   WHERE flow.status IN ('succeeded','failed','cancelled','interrupted')
			     AND node.status NOT IN ('succeeded','failed','cancelled','interrupted')
			   UNION ALL
			   SELECT turn_row.turn_id AS descendant_id
			   FROM turns turn_row JOIN node_runs node
			     ON node.node_run_id=turn_row.node_run_id
			   JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			   WHERE flow.status IN ('succeeded','failed','cancelled','interrupted')
			     AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
			 )`,
		).total,
	).toBe(0);
	expect(
		one<{ total: number }>(
			db,
			`WITH terminal_nodes AS (
			   SELECT node.node_run_id
			   FROM node_runs node JOIN flow_runs flow
			     ON flow.flow_run_id=node.flow_run_id
			   WHERE flow.status IN ('succeeded','failed','cancelled','interrupted')
			 ), flow_operations AS (
			   SELECT call.model_call_id AS operation_id
			   FROM model_calls call JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			   JOIN terminal_nodes node ON node.node_run_id=turn_row.node_run_id
			   UNION
			   SELECT execution.typescript_execution_id AS operation_id
			   FROM typescript_executions execution JOIN terminal_nodes node
			     ON node.node_run_id=execution.node_run_id
			   UNION
			   SELECT tool.tool_invocation_id AS operation_id
			   FROM tool_invocations tool
			   LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			   LEFT JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			   WHERE tool.direct_node_run_id IN (SELECT node_run_id FROM terminal_nodes)
			      OR turn_row.node_run_id IN (SELECT node_run_id FROM terminal_nodes)
			 )
			 SELECT COUNT(*) AS total FROM flow_operations scoped
			 JOIN operations operation ON operation.operation_id=scoped.operation_id
			 WHERE operation.operation_status IN ('starting','running')`,
		).total,
	).toBe(0);
}

function assertNoOpenDescendant(db: SessionDbHandle, flowRunId: string): void {
	expect(
		one<{ total: number }>(
			db,
			`SELECT COUNT(*) AS total FROM node_runs
			 WHERE flow_run_id=? AND status NOT IN ('succeeded','failed','cancelled','interrupted')`,
			flowRunId,
		).total,
	).toBe(0);
	expect(
		one<{ total: number }>(
			db,
			`SELECT COUNT(*) AS total FROM turns turn_row JOIN node_runs node
			   ON node.node_run_id=turn_row.node_run_id
			 WHERE node.flow_run_id=?
			   AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')`,
			flowRunId,
		).total,
	).toBe(0);
}
