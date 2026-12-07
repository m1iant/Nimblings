import { afterEach, describe, expect, it } from "vitest";

import { INPUT_REQUEST_ANSWER_MAX_DEPTH } from "../../../../../core";
import { createAINodeExecutionServices } from "../../../../../execution";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	createGraphWithSnapshot,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	readOperationDetailFacts,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import {
	assertIntegrity,
	at,
	cleanupFlowRuntimeFixtures,
	count,
	freshDb,
	one,
	phase2dEchoTool,
	phase2dFailTool,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

afterEach(cleanupFlowRuntimeFixtures);

describe("normalized Phase 2D Input and ToolNode production vertical", () => {
	it("settles a registered model input Tool through its shared-PK InputRequest", async () => {
		const db = await freshDb("phase2d_input_tool_owner");
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			created_at: at(0),
		});
		const admitted = submitCommand(db, {
			client_command_id: "client_phase2d_input_parent",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "Need a value." },
			server_ids: {
				command_id: "command_phase2d_input_parent",
				input_item_id: "item_phase2d_input_parent",
			},
			now: at(1),
		});
		expect(admitted.kind).toBe("accepted");
		expect(
			applyQueuedCommand(
				db,
				"command_phase2d_input_parent",
				{ turn_id: "turn_phase2d_input_parent" },
				at(2),
			).applied_turn_id,
		).toBe("turn_phase2d_input_parent");
		startTurn(db, "turn_phase2d_input_parent", at(3));

		const service = createToolInvocationService({
			registry: createToolRegistry(createFrameworkToolHandlers()),
			persistence: createStorageToolInvocationPersistence({
				db,
				ids: { next: () => "input_request_phase2d" },
				now: () => at(4),
			}),
		});
		const execution = await service.execute({
			tool_id: "tool:user.input_request",
			input: { prompt: "Choose a value", answer_label: "Value" },
			surface: "framework",
			provenance: {
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: "turn_phase2d_input_parent",
			},
		});
		expect(execution).toMatchObject({
			tool_invocation_id: "input_request_phase2d",
			operation_id: "input_request_phase2d",
			result: { ok: true, completion: "deferred" },
		});
		expect(
			one<{
				operation_status: string;
				request_status: string;
				turn_status: string;
			}>(
				db,
				`SELECT operation.operation_status, request.status AS request_status,
				        turn_row.status AS turn_status
				 FROM operations operation
				 JOIN input_requests request ON request.input_request_id=operation.operation_id
				 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
				 JOIN turns turn_row ON turn_row.turn_id=tool.direct_turn_id
				 WHERE operation.operation_id=?`,
				"input_request_phase2d",
			),
		).toEqual({
			operation_status: "running",
			request_status: "pending",
			turn_status: "waiting_input",
		});
		const beforeRejectedAnswer = inputAnswerDurableStructure(db);
		expect(
			submitCommand(db, {
				client_command_id: "client_phase2d_input_rejected_depth",
				command_type: "input.answer",
				input_request_id: "input_request_phase2d",
				answer: nestedArray(INPUT_REQUEST_ANSWER_MAX_DEPTH + 1) as never,
				now: at(5),
			}),
		).toMatchObject({ kind: "rejected", code: "answer_too_deep" });
		expect(inputAnswerDurableStructure(db)).toEqual(beforeRejectedAnswer);

		const answerRequest = {
			client_command_id: "client_phase2d_input_answer",
			command_type: "input.answer" as const,
			input_request_id: "input_request_phase2d",
			answer: { value: 7 },
			server_ids: { command_id: "command_phase2d_input_answer" },
			now: at(6),
		};
		const answered = submitCommand(db, answerRequest);
		expect(answered).toMatchObject({
			kind: "accepted",
			command: { status: "applied" },
		});
		expect(
			one<{
				operation_status: string;
				outcome: string;
				request_status: string;
				result_json: string;
				turn_status: string;
			}>(
				db,
				`SELECT operation.operation_status, operation.outcome,
				        request.status AS request_status, tool.result_json,
				        turn_row.status AS turn_status
				 FROM operations operation
				 JOIN input_requests request ON request.input_request_id=operation.operation_id
				 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
				 JOIN turns turn_row ON turn_row.turn_id=tool.direct_turn_id
				 WHERE operation.operation_id=?`,
				"input_request_phase2d",
			),
		).toEqual({
			operation_status: "finished",
			outcome: "success",
			request_status: "answered",
			result_json: '{"value":7}',
			turn_status: "queued",
		});
		const storedCommand = one<{ answer_json: string; request_hash: string }>(
			db,
			"SELECT answer_json, request_hash FROM commands WHERE client_command_id=?",
			answerRequest.client_command_id,
		);
		expect(JSON.parse(storedCommand.answer_json)).toEqual(answerRequest.answer);
		expect(submitCommand(db, answerRequest)).toMatchObject({
			kind: "idempotent",
			command: { request_hash: storedCommand.request_hash },
		});
		expect(count(db, "commands")).toBe(2);
		expect(
			submitCommand(db, {
				client_command_id: "client_phase2d_input_stale",
				command_type: "input.answer",
				input_request_id: "input_request_phase2d",
				answer: { value: 8 },
				now: at(7),
			}),
		).toMatchObject({ kind: "rejected", code: "input_request_stale" });
		expect(count(db, "input_requests")).toBe(1);
		assertIntegrity(db);
	});

	it("answers and fences a direct InputNode without inventing a Conversation item", async () => {
		const db = await freshDb("phase2d_direct_input_owner");
		const graph = createGraphFixtureBuilder()
			.start("start")
			.inputNode("input", { prompt: "Provide a value", answer_label: "Value" })
			.end("end")
			.edge("edge_start_input", "start", "input")
			.edge("edge_input_end", "input", "end")
			.build();
		for (const suffix of ["answer", "stop"] as const) {
			createGraphWithSnapshot(db, {
				graph_id: `graph_phase2d_direct_input_${suffix}`,
				graph_snapshot_id: `snapshot_phase2d_direct_input_${suffix}`,
				graph_json: graphSnapshotDocument(
					graphPayloadFixture(graph),
				),
			});
		}
		const adapter = new FakeProviderAdapter({ id: "phase2d-direct-input" });
		const clock = createDeterministicClock({ now: at(20), step_ms: 1 });
		const services = createAINodeExecutionServices({
			db,
			ids: createDeterministicIdSource("phase2d-direct-input"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_phase2d_direct_input_answer",
			graphVersionId: "snapshot_phase2d_direct_input_answer",
			clientCommandId: "client_phase2d_direct_input_answer_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const waiting = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(waiting.result).toMatchObject({
			kind: "blocked",
			reason: "waiting_input",
		});
		const request = one<{ input_request_id: string }>(
			db,
			`SELECT request.input_request_id FROM input_requests request
			 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
			 JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			 WHERE node.flow_run_id=?`,
			started.flowRunId,
		);
		expect(
			(
				await readOperationDetailFacts(db, request.input_request_id, {
					resolveToolKind: (toolId) =>
						services.toolInvocationService.getSpec(toolId)?.kind,
				})
			)?.toolInvocation,
		).toMatchObject({
			tool_kind: "framework",
			invocation_surface: "framework",
			graph_node_id: "input",
		});
		expect(
			(
				await readOperationDetailFacts(db, request.input_request_id, {
					resolveToolKind: (toolId) =>
						services.toolInvocationService.getSpec(toolId)?.kind,
				})
			)?.inputRequest?.source_kind,
		).toBe("input_node");
		expect(
			await services.executionControlService.answerInputRequest({
				inputRequestId: request.input_request_id,
				answer: { kind: "direct", values: ["DIRECT-ANSWER", 2, true] },
				clientCommandId: "client_phase2d_direct_input_answer",
				requestedBy: { actorId: "actor_captain" },
			}),
		).toMatchObject({ status: "completed" });
		expect(
			(
				await services.flowRuntimeService.kick({
					flowRunId: started.flowRunId,
				})
			).result,
		).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(
			one<{ result_json: string; result_item_id: string | null }>(
				db,
				"SELECT result_json, result_item_id FROM tool_invocations WHERE tool_invocation_id=?",
				request.input_request_id,
			),
		).toEqual({
			result_json: '{"kind":"direct","values":["DIRECT-ANSWER",2,true]}',
			result_item_id: null,
		});
		expect(count(db, "conversation_items")).toBe(0);

		const stopped = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_phase2d_direct_input_stop",
			graphVersionId: "snapshot_phase2d_direct_input_stop",
			clientCommandId: "client_phase2d_direct_input_stop_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const stopping = await services.flowRuntimeService.kick({
			flowRunId: stopped.flowRunId,
		});
		expect(stopping.result).toMatchObject({
			kind: "blocked",
			reason: "waiting_input",
		});
		const stoppedRequest = one<{ input_request_id: string }>(
			db,
			`SELECT request.input_request_id FROM input_requests request
			 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
			 JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			 WHERE node.flow_run_id=?`,
			stopped.flowRunId,
		);
		expect(
			await services.executionControlService.cancelFlowRun({
				flowRunId: stopped.flowRunId,
				clientCommandId: "client_phase2d_direct_input_stop",
				requestedBy: { actorId: "actor_captain" },
			}),
		).toMatchObject({ status: "completed" });
		expect(
			(
				await services.flowRuntimeService.kick({
					flowRunId: stopped.flowRunId,
				})
			).result,
		).toMatchObject({
			kind: "terminal",
			status: "cancelled",
		});
		expect(
			await services.executionControlService.answerInputRequest({
				inputRequestId: stoppedRequest.input_request_id,
				answer: { late: true },
				clientCommandId: "client_phase2d_direct_input_late",
				requestedBy: { actorId: "actor_captain" },
			}),
		).toMatchObject({
			status: "failed",
			diagnostics: [expect.objectContaining({ code: "input_request_stale" })],
		});
		assertIntegrity(db);
	});

	it("dispatches real ToolNode success and failure through the registered Tool service", async () => {
		const db = await freshDb("phase2d_direct_tool_owner");
		for (const outcome of ["success", "failure"] as const) {
			const toolId =
				outcome === "success" ? "tool:phase2d.echo" : "tool:phase2d.fail";
			const graph = createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool", {
					tool_name: toolId,
					input: { text: `TOOL-${outcome.toUpperCase()}` },
				})
				.end("end")
				.edge("edge_start_tool", "start", "tool")
				.edge("edge_tool_end", "tool", "end")
				.build();
			const node = graph.nodes.find(
				(candidate) => candidate.graph_node_id === "tool",
			);
			if (!node) throw new Error("ToolNode fixture is missing.");
			node.ability_request = {
				id: `policy_phase2d_tool_${outcome}`,
				profile: "custom",
				tools: { toolIds: { allow: [toolId] } },
			};
			createGraphWithSnapshot(db, {
				graph_id: `graph_phase2d_tool_${outcome}`,
				graph_snapshot_id: `snapshot_phase2d_tool_${outcome}`,
				graph_json: graphSnapshotDocument(
					graphPayloadFixture(graph),
				),
			});
		}
		const adapter = new FakeProviderAdapter({ id: "phase2d-direct-tool" });
		const clock = createDeterministicClock({ now: at(50), step_ms: 1 });
		const services = createAINodeExecutionServices({
			db,
			ids: createDeterministicIdSource("phase2d-direct-tool"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
			extraHandlers: [phase2dEchoTool(), phase2dFailTool()],
		});
		for (const expected of [
			{ suffix: "success", status: "succeeded", outcome: "success" },
			{ suffix: "failure", status: "failed", outcome: "failure" },
		] as const) {
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: `graph_phase2d_tool_${expected.suffix}`,
				graphVersionId: `snapshot_phase2d_tool_${expected.suffix}`,
				clientCommandId: `client_phase2d_tool_${expected.suffix}`,
				requestedBy: { actorId: "actor_captain" },
			});
			expect(
				(
					await services.flowRuntimeService.kick({
						flowRunId: started.flowRunId,
					})
				).result,
			).toMatchObject({ kind: "terminal", status: expected.status });
			const tool = one<{
				tool_invocation_id: string;
				operation_status: string;
				outcome: string;
				direct_node_run_id: string;
			}>(
				db,
				`SELECT tool.tool_invocation_id, operation.operation_status,
					        operation.outcome, tool.direct_node_run_id
					 FROM tool_invocations tool JOIN operations operation
					   ON operation.operation_id=tool.tool_invocation_id
					 JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
					 WHERE node.flow_run_id=?`,
				started.flowRunId,
			);
			expect(tool).toMatchObject({
				operation_status: "finished",
				outcome: expected.outcome,
			});
			expect(
				(
					await readOperationDetailFacts(db, tool.tool_invocation_id, {
						resolveToolKind: (toolId) =>
							services.toolInvocationService.getSpec(toolId)?.kind,
					})
				)?.toolInvocation,
			).toMatchObject({
				tool_kind: "builtin",
				invocation_surface: "tool_node",
				graph_node_id: "tool",
			});
		}
		expect(count(db, "tool_invocations")).toBe(2);
		assertIntegrity(db);
	});

	it("rejects deferred-only Tools from ToolNodes before creating durable Tool or wait facts", async () => {
		const db = await freshDb("phase2d_deferred_tool_node_rejected");
		const clock = createDeterministicClock({ now: at(80), step_ms: 1 });
		const adapter = new FakeProviderAdapter({
			id: "phase2d-deferred-tool-node",
		});
		const services = createAINodeExecutionServices({
			db,
			ids: createDeterministicIdSource("phase2d-deferred-tool-node"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
		});
		for (const toolId of [
			"tool:user.input_request",
			"tool:agent.spawn",
		] as const) {
			const graph = createGraphFixtureBuilder()
				.start("start")
				.toolNode("deferred_tool", {
					tool_name: toolId,
					input:
						toolId === "tool:user.input_request"
							? { prompt: "This must use InputNode." }
							: { prompt: "This must originate from a model." },
				})
				.end("end")
				.edge("edge_start_deferred", "start", "deferred_tool")
				.edge("edge_deferred_end", "deferred_tool", "end")
				.build();
			const deferredNode = graph.nodes.find(
				(candidate) => candidate.graph_node_id === "deferred_tool",
			);
			if (!deferredNode)
				throw new Error("Deferred ToolNode fixture is missing.");
			deferredNode.ability_request = {
				id: `policy_${toolId}`,
				profile: "custom",
				tools: { toolIds: { allow: [toolId] } },
			};
			const suffix = toolId.replaceAll(":", "_").replaceAll(".", "_");
			createGraphWithSnapshot(db, {
				graph_id: `graph_${suffix}`,
				graph_snapshot_id: `snapshot_${suffix}`,
				graph_json: graphSnapshotDocument(
					graphPayloadFixture(graph),
				),
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: `graph_${suffix}`,
				graphVersionId: `snapshot_${suffix}`,
				clientCommandId: `client_${suffix}`,
				requestedBy: { actorId: "actor_captain" },
			});
			expect(
				(
					await services.flowRuntimeService.kick({
						flowRunId: started.flowRunId,
					})
				).result,
			).toMatchObject({ kind: "terminal", status: "failed" });
			expect(
				one<{ error_json: string }>(
					db,
					`SELECT error_json FROM node_runs
					 WHERE flow_run_id=? AND graph_node_id='deferred_tool'`,
					started.flowRunId,
				).error_json,
			).toContain("tool_node_deferred_completion_unsupported");
			expect(
				one<{ total: number }>(
					db,
					`SELECT COUNT(*) AS total FROM tool_invocations tool
					 JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
					 WHERE node.flow_run_id=?`,
					started.flowRunId,
				).total,
			).toBe(0);
			expect(
				one<{ total: number }>(
					db,
					`SELECT COUNT(*) AS total FROM input_requests request
					 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
					 JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
					 WHERE node.flow_run_id=?`,
					started.flowRunId,
				).total,
			).toBe(0);
		}
		expect(count(db, "agent_spawns")).toBe(0);
		assertIntegrity(db);
	});
});

function nestedArray(depth: number): unknown {
	let value: unknown = null;
	for (let index = 0; index < depth; index += 1) value = [value];
	return value;
}

function inputAnswerDurableStructure(
	db: SessionDbHandle,
): Readonly<Record<string, unknown[]>> {
	const tables = [
		"commands",
		"input_requests",
		"tool_invocations",
		"operations",
		"conversation_items",
		"turns",
		"node_runs",
		"flow_runs",
		"events",
	] as const;
	return Object.fromEntries(
		tables.map((table) => [
			table,
			db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
		]),
	);
}
