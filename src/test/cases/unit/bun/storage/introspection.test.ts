import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { readIntrospectionFlowRun } from "../../../../../storage/repositoryReaders/introspectionFlow";
import { readGraphVersionAtEventSeqSync } from "../../../../../storage/repositoryReaders/graphVersions";
import {
	readIntrospectionFlowRunSync,
	listIntrospectionFlowRunVariablesSync,
	listIntrospectionNodeRunsSync,
	listIntrospectionNodeResultsSync,
	listIntrospectionInputRequestsSync,
	listIntrospectionOutputNodeEmissionsSync,
	listIntrospectionGuardChecksSync,
	listIntrospectionGuardPolicyDecisionsSync,
	type IntrospectionFlowListFilter,
} from "../../../../../storage/repositoryReaders/introspectionFlowListReadPlans";

import type { JsonObject, JsonValue } from "../../../../../core";
import {
	json,
} from "../../../../../introspection";
import {
	completeAgentChildRound,
	completeModelCall,
	completeToolInvocation,
	createActorConversation,
	createFlowRun,
	createNodeRun,
	completeNodeWithoutResult,
	failNode,
	publishOutputNode,
	publishArtifact,
	publishNodeResult,
	readLatestEventSeq,
	recoverSessionStartup,
	recordGuardFacts,
	settleFlowRunPausedWithParkedReadyNode,
	spawnAgentChild,
	startInputRequest,
	markFlowRunRunning,
	startModelCall,
	startNodeRun,
	startToolInvocation,
	startTurn,
	submitCommand,
	writeFlowRunVariable,
	type SessionDbHandle,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	createRunningGraphNodeFixture,
	persistGraphVersion,
} from "../../../../support/harnesses/appServerHarness";
import {
	openTempSessionDb,
	reopenTempSessionDb,
} from "../../../../support/storage/tempSessionDbHooks";
import { withAbilityRequest } from "../../../../support/harnesses/flowHarness";

const GRAPH_SNAPSHOT_ID = "graph_snapshot_introspection";
const FLOW_RUN_ID = "flow_run_introspection";
const NODE_RUN_ID = "node_run_introspection";

describe("storage public API: Fresh Graph/Flow introspection", () => {
	it("owns GraphVersion, FlowRun and NodeRun membership/state at S across later writes and reopen", async () => {
		let db = await openTempSessionDb();
		const draft = createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("worker", { code: 'return "done"' })
			.end("end")
			.edge("edge_start", "start", "worker")
			.edge("edge_end", "worker", "end")
			.build();
		await persistGraphVersion(db, "graph_snapshot_historical_owner", draft);
		const graphS = eventSeq(
			db,
			"graph.snapshot_created",
			"graph_snapshot_historical_owner",
		);
		expect(
			db.transaction((tx) =>
				readGraphVersionAtEventSeqSync(
					tx,
					"graph_snapshot_historical_owner",
					graphS - 1,
				),
			),
		).toBeNull();
		expect(
			db.transaction((tx) =>
				readGraphVersionAtEventSeqSync(
					tx,
					"graph_snapshot_historical_owner",
					graphS,
				),
			),
		).toMatchObject({ graph_version_id: "graph_snapshot_historical_owner" });

		createFlowRun(db, {
			flow_run_id: "flow_historical_owner",
			graph_snapshot_id: "graph_snapshot_historical_owner",
			created_at: "2026-09-04T02:00:00.000Z",
		});
		const flowCreatedS = eventSeq(
			db,
			"flow_run.created",
			"flow_historical_owner",
		);
		const flowAt = (snapshot: number) =>
			db.transaction((tx) =>
				readIntrospectionFlowRunSync(tx, "flow_historical_owner", snapshot),
			);
		expect(await flowAt(flowCreatedS - 1)).toBeNull();
		expect(await flowAt(flowCreatedS)).toMatchObject({
			flow_run_id: "flow_historical_owner",
			status: "queued",
			active: true,
			created_at: "2026-09-04T02:00:00.000Z",
			updated_at: "2026-09-04T02:00:00.000Z",
		});
		markFlowRunRunning(db, "flow_historical_owner", "2026-09-04T02:00:01.000Z");
		const flowRunningS = eventSeq(
			db,
			"flow_run.running",
			"flow_historical_owner",
		);
		expect(await flowAt(flowRunningS)).toMatchObject({
			status: "running",
			started_at: "2026-09-04T02:00:01.000Z",
			updated_at: "2026-09-04T02:00:01.000Z",
		});

		createNodeRun(db, {
			node_run_id: "node_historical_first",
			flow_run_id: "flow_historical_owner",
			graph_node_id: "worker",
			status: "ready",
			created_at: "2026-09-04T02:00:02.000Z",
		});
		const nodeS = eventSeq(db, "node_run.ready", "node_historical_first");
		const fixedNodeRows = await readNodeRunsAt(
			db,
			{ flow_run_id: "flow_historical_owner" },
			nodeS,
		);
		expect(fixedNodeRows).toEqual([
			expect.objectContaining({
				node_run_id: "node_historical_first",
				status: "ready",
				ready_event_seq: nodeS,
				updated_at: "2026-09-04T02:00:02.000Z",
			}),
		]);
		expect(await flowAt(nodeS)).toMatchObject({
			status: "running",
			updated_at: "2026-09-04T02:00:01.000Z",
		});

		const readCaptured = async () => ({
			graph: db.transaction((tx) =>
				readGraphVersionAtEventSeqSync(
					tx,
					"graph_snapshot_historical_owner",
					nodeS,
				),
			),
			flow: flowAt(nodeS),
			nodes: await readNodeRunsAt(
				db,
				{ flow_run_id: "flow_historical_owner" },
				nodeS,
			),
		});
		const captured = await readCaptured();

		startNodeRun(db, "node_historical_first", "2026-09-04T02:00:03.000Z");
		startToolInvocation(db, {
			tool_invocation_id: "tool_historical_wait",
			tool_id: "tool:test.wait",
			direct: { node_run_id: "node_historical_first", input: { wait: true } },
			created_at: "2026-09-04T02:00:04.000Z",
		});
		const waitingS = await readLatestEventSeq(db);
		expect(await flowAt(waitingS)).toMatchObject({
			status: "waiting_tool",
			updated_at: "2026-09-04T02:00:04.000Z",
		});
		expect(
			await readNodeRunsAt(
				db,
				{
					flow_run_id: "flow_historical_owner",
					status: "waiting_tool",
				},
				waitingS,
			),
		).toEqual([
			expect.objectContaining({
				node_run_id: "node_historical_first",
				status: "waiting_tool",
				started_at: "2026-09-04T02:00:03.000Z",
				updated_at: "2026-09-04T02:00:04.000Z",
			}),
		]);
		submitCommand(db, {
			client_command_id: "pause_historical_flow",
			command_type: "flow.pause",
			flow_run_id: "flow_historical_owner",
			server_ids: { command_id: "pause_historical_flow_command" },
			now: "2026-09-04T02:00:04.100Z",
		});
		const pausingS = eventSeq(db, "flow_run.pausing", "flow_historical_owner");
		expect(await flowAt(pausingS)).toMatchObject({
			status: "pausing",
			updated_at: "2026-09-04T02:00:04.100Z",
		});
		completeToolInvocation(db, {
			tool_invocation_id: "tool_historical_wait",
			outcome: "success",
			result: { done: true },
			terminal_at: "2026-09-04T02:00:05.000Z",
		});
		settleFlowRunPausedWithParkedReadyNode(
			db,
			"flow_historical_owner",
			"node_historical_first",
			"2026-09-04T02:00:05.100Z",
		);
		const pausedS = eventSeq(db, "flow_run.paused", "flow_historical_owner");
		expect(await flowAt(pausedS)).toMatchObject({
			status: "paused",
			updated_at: "2026-09-04T02:00:05.100Z",
		});
		submitCommand(db, {
			client_command_id: "continue_historical_flow",
			command_type: "flow.continue",
			flow_run_id: "flow_historical_owner",
			server_ids: { command_id: "continue_historical_flow_command" },
			now: "2026-09-04T02:00:05.200Z",
		});
		const continuedS = eventSeq(
			db,
			"flow_run.continued",
			"flow_historical_owner",
		);
		expect(await flowAt(continuedS)).toMatchObject({
			status: "running",
			updated_at: "2026-09-04T02:00:05.200Z",
		});
		createNodeRun(db, {
			node_run_id: "node_historical_later",
			flow_run_id: "flow_historical_owner",
			graph_node_id: "end",
			status: "ready",
			created_at: "2026-09-04T02:00:06.000Z",
		});
		startNodeRun(db, "node_historical_later", "2026-09-04T02:00:06.100Z");
		expect(
			await readNodeRunsAt(
				db,
				{
					flow_run_id: "flow_historical_owner",
					status: "running",
				},
				undefined,
				1,
			),
		).toEqual([
			expect.objectContaining({
				node_run_id: "node_historical_later",
				status: "running",
				updated_at: "2026-09-04T02:00:06.100Z",
			}),
		]);
		createNodeRun(db, {
			node_run_id: "node_historical_pending",
			flow_run_id: "flow_historical_owner",
			graph_node_id: "start",
			status: "pending",
			created_at: "2026-09-04T02:00:07.000Z",
		});
		const currentNodes = await readNodeRunsAt(db, {
			flow_run_id: "flow_historical_owner",
		});
		expect(currentNodes.map((row) => (row as JsonObject).node_run_id)).toEqual([
			"node_historical_first",
			"node_historical_later",
		]);
		expect(currentNodes).not.toEqual(fixedNodeRows);
		expect(await flowAt(nodeS)).toMatchObject({ status: "running" });
		expect(await readCaptured()).toEqual(captured);
		db = await reopenTempSessionDb(db);
		expect(await readCaptured()).toEqual(captured);
	});

	it("reconstructs waiting and every terminal Graph execution state from Events", async () => {
		const agent = await createHistoricalAINodeFixture("agent_history");
		const child = createActorConversation(agent.db, {
			actor_id: "actor_agent_history_child",
			actor_kind: "ordinary",
			parent_actor_id: agent.actorId,
			conversation_id: "conversation_agent_history_child",
			created_at: historicalAt(5),
		});
		const model = startModelCall(agent.db, {
			model_call_id: "model_agent_history",
			turn_id: agent.turnId,
			provider_id: "fixture",
			model_id: "history",
			created_at: historicalAt(6),
		});
		const response = completeModelCall(agent.db, {
			model_call_id: model.model_call_id,
			responses: [
				{
					item_id: "item_agent_history_tool_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_agent_history",
						tool_id: "tool:agent.spawn",
						arguments_json: { task: "wait for child" },
					},
				},
			],
			terminal_at: historicalAt(7),
		});
		startToolInvocation(agent.db, {
			tool_invocation_id: "tool_agent_history",
			tool_id: "tool:agent.spawn",
			source: {
				model_call_id: model.model_call_id,
				tool_call_item_id: response.item_ids[0] as string,
			},
			created_at: historicalAt(8),
		});
		spawnAgentChild(agent.db, {
			agent_spawn_id: "tool_agent_history",
			child_actor_id: child.actor_id,
			child_turn_id: "turn_agent_history_child",
			child_input_item_id: "item_agent_history_child_input",
			input: { kind: "agent.spawn_input", text: "wait for child" },
			created_at: historicalAt(9),
		});
		const waitingAgentS = await readLatestEventSeq(agent.db);
		expect(
			await readHistoricalFlow(agent.db, agent.flowId, waitingAgentS),
		).toMatchObject({
			status: "waiting_agent",
			updated_at: historicalAt(9),
		});
		expect(
			await readNodeRunsAt(
				agent.db,
				{ flow_run_id: agent.flowId, status: "waiting_agent" },
				waitingAgentS,
			),
		).toEqual([
			expect.objectContaining({
				node_run_id: agent.nodeId,
				status: "waiting_agent",
				turn_id: agent.turnId,
				updated_at: historicalAt(9),
			}),
		]);
		startTurn(agent.db, "turn_agent_history_child", historicalAt(10));
		completeAgentChildRound(agent.db, {
			agent_spawn_id: "tool_agent_history",
			child_turn_id: "turn_agent_history_child",
			result: { answer: "done" },
			result_item_id: "item_agent_history_child_result",
			terminal_at: historicalAt(11),
		});
		expect(
			await readHistoricalFlow(agent.db, agent.flowId, waitingAgentS),
		).toMatchObject({ status: "waiting_agent" });
		expect(await readHistoricalFlow(agent.db, agent.flowId)).toMatchObject({
			status: "running",
			updated_at: historicalAt(11),
		});

		const input = await createHistoricalNodeFixture("input_history");
		startInputRequest(input.db, {
			tool_invocation_id: "input_request_history",
			direct: { node_run_id: input.nodeId, input: { prompt: "Value?" } },
			created_at: historicalAt(5),
		});
		const waitingInputS = eventSeq(input.db, "node_run.waiting", input.nodeId);
		expect(
			await readHistoricalFlow(input.db, input.flowId, waitingInputS),
		).toMatchObject({
			status: "waiting_input",
			updated_at: historicalAt(5),
		});
		expect(
			await readNodeRunsAt(
				input.db,
				{ flow_run_id: input.flowId },
				waitingInputS,
			),
		).toEqual([
			expect.objectContaining({
				node_run_id: input.nodeId,
				status: "waiting_input",
				updated_at: historicalAt(5),
			}),
		]);

		const succeeded = await createHistoricalNodeFixture("succeeded_history");
		completeNodeWithoutResult(
			succeeded.db,
			succeeded.nodeId,
			historicalAt(14),
		);
		terminalizeFlowRun(succeeded.db, {
			flow_run_id: succeeded.flowId,
			status: "succeeded",
			terminal_at: historicalAt(15),
		});
		await expectTerminalHistory(succeeded, "succeeded", historicalAt(14));
		expect(
			await readHistoricalFlow(
				succeeded.db,
				succeeded.flowId,
				eventSeq(succeeded.db, "flow_run.terminal", succeeded.flowId),
			),
		).toMatchObject({
			status: "succeeded",
			active: false,
			terminal_at: historicalAt(15),
			updated_at: historicalAt(15),
		});

		const cancelled = await createHistoricalNodeFixture("cancelled_history");
		submitCommand(cancelled.db, {
			client_command_id: "stop_cancelled_history",
			command_type: "flow.stop",
			flow_run_id: cancelled.flowId,
			server_ids: { command_id: "command_stop_cancelled_history" },
			now: historicalAt(16),
		});
		await expectTerminalHistory(cancelled, "cancelled", historicalAt(16));
		expect(
			await readHistoricalFlow(cancelled.db, cancelled.flowId),
		).toMatchObject({
			status: "cancelled",
			active: false,
			updated_at: historicalAt(16),
		});

		const interrupted = await createHistoricalNodeFixture(
			"interrupted_history",
		);
		prepareSessionRuntimeStartup(interrupted.db, historicalAt(17));
		recoverSessionStartup({
			db: interrupted.db,
			now: () => historicalAt(17),
		});
		await expectTerminalHistory(interrupted, "interrupted", historicalAt(17));
		expect(
			await readHistoricalFlow(interrupted.db, interrupted.flowId),
		).toMatchObject({
			status: "paused",
			active: true,
			updated_at: historicalAt(17),
		});

		const failed = await createHistoricalNodeFixture("failed_history");
		failNode(failed.db, {
			node_run_id: failed.nodeId,
			error: { code: "direct_failure" },
			terminal_at: historicalAt(18),
		});
		await expectTerminalHistory(failed, "failed", historicalAt(18), {
			code: "direct_failure",
		});
	});

	it("owns all five Flow fact lists at Event S across later writes and reopen", async () => {
		let db = await openTempSessionDb();
		const guarded = {
			code: 'return "fixed"',
			output_guard: {
				expression: {
					kind: "check" as const,
					checker: {
						kind: "not_null" as const,
						input: { kind: "control_handoff" as const },
					},
				},
			},
		};
		let draft = createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("worker", guarded)
			.inputNode("input", { prompt: "Value?" })
			.outputNode("output")
			.end("end")
			.edge("e1", "start", "worker")
			.edge("e2", "worker", "output")
			.edge("e3", "output", "input")
			.edge("e4", "input", "end")
			.build();
		draft = withAbilityRequest(draft, "worker", {
			id: "policy:fixed-s-list",
		});
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_snapshot_fixed_s_lists",
			flowRunId: "flow_run_fixed_s_lists",
			nodeRunId: "node_run_worker_first",
			graphNodeId: "worker",
			draft,
			createdAt: "2026-09-04T01:00:00.000Z",
		});
		for (const [nodeRunId, graphNodeId] of [
			["node_run_input_first", "input"],
		] as const) {
			createNodeRun(db, {
				node_run_id: nodeRunId,
				flow_run_id: "flow_run_fixed_s_lists",
				graph_node_id: graphNodeId,
				status: "ready",
				created_at: "2026-09-04T01:00:01.000Z",
			});
			startNodeRun(db, nodeRunId, "2026-09-04T01:00:01.000Z");
		}

		recordGuardFacts(db, {
			node_run_id: "node_run_worker_first",
			guard_check_id: "guard_fixed_first",
			guard_id: "output_guard",
			outcome: "passed",
			policy: {
				policy_decision_id: "policy_fixed_first",
				policy_id: "policy:fixed-s-list",
				outcome: "allowed",
				reason_code: "allowed",
			},
			created_at: "2026-09-04T01:00:02.000Z",
		});
		const firstResult = publishNodeResult(db, {
			node_result_id: "result_fixed_first",
			node_run_id: "node_run_worker_first",
			value: { kind: "text", text: "first" },
			created_at: "2026-09-04T01:00:03.000Z",
		});
		createNodeRun(db, {
			node_run_id: "node_run_output_first",
			flow_run_id: "flow_run_fixed_s_lists",
			graph_node_id: "output",
			status: "ready",
			created_at: "2026-09-04T01:00:03.000Z",
		});
		startNodeRun(db, "node_run_output_first", "2026-09-04T01:00:03.000Z");
		publishOutputNode(db, {
			output_node_run_id: "node_run_output_first",
			producer_node_run_id: "node_run_worker_first",
			source_node_result_id: firstResult.node_result_id,
			created_at: "2026-09-04T01:00:04.000Z",
		});
		startInputRequest(db, {
			tool_invocation_id: "input_request_fixed_first",
			direct: {
				node_run_id: "node_run_input_first",
				input: { prompt: "First?" },
			},
			created_at: "2026-09-04T01:00:05.000Z",
		});
		const snapshotS = await readLatestEventSeq(db);
		const kinds = [
			"node_results",
			"input_requests",
			"output_node_emissions",
			"guard_checks",
			"guard_policy_decisions",
		] as const;
		const ids = {
			node_results: "result_fixed_first",
			input_requests: "input_request_fixed_first",
			output_node_emissions: "node_run_output_first",
			guard_checks: "guard_fixed_first",
			guard_policy_decisions: "policy_fixed_first",
		} as const;
		const idKeys = {
			node_results: "node_result_id",
			input_requests: "input_request_id",
			output_node_emissions: "output_emission_id",
			guard_checks: "guard_check_id",
			guard_policy_decisions: "policy_decision_id",
		} as const;
		const filterKeys = { ...idKeys, node_results: "node_run_id" } as const;
		const firstFilterValues = {
			...ids,
			node_results: "node_run_worker_first",
		} as const;
		const eventSeqs = Object.fromEntries(
			Object.entries(ids).map(([kind, id]) => [
				kind,
				subjectEventSeq(db, kind as FlowFactListKind, id),
			]),
		) as Record<(typeof kinds)[number], number>;
		for (const kind of kinds) {
			const filter = {
				flow_run_id: "flow_run_fixed_s_lists",
				[filterKeys[kind]]: firstFilterValues[kind],
			};
			const before = await readFlowFactsAt(
				db,
				kind,
				filter,
				eventSeqs[kind] - 1,
			);
			const exact = await readFlowFactsAt(db, kind, filter, eventSeqs[kind]);
			expect(before, `${kind} S-1`).toEqual([]);
			expect(exact, `${kind} S`).toHaveLength(1);
			expect((exact[0] as Record<string, unknown>)[idKeys[kind]]).toBe(
				ids[kind],
			);
		}

		const captured = new Map<string, JsonValue[]>();
		for (const kind of kinds)
			captured.set(
				kind,
				await readFlowFactsAt(
					db,
					kind,
					{ flow_run_id: "flow_run_fixed_s_lists" },
					snapshotS,
				),
			);

		submitCommand(db, {
			client_command_id: "answer_fixed_first",
			command_type: "input.answer",
			input_request_id: "input_request_fixed_first",
			answer: { value: "answered later" },
			server_ids: {
				command_id: "command_answer_fixed_first",
				result_item_id: "item_answer_fixed_first",
			},
			now: "2026-09-04T01:00:06.000Z",
		});
		startNodeRun(db, "node_run_input_first", "2026-09-04T01:00:06.000Z");
		completeNodeWithoutResult(
			db,
			"node_run_input_first",
			"2026-09-04T01:00:06.000Z",
		);
		for (const [nodeRunId, graphNodeId] of [
			["node_run_worker_later", "worker"],
			["node_run_input_later", "input"],
		] as const) {
			createNodeRun(db, {
				node_run_id: nodeRunId,
				flow_run_id: "flow_run_fixed_s_lists",
				graph_node_id: graphNodeId,
				status: "ready",
				created_at: "2026-09-04T01:00:06.000Z",
			});
			startNodeRun(db, nodeRunId, "2026-09-04T01:00:06.000Z");
		}
		startInputRequest(db, {
			tool_invocation_id: "input_request_fixed_later",
			direct: {
				node_run_id: "node_run_input_later",
				input: { prompt: "Later?" },
			},
			created_at: "2026-09-04T01:00:07.000Z",
		});
		recordGuardFacts(db, {
			node_run_id: "node_run_worker_later",
			guard_check_id: "guard_fixed_later",
			guard_id: "output_guard",
			outcome: "failed",
			policy: {
				policy_decision_id: "policy_fixed_later",
				policy_id: "policy:fixed-s-list",
				outcome: "denied",
				reason_code: "denied",
			},
			created_at: "2026-09-04T01:00:06.000Z",
		});
		const laterArtifactBytes = new TextEncoder().encode("later artifact body");
		const laterArtifact = publishArtifact(db, {
			artifact_id: "artifact_result_fixed_later",
			artifact_kind: "test.fixed-s.out-of-page",
			mime: "text/plain; charset=utf-8",
			bytes: laterArtifactBytes,
			storage_preference: "file",
			links: [
				{
					operation_id: "input_request_fixed_later",
					role: "attachment",
					ordinal: 0,
				},
			],
			created_at: "2026-09-04T01:00:07.000Z",
		});
		submitCommand(db, {
			client_command_id: "answer_fixed_later",
			command_type: "input.answer",
			input_request_id: "input_request_fixed_later",
			answer: { value: "later" },
			server_ids: {
				command_id: "command_answer_fixed_later",
				result_item_id: "item_answer_fixed_later",
			},
			now: "2026-09-04T01:00:07.000Z",
		});
		const laterResult = publishNodeResult(db, {
			node_result_id: "result_fixed_later",
			node_run_id: "node_run_worker_later",
			value: { kind: "artifact", artifact_id: laterArtifact.artifact_id },
			created_at: "2026-09-04T01:00:07.000Z",
		});
		createNodeRun(db, {
			node_run_id: "node_run_output_later",
			flow_run_id: "flow_run_fixed_s_lists",
			graph_node_id: "output",
			status: "ready",
			created_at: "2026-09-04T01:00:07.000Z",
		});
		startNodeRun(db, "node_run_output_later", "2026-09-04T01:00:07.000Z");
		expect(
			db.sqlite
				.prepare(`
				SELECT node.status AS node_status, flow.status AS flow_status
				FROM node_runs node JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
				WHERE node.node_run_id=?
			`)
				.get("node_run_output_later"),
		).toEqual({ node_status: "running", flow_status: "running" });
		publishOutputNode(db, {
			output_node_run_id: "node_run_output_later",
			producer_node_run_id: "node_run_worker_later",
			source_node_result_id: laterResult.node_result_id,
			created_at: "2026-09-04T01:00:08.000Z",
		});
		const artifactPath = (
			db.sqlite
				.prepare("SELECT storage_path FROM artifacts WHERE artifact_id=?")
				.get(laterArtifact.artifact_id) as {
				storage_path: string;
			}
		).storage_path;
		writeFileSync(artifactPath, "corrupt out-of-page bytes");
		const boundedPreview = db.transaction((tx) =>
			listIntrospectionNodeResultsSync(tx, {
				filter: { flow_run_id: "flow_run_fixed_s_lists" },
				limit: 1,
				through_event_seq: snapshotNow(db),
				include_content: "preview",
			}),
		);
		// The second row is only a continuation sentinel; its Artifact must not be hydrated.
		expect(boundedPreview).toHaveLength(2);
		expect(boundedPreview[0]).toMatchObject({
			node_result_id: "result_fixed_first",
			result_text: "first",
		});
		expect(boundedPreview[1]).toMatchObject({
			node_result_id: "result_fixed_later",
			result_text: "",
		});
		expect(() =>
			db.transaction((tx) =>
				listIntrospectionNodeResultsSync(tx, {
					filter: {
						flow_run_id: "flow_run_fixed_s_lists",
						node_result_id: "result_fixed_later",
					},
					limit: 1,
					through_event_seq: snapshotNow(db),
					include_content: "preview",
				}),
			),
		).toThrow("Artifact artifact_result_fixed_later failed byte-integrity verification.");

		for (const kind of kinds) {
			const current = await readFlowFactsAt(db, kind, {
				flow_run_id: "flow_run_fixed_s_lists",
			});
			const fixed = await readFlowFactsAt(
				db,
				kind,
				{ flow_run_id: "flow_run_fixed_s_lists" },
				snapshotS,
			);
			expect(current, `${kind} current`).toHaveLength(2);
			expect(
				await readFlowFactsAt(db, kind, { flow_run_id: "another_flow" }),
				`${kind} foreign Flow`,
			).toEqual([]);
			expect(fixed, `${kind} fixed`).toEqual(captured.get(kind));
			const laterId = ids[kind].replace("first", "later");
			const laterFilterValue = firstFilterValues[kind].replace(
				"first",
				"later",
			);
			const filtered = await readFlowFactsAt(
				db,
				kind,
				{
					flow_run_id: "flow_run_fixed_s_lists",
					[filterKeys[kind]]: laterFilterValue,
				},
				undefined,
				1,
			);
			expect(filtered, `${kind} filter before limit`).toHaveLength(1);
			expect((filtered[0] as Record<string, unknown>)[idKeys[kind]]).toBe(
				laterId,
			);
		}
		const currentInputs = await readFlowFactsAt(db, "input_requests", {
			flow_run_id: "flow_run_fixed_s_lists",
		});
		const fixedInputs = await readFlowFactsAt(
			db,
			"input_requests",
			{ flow_run_id: "flow_run_fixed_s_lists" },
			snapshotS,
		);
		expect(currentInputs[0]).toMatchObject({
			input_request_id: "input_request_fixed_first",
			status: "answered",
		});
		expect(fixedInputs[0]).toMatchObject({
			input_request_id: "input_request_fixed_first",
			status: "pending",
		});

		writeFileSync(artifactPath, laterArtifactBytes);
		db = await reopenTempSessionDb(db);
		for (const kind of kinds) {
			expect(
				await readFlowFactsAt(
					db,
					kind,
					{ flow_run_id: "flow_run_fixed_s_lists" },
					snapshotS,
				),
				`${kind} reopen`,
			).toEqual(captured.get(kind));
		}
	});
	it("reads Snapshot, Flow, Node, current Variable, Result, Output and Guard facts through real FKs", async () => {
		const db = await openTempSessionDb();
		const draft = withAbilityRequest(
			createGraphFixtureBuilder({
				contract: { variables: [{ name: "phase", type: "string" }] },
			})
				.start("start")
				.typeScriptNode("worker", {
					code: 'ctx.variables.set("phase", "verify"); return "normalized result"',
					writes_variables: ["phase"],
					output_guard: {
						expression: {
							kind: "check",
							checker: {
								kind: "not_null",
								input: { kind: "control_handoff" },
							},
						},
					},
				})
				.outputNode("output")
				.end("end")
				.edge("e_start_worker", "start", "worker")
				.edge("e_worker_output", "worker", "output")
				.edge("e_output_end", "output", "end")
				.build(),
			"worker",
			{ id: "policy:introspection-worker" },
		);
		await createRunningGraphNodeFixture(db, {
			graphVersionId: GRAPH_SNAPSHOT_ID,
			flowRunId: FLOW_RUN_ID,
			nodeRunId: NODE_RUN_ID,
			graphNodeId: "worker",
			draft,
			createdAt: "2026-09-03T01:00:00.000Z",
		});
		writeFlowRunVariable(db, {
			flow_run_id: FLOW_RUN_ID,
			node_run_id: NODE_RUN_ID,
			variable_name: "phase",
			is_set: true,
			value: "verify",
		});
		recordGuardFacts(db, {
			node_run_id: NODE_RUN_ID,
			guard_check_id: "guard_check_introspection",
			guard_id: "output_guard",
			outcome: "passed",
			result: { ok: true, secret: "not exposed without content" },
			policy: {
				policy_decision_id: "policy_decision_introspection",
				policy_id: "policy:introspection-worker",
				outcome: "allowed",
				reason_code: "allowed",
			},
			created_at: "2026-09-03T01:00:01.000Z",
		});
		const result = publishNodeResult(db, {
			node_result_id: "node_result_introspection",
			node_run_id: NODE_RUN_ID,
			value: { kind: "text", text: "normalized result" },
			created_at: "2026-09-03T01:00:02.000Z",
		});
		createNodeRun(db, {
			node_run_id: "node_run_output_introspection",
			flow_run_id: FLOW_RUN_ID,
			graph_node_id: "output",
			status: "ready",
			created_at: "2026-09-03T01:00:03.000Z",
		});
		startNodeRun(
			db,
			"node_run_output_introspection",
			"2026-09-03T01:00:03.000Z",
		);
		publishOutputNode(db, {
			output_node_run_id: "node_run_output_introspection",
			producer_node_run_id: NODE_RUN_ID,
			source_node_result_id: result.node_result_id,
			created_at: "2026-09-03T01:00:04.000Z",
		});

		const snapshot = snapshotNow(db);
		const request = {
			limit: 10,
			include_content: "none" as const,
			through_event_seq: snapshot,
			filter: { flow_run_id: FLOW_RUN_ID },
		};
		expect(
			db.transaction((tx) =>
				readGraphVersionAtEventSeqSync(tx, GRAPH_SNAPSHOT_ID, snapshot),
			),
		).toMatchObject({
			graph_version_id: GRAPH_SNAPSHOT_ID,
			graph_id: expect.any(String),
			name: `Fixture ${GRAPH_SNAPSHOT_ID}`,
		});
		expect(
			db.transaction((tx) =>
				readIntrospectionFlowRunSync(tx, FLOW_RUN_ID, snapshot),
			),
		).toMatchObject({
			flow_run_id: FLOW_RUN_ID,
			graph_version_id: GRAPH_SNAPSHOT_ID,
		});
		expect(
			db.transaction((tx) => listIntrospectionNodeRunsSync(tx, request)),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					node_run_id: NODE_RUN_ID,
					flow_run_id: FLOW_RUN_ID,
				}),
			]),
		);
		expect(
			db.transaction((tx) => listIntrospectionFlowRunVariablesSync(tx, request)),
		).toEqual([
			expect.objectContaining({
				flow_run_id: FLOW_RUN_ID,
				variable_name: "phase",
				is_set: true,
			}),
		]);
		expect(
			db.transaction((tx) => listIntrospectionNodeResultsSync(tx, request)),
		).toEqual([
			expect.objectContaining({
				node_result_id: "node_result_introspection",
				node_run_id: NODE_RUN_ID,
			}),
		]);
		expect(
			db.transaction((tx) =>
				listIntrospectionOutputNodeEmissionsSync(tx, request),
			),
		).toEqual([
			expect.objectContaining({
				output_emission_id: "node_run_output_introspection",
				source_node_result_id: "node_result_introspection",
			}),
		]);
		expect(
			db.transaction((tx) => listIntrospectionGuardChecksSync(tx, request)),
		).toEqual([
			expect.objectContaining({
				guard_check_id: "guard_check_introspection",
				node_run_id: NODE_RUN_ID,
				guard_id: "output_guard",
			}),
		]);
		expect(
			db.transaction((tx) =>
				listIntrospectionGuardPolicyDecisionsSync(tx, request),
			),
		).toEqual([
			expect.objectContaining({
				policy_decision_id: "policy_decision_introspection",
				node_run_id: NODE_RUN_ID,
			}),
		]);
		expect(
			// Current raw Guard facts retain result_json. Select the definition field to
			// verify that reading configuration does not return the result body.
			JSON.stringify(
				db.transaction((tx) =>
					readIntrospectionFlowRun(tx, snapshot, {
						view: "guards",
						flow_run_id: FLOW_RUN_ID,
						check_id: "guard_check_introspection",
						field: "definition",
					}),
				),
			),
		).not.toContain("not exposed without content");
		expect(
			db.transaction((tx) =>
				listIntrospectionNodeResultsSync(tx, {
					...request,
					filter: { flow_run_id: "another_flow" },
				}),
			),
		).toEqual([]);
	});

	it("queries each durable Guard outcome domain before limit", async () => {
		const db = await openTempSessionDb();
		const graph = createGraphFixtureBuilder({
			contract: { variables: [{ name: "phase", type: "string" }] },
		})
			.start("start")
			.typeScriptNode("passed_worker", {
				code: 'ctx.variables.set("phase", "done"); return "normalized result"',
				writes_variables: ["phase"],
				output_guard: {
					expression: {
						kind: "check",
						checker: {
							kind: "not_null",
							input: { kind: "control_handoff" },
						},
					},
				},
			})
			.typeScriptNode("failed_worker", {
				code: 'ctx.variables.set("phase", "failed"); return "normalized result"',
				writes_variables: ["phase"],
				output_guard: {
					expression: {
						kind: "check",
						checker: {
							kind: "not_null",
							input: { kind: "control_handoff" },
						},
					},
				},
			})
			.outputNode("output")
			.end("end")
			.edge("edge_start_passed", "start", "passed_worker")
			.edge("edge_passed_failed", "passed_worker", "failed_worker")
			.edge("edge_failed_output", "failed_worker", "output")
			.edge("edge_output_end", "output", "end")
			.build();
		const draft = withAbilityRequest(
			withAbilityRequest(graph, "passed_worker", {
				id: "policy:introspection-worker",
			}),
			"failed_worker",
			{ id: "policy:introspection-worker" },
		);
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_snapshot_guard_domain",
			flowRunId: "flow_run_guard_domain",
			nodeRunId: "node_run_guard_passed",
			graphNodeId: "passed_worker",
			draft,
			createdAt: "2026-09-03T01:10:00.000Z",
		});
		createNodeRun(db, {
			node_run_id: "node_run_guard_failed",
			flow_run_id: "flow_run_guard_domain",
			graph_node_id: "failed_worker",
			status: "ready",
			created_at: "2026-09-03T01:10:01.000Z",
		});
		startNodeRun(db, "node_run_guard_failed", "2026-09-03T01:10:01.000Z");
		recordGuardFacts(db, {
			node_run_id: "node_run_guard_passed",
			guard_check_id: "guard_check_domain_passed",
			guard_id: "output_guard",
			outcome: "passed",
			policy: {
				policy_decision_id: "policy_decision_domain_allowed",
				policy_id: "policy:introspection-worker",
				outcome: "allowed",
				reason_code: "allowed",
			},
			created_at: "2026-09-03T01:10:02.000Z",
		});
		recordGuardFacts(db, {
			node_run_id: "node_run_guard_failed",
			guard_check_id: "guard_check_domain_failed",
			guard_id: "output_guard",
			outcome: "failed",
			policy: {
				policy_decision_id: "policy_decision_domain_denied",
				policy_id: "policy:introspection-worker",
				outcome: "denied",
				reason_code: "denied",
			},
			created_at: "2026-09-03T01:10:03.000Z",
		});

		for (const [kind, outcome, idKey, expectedId] of [
			["guard_checks", "passed", "guard_check_id", "guard_check_domain_passed"],
			["guard_checks", "failed", "guard_check_id", "guard_check_domain_failed"],
			[
				"guard_policy_decisions",
				"allowed",
				"policy_decision_id",
				"policy_decision_domain_allowed",
			],
			[
				"guard_policy_decisions",
				"denied",
				"policy_decision_id",
				"policy_decision_domain_denied",
			],
		] as const) {
			const evidence = await readFlowFactsAt(
				db,
				kind,
				{ flow_run_id: "flow_run_guard_domain", outcome },
				undefined,
				1,
			);
			expect(evidence, `${kind}.${outcome} evidence`).toHaveLength(1);
			expect((evidence[0] as JsonObject)?.[idKey]).toBe(expectedId);
		}
	});

});

type HistoricalNodeFixture = {
	db: SessionDbHandle;
	flowId: string;
	nodeId: string;
};

async function createHistoricalNodeFixture(
	suffix: string,
): Promise<HistoricalNodeFixture> {
	const db = await openTempSessionDb();
	prepareSessionRuntimeStartup(db, historicalAt(0));
	const graphNodeId = `worker_${suffix}`;
	const graphVersionId = `graph_snapshot_${suffix}`;
	const flowRunId = `flow_${suffix}`;
	const nodeId = `node_${suffix}`;
	const draft = createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode(graphNodeId, { code: 'return "done"' })
		.end("end")
		.edge(`edge_start_${suffix}`, "start", graphNodeId)
		.edge(`edge_end_${suffix}`, graphNodeId, "end")
		.build();
	await persistGraphVersion(db, graphVersionId, draft);
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphVersionId,
		created_at: historicalAt(1),
	});
	markFlowRunRunning(db, flowRunId, historicalAt(2));
	createNodeRun(db, {
		node_run_id: nodeId,
		flow_run_id: flowRunId,
		graph_node_id: graphNodeId,
		status: "ready",
		created_at: historicalAt(3),
	});
	startNodeRun(db, nodeId, historicalAt(4));
	return { db, flowId: flowRunId, nodeId };
}

async function createHistoricalAINodeFixture(suffix: string): Promise<
	HistoricalNodeFixture & {
		actorId: string;
		conversationId: string;
		turnId: string;
	}
> {
	const db = await openTempSessionDb();
	const graphNodeId = `worker_${suffix}`;
	const graphVersionId = `graph_snapshot_${suffix}`;
	const flowRunId = `flow_${suffix}`;
	const nodeId = `node_${suffix}`;
	const actorId = `actor_${suffix}`;
	const conversationId = `conversation_${suffix}`;
	const turnId = `turn_${suffix}`;
	const draft = createGraphFixtureBuilder()
		.start("start")
		.aiNode(graphNodeId, {
			context_mode: "fresh",
			initial_prompt: "Own the historical state boundary.",
		})
		.end("end")
		.edge(`edge_start_${suffix}`, "start", graphNodeId)
		.edge(`edge_end_${suffix}`, graphNodeId, "end")
		.build();
	await persistGraphVersion(db, graphVersionId, draft);
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphVersionId,
		created_at: historicalAt(1),
	});
	markFlowRunRunning(db, flowRunId, historicalAt(2));
	createNodeRun(db, {
		node_run_id: nodeId,
		flow_run_id: flowRunId,
		graph_node_id: graphNodeId,
		status: "ready",
		created_at: historicalAt(3),
	});
	startNodeRun(db, nodeId, historicalAt(4));
	const owner = createActorConversation(db, {
		actor_id: actorId,
		actor_kind: "teammate",
		teammate_id: `teammate:${suffix}`,
		conversation_id: conversationId,
		created_at: historicalAt(3),
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_${suffix}_input`,
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "Run the historical state fixture.",
			created_at: historicalAt(3),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: owner.conversation_id,
			input_item_id: input.item_id,
			actor_id: owner.actor_id,
			node_run_id: nodeId,
			execution_teammate_id: `teammate:${suffix}`,
			created_at: historicalAt(3),
		});
	});
	startTurn(db, turnId, historicalAt(4));
	return {
		db,
		flowId: flowRunId,
		nodeId,
		actorId,
		conversationId,
		turnId,
	};
}

async function readHistoricalFlow(
	db: SessionDbHandle,
	flowRunId: string,
	snapshotEventSeq?: number,
) {
	return db.transaction((tx) =>
		readIntrospectionFlowRunSync(
			tx,
			flowRunId,
			snapshotEventSeq ?? snapshotNow(db),
		),
	);
}

async function expectTerminalHistory(
	fixture: HistoricalNodeFixture,
	status: "succeeded" | "failed" | "cancelled" | "interrupted",
	terminalAt: string,
	error?: JsonValue,
): Promise<void> {
	const terminalS = eventSeq(fixture.db, "node_run.terminal", fixture.nodeId);
	expect(
		await readNodeRunsAt(
			fixture.db,
			{ flow_run_id: fixture.flowId },
			terminalS - 1,
		),
	).toEqual([
		expect.objectContaining({
			node_run_id: fixture.nodeId,
			status: "running",
			updated_at: historicalAt(4),
		}),
	]);
	const atTerminal = await readNodeRunsAt(
		fixture.db,
		{ flow_run_id: fixture.flowId },
		terminalS,
	);
	expect(atTerminal).toEqual([
		expect.objectContaining({
			node_run_id: fixture.nodeId,
			status,
			terminal_at: terminalAt,
			updated_at: terminalAt,
			...(error === undefined ? {} : { error_json: error }),
		}),
	]);
	if (status !== "failed") {
		expect(atTerminal[0]).not.toHaveProperty("error_json");
	}
}

function historicalAt(second: number): string {
	return `2026-09-04T03:00:${String(second).padStart(2, "0")}.000Z`;
}

type FlowFactListKind =
	| "node_results"
	| "input_requests"
	| "output_node_emissions"
	| "guard_checks"
	| "guard_policy_decisions";

function snapshotNow(db: SessionDbHandle): number {
	return (
		db.sqlite
			.prepare("SELECT COALESCE(MAX(event_seq), 0) AS value FROM events")
			.get() as { value: number }
	).value;
}

async function readFlowFactsAt(
	db: SessionDbHandle,
	kind: FlowFactListKind,
	filter: IntrospectionFlowListFilter,
	snapshotEventSeq = snapshotNow(db),
	limit = 20,
): Promise<JsonValue[]> {
	const readers = {
		node_results: listIntrospectionNodeResultsSync,
		input_requests: listIntrospectionInputRequestsSync,
		output_node_emissions: listIntrospectionOutputNodeEmissionsSync,
		guard_checks: listIntrospectionGuardChecksSync,
		guard_policy_decisions: listIntrospectionGuardPolicyDecisionsSync,
	};
	return db.transaction((tx) =>
		readers[kind](tx, {
			filter,
			limit,
			through_event_seq: snapshotEventSeq,
			include_content: "none",
		}).map(json),
	);
}

async function readNodeRunsAt(
	db: SessionDbHandle,
	filter: IntrospectionFlowListFilter,
	snapshotEventSeq = snapshotNow(db),
	limit = 20,
): Promise<JsonValue[]> {
	return db.transaction((tx) =>
		listIntrospectionNodeRunsSync(tx, {
			filter,
			limit,
			through_event_seq: snapshotEventSeq,
			include_content: "none",
		}).map(json),
	);
}

function eventSeq(
	db: SessionDbHandle,
	eventType: string,
	subjectId: string,
): number {
	const row = db.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE event_type=? AND subject_id=?
			ORDER BY event_seq DESC LIMIT 1
		`)
		.get(eventType, subjectId) as { event_seq: number } | undefined;
	if (!row) throw new Error(`Missing ${eventType} for ${subjectId}.`);
	return row.event_seq;
}

function subjectEventSeq(
	db: SessionDbHandle,
	kind: FlowFactListKind,
	subjectId: string,
): number {
	const eventType = {
		node_results: "node_result.published",
		input_requests: "input_request.created",
		output_node_emissions: "output_node_emission.published",
		guard_checks: "guard_check.recorded",
		guard_policy_decisions: "guard_policy_decision.recorded",
	}[kind];
	const row = db.sqlite
		.prepare("SELECT event_seq FROM events WHERE subject_id=? AND event_type=?")
		.get(subjectId, eventType) as { event_seq: number } | undefined;
	if (!row) throw new Error(`Missing ${eventType} for ${subjectId}.`);
	return row.event_seq;
}
