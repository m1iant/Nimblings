import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { createInMemoryFlowRunModelCancellationRegistry } from "../../../../../execution";
import {
	buildToolNodeInput,
} from "../../../../../execution/flowRuns/nodes/nodeRuntimeValues";
import type { IncomingResult } from "../../../../../graph";
import type { GraphNode } from "../../../../../graph";
import type { GuardRunner } from "../../../../../guards";
import {
	completeNodeWithoutResult,
	createNodeRun,
	recoverSessionStartup,
	prepareSessionRuntimeStartup,
	startFlowRun,
	startNodeRun,
} from "../../../../../storage";
import {
	type ToolCancellationToken,
	type ToolHandler,
	createFileSystemToolHandlers,
} from "../../../../../tools";
import {
	createCurrentTestFlowServices,
	createEchoToolHandler,
	createFailingToolHandler,
	createMutatingToolHandler,
	createStrictEchoToolHandler,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	readActiveOperations,
	readFreshFlow,
	readGuardChecks,
	readGuardPolicyDecisions,
	readNodeResults,
	readNodeRunRows,
	readToolInvocations,
} from "../../../../support/harnesses/flowReaders";

import { createTestPhaseLog } from "../../../../support/common/testPhaseLog";

const childPhases = vi.hoisted(() => ({ record: undefined as undefined | ((phase: string, detail?: unknown) => void) }));
vi.mock("node:child_process", async importOriginal => {
 const actual = await importOriginal<typeof import("node:child_process")>();
 return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
  const child = actual.spawn(...args);
  const record = childPhases.record;
  record?.("child-spawn-return", { child_pid: child.pid, executable: args[0] });
  child.once("spawn", () => record?.("child-spawned", { child_pid: child.pid }));
  child.once("exit", (code, signal) => record?.("child-exit", { child_pid: child.pid, code, signal }));
  child.once("close", (code, signal) => record?.("child-close", { child_pid: child.pid, code, signal }));
  return child;
 } };
});

/** Renders a ToolNode input_template through the production entry point; these templates never render to JSON text, so the input is the rendered string. */
function renderThroughToolNode(template: string, incoming: IncomingResult[]): unknown {
	const node: Extract<GraphNode, { kind: "ToolNode" }> = {
		graph_node_id: "consumer",
		kind: "ToolNode",
		config: { tool_name: "tool:test.echo", input_template: template },
	};
	const built = buildToolNodeInput(node, incoming);
	expect(built.ok).toBe(true);
	return built.ok ? built.input : undefined;
}

describe("ToolNode template value preservation", () => {
	it.each(["raw", "json"])(
		"keeps replacement metacharacters literal in %s values",
		(format) => {
			const value =
				"quotes: \"double\" and 'single'\nbackslashes: \\ and \\\\\ndollars: $$ $& $` $'";
			const incoming: IncomingResult[] = [
				{
					sourceNodeId: "producer",
					edgeId: "edge_producer",
					nodeResultId: "result_producer",
					sourceNodeKind: "TypeScriptNode", value: { kind: "text", text: value },
					resultText: value,
				},
			];
			const token = format === "json" ? "{{json:producer}}" : "{{producer}}";
			const expected = format === "json" ? JSON.stringify(value) : value;
			expect(
				renderThroughToolNode(`before ${token} after ${token}`, incoming),
			).toBe(`before ${expected} after ${expected}`);
		},
	);

	it("does not expand inserted same-key or later-input placeholders", () => {
		const value =
			"{{input}} {{payload}} {{json:payload}} {{producer}} {{other}} {{json:Other-2}}";
		const incoming: IncomingResult[] = [
			{
				sourceNodeId: "producer",
				inputName: "payload",
				edgeId: "first",
				nodeResultId: "first_result",
				sourceNodeKind: "TypeScriptNode", value: { kind: "text", text: value },
				resultText: value,
			},
			{
				sourceNodeId: "Other-2",
				inputName: "other",
				edgeId: "second",
				nodeResultId: "second_result",
				sourceNodeKind: "TypeScriptNode", value: { kind: "text", text: "second value" },
				resultText: "second value",
			},
		];
		expect(
			renderThroughToolNode(
				"{{json:payload}}|{{producer}}|{{input}}|{{json:Other-2}}|{{other}}",
				incoming,
			),
		).toBe(
			`${JSON.stringify(value)}|${value}|${value}|"second value"|second value`,
		);
	});

	it("preserves first aliases, reserved input, missing keys and empty incoming text", () => {
		const incoming: [IncomingResult, IncomingResult, IncomingResult] = [
			{
				sourceNodeId: "source_a",
				inputName: "shared",
				edgeId: "first",
				nodeResultId: "first_result",
				sourceNodeKind: "TypeScriptNode", value: { kind: "text", text: "first" },
				resultText: "first",
			},
			{
				sourceNodeId: "shared",
				inputName: "source_a",
				edgeId: "second",
				nodeResultId: "second_result",
				sourceNodeKind: "TypeScriptNode", value: { kind: "text", text: "second" },
				resultText: "second",
			},
			{
				sourceNodeId: "source_c",
				inputName: "input",
				edgeId: "third",
				nodeResultId: "third_result",
				sourceNodeKind: "TypeScriptNode", value: { kind: "text", text: "third" },
				resultText: "third",
			},
		];
		expect(
			renderThroughToolNode(
				"{{input}}|{{shared}}|{{json:source_a}}|{{source_c}}|{{missing}}|{{json:missing}}",
				incoming,
			),
		).toBe('first|first|"first"|third|{{missing}}|{{json:missing}}');
		expect(
			renderThroughToolNode("<{{input}}><{{json:input}}>{{missing}}", []),
		).toBe('<><"">{{missing}}');
		expect(
			renderThroughToolNode("{{source_a}}", [
				{ ...incoming[0], resultText: "" },
				incoming[1],
			]),
		).toBe("");
	});

	it("keeps explicit input precedence and only parses object or array templates", () => {
		const node: Extract<GraphNode, { kind: "ToolNode" }> = {
			graph_node_id: "consumer",
			kind: "ToolNode",

			config: { tool_name: "tool:test.echo", input_template: "{invalid" },
		};
		for (const value of [null, false, 0, "", { text: "fixed" }, ["fixed"]]) {
			expect(
				buildToolNodeInput(
					{ ...node, config: { ...node.config, input: value } },
					[],
				),
			).toEqual({ ok: true, input: value });
		}
		for (const [template, expected] of [
			[' {"text":"value"} ', { text: "value" }],
			[' ["value"] ', ["value"]],
			[' "value" ', ' "value" '],
			[" 0 ", " 0 "],
			["false", "false"],
			["null", "null"],
			[" ", " "],
		] as const) {
			expect(
				buildToolNodeInput(
					{ ...node, config: { ...node.config, input_template: template } },
					[],
				),
			).toEqual({ ok: true, input: expected });
		}
		expect(buildToolNodeInput(node, [])).toMatchObject({
			ok: false,
			diagnostic: { code: "TOOL_NODE_TEMPLATE_JSON_INVALID" },
		});
	});
});

describe("flow deterministic runtime slice: ToolNode runtime", () => {
	it("commits a passing ToolNode OutputGuard with its one accepted NodeResult", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_output_guard_pass",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_echo", {
					tool_name: "tool:test.echo",
					input: { text: "allowed" },
					output_guard: enumOutputGuard(["allowed"]),
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_echo")
				.edge("e_tool_end", "tool_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:30.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("tool-output-guard-pass"),
			now: () => clock.tick(),
			extraHandlers: [createEchoToolHandler()],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_output_guard_pass",
			clientCommandId: "client_tool_output_guard_pass",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(readToolInvocations(db, started.flowRunId)).toHaveLength(1);
		expect(readGuardChecks(db, started.flowRunId)).toMatchObject([
			{
				graph_node_id: "tool_echo",
				guard_id: "output_guard",
				outcome: "passed",
			},
		]);
		expect(
			readNodeResults(db, started.flowRunId).filter(
				(row) => row.graph_node_id === "tool_echo",
			),
		).toMatchObject([{ value_kind: "json", value: { text: "allowed" } }]);
	});

	it("fails a successful ToolNode when OutputGuard rejects without publishing the candidate", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_output_guard_reject",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_echo", {
					tool_name: "tool:test.echo",
					input: { text: "forbidden" },
					output_guard: enumOutputGuard(["allowed"]),
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_echo")
				.edge("e_tool_end", "tool_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:31.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("tool-output-guard-reject"),
			now: () => clock.tick(),
			extraHandlers: [createEchoToolHandler()],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_output_guard_reject",
			clientCommandId: "client_tool_output_guard_reject",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(readToolInvocations(db, started.flowRunId)).toHaveLength(1);
		expect(readToolInvocations(db, started.flowRunId)).toMatchObject([
			{ operation_status: "finished", outcome: "success" },
		]);
		expect(
			parseStoredJson(
				readToolInvocations(db, started.flowRunId)[0]?.result_json ?? null,
			),
		).toEqual({ text: "forbidden" });
		const guards = readGuardChecks(db, started.flowRunId);
		expect(guards).toHaveLength(1);
		expect(guards[0]).toMatchObject({
			graph_node_id: "tool_echo",
			guard_id: "output_guard",
			outcome: "failed",
		});
		expect(parseStoredJson(guards[0]?.result_json ?? null)).toMatchObject({
			ok: false,
			reason: "Expected one of allowed.",
			expected: ["allowed"],
			repair: { selected: false, kind: "fail_node" },
		});
		expect(
			readNodeResults(db, started.flowRunId).filter(
				(row) => row.graph_node_id === "tool_echo",
			),
		).toEqual([]);
		expect(
			readNodeRunRows(db, started.flowRunId).filter(
				(row) => row.graph_node_id === "tool_echo",
			),
		).toMatchObject([{ attempt: 1, status: "failed" }]);
	});

	it("fails closed when a malformed ToolNode OutputGuard checker throws without spending repair budget", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_output_guard_malformed",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_echo", {
					tool_name: "tool:test.echo",
					input: { text: "candidate" },
					output_guard: enumOutputGuard(["candidate"]),
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_echo")
				.edge("e_tool_end", "tool_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:32.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("tool-output-guard-malformed"),
			now: () => clock.tick(),
			guard: createMalformedCheckerGuardRunner(),
			runtimeLimits: { maxRepairAttemptsPerNode: 1 },
			extraHandlers: [createEchoToolHandler()],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_output_guard_malformed",
			clientCommandId: "client_tool_output_guard_malformed",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(readToolInvocations(db, started.flowRunId)).toMatchObject([
			{ operation_status: "finished", outcome: "success" },
		]);
		expect(readGuardChecks(db, started.flowRunId)).toEqual([]);
		const failedNodes = readNodeRunRows(db, started.flowRunId).filter(
			(row) => row.graph_node_id === "tool_echo",
		);
		expect(failedNodes).toHaveLength(1);
		expect(failedNodes[0]).toMatchObject({ attempt: 1, status: "failed" });
		expect(parseStoredJson(failedNodes[0]?.error_json ?? null)).toMatchObject({
			name: "SyntaxError",
			message: "malformed OutputGuard checker",
			guard_id: "output_guard",
			graph_node_id: "tool_echo",
			node_run_id: failedNodes[0]?.node_run_id,
		});
		expect(
			db.sqlite
				.prepare(`
				SELECT cause.subject_id AS node_run_id, cause.payload_json
				FROM events terminal JOIN events cause
				  ON cause.event_seq=terminal.caused_by_event_seq
				WHERE terminal.event_type='flow_run.terminal' AND terminal.subject_id=?
				  AND cause.event_type='node_run.terminal'
			`)
				.all(started.flowRunId),
		).toMatchObject([{ node_run_id: failedNodes[0]?.node_run_id }]);
		expect(readFreshFlow(db, started.flowRunId)).toMatchObject({
			status: "failed",

		});
		expect(readNodeResults(db, started.flowRunId)).toEqual([]);
		expect(readActiveOperations(db, started.flowRunId)).toEqual([]);
	});

	it("reopens after one successful Tool Operation and applies OutputGuard without executing the Tool again", async () => {
		let db = await openTempSessionDb();
		const graphVersionId = "graph_version_tool_node_output_guard_reopen";
		await persistCompiledGraph(
			db,
			graphVersionId,
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_echo", {
					tool_name: "tool:test.durable_summary",
					input: { text: "allowed" },
					output_guard: enumOutputGuard(["Durable summary."]),
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_echo")
				.edge("e_tool_end", "tool_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:33.000Z",
			step_ms: 1,
		});
		prepareSessionRuntimeStartup(db, clock.tick());
		let executions = 0;
		const initial = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("tool-output-guard-reopen-initial"),
			now: () => clock.tick(),
			extraHandlers: [createDurableSummaryToolHandler(() => executions += 1)],
		});
		const started = await initial.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "client_tool_output_guard_reopen",
			requestedBy: { actorId: "actor_captain" },
		});
		startFlowRun(db, started.flowRunId, clock.tick());
		createNodeRun(db, {
			node_run_id: "node_tool_output_guard_reopen_start",
			flow_run_id: started.flowRunId,
			graph_node_id: "start",
			status: "ready",
			created_at: clock.tick(),
		});
		startNodeRun(db, "node_tool_output_guard_reopen_start", clock.tick());
		completeNodeWithoutResult(
			db,
			"node_tool_output_guard_reopen_start",
			clock.tick(),
		);
		createNodeRun(db, {
			node_run_id: "node_tool_output_guard_reopen_tool",
			flow_run_id: started.flowRunId,
			graph_node_id: "tool_echo",
			status: "ready",
			created_at: clock.tick(),
		});
		startNodeRun(db, "node_tool_output_guard_reopen_tool", clock.tick());
		const external = await initial.toolInvocationService.execute({
			tool_id: "tool:test.durable_summary",
			input: { text: "allowed" },
			surface: "tool_node",
			provenance: {
				session_id: db.session.session_id,
				actor_id: "flow_runtime",
				flow_run_id: started.flowRunId,
				node_run_id: "node_tool_output_guard_reopen_tool",
				graph_version_id: graphVersionId,
				graph_node_id: "tool_echo",
			},
			effectivePolicy: createCaptainEffectivePolicy(),
		});
		expect(external.result.ok).toBe(true);
		expect(executions).toBe(1);
		expect(readToolInvocations(db, started.flowRunId)).toHaveLength(1);
		expect(readGuardChecks(db, started.flowRunId)).toEqual([]);
		expect(readNodeResults(db, started.flowRunId)).toEqual([]);

		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db, clock.tick());
		const recovery = recoverSessionStartup({ db, now: () => clock.tick() });
		expect(recovery.crashedOperationIds).toEqual([]);
		expect(recovery.interruptedNodeRunIds).toEqual([]);
		expect(recovery.flowRunIds).toEqual([]);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "paused" });
		const reopened = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("tool-output-guard-reopen-resume"),
			now: () => clock.tick(),
			extraHandlers: [createDurableSummaryToolHandler(() => executions += 1)],
		});
		expect(await reopened.executionControlService.resumeFlowRun({ flowRunId: started.flowRunId,
			clientCommandId: "continue_tool_output_guard", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
		const drained = await reopened.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(executions).toBe(1);
		expect(readToolInvocations(db, started.flowRunId)).toHaveLength(1);
		expect(readGuardChecks(db, started.flowRunId)).toMatchObject([
			{ graph_node_id: "tool_echo", guard_id: "output_guard", outcome: "passed" },
		]);
		expect(
			readNodeResults(db, started.flowRunId).filter(
				(row) => row.graph_node_id === "tool_echo",
			),
		).toMatchObject([{ value_kind: "json", value: { text: "Durable summary." } }]);
	});

	it("executes ToolNode through ToolInvocationService and records tool_summary", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_echo", {
					label: "Echo Tool",
					tool_name: "tool:test.echo",
					input: { text: "hello from ToolNode" },
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_echo")
				.edge("e_tool_end", "tool_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:40.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [createEchoToolHandler()],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node",
			clientCommandId: "client_command_tool_node",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		const nodeResult = readNodeResults(db, started.flowRunId).find(
			(row) => row.graph_node_id === "tool_echo",
		);
		expect(nodeResult).toMatchObject({
			graph_node_id: "tool_echo",
			value_kind: "json", value: { text: "hello from ToolNode" },
		});
		const invocations = readToolInvocations(db, started.flowRunId);
		expect(invocations).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.echo",
				graph_node_id: "tool_echo",
				operation_status: "finished",
				outcome: "success",
				direct_input_json: JSON.stringify({ text: "hello from ToolNode" }),
			}),
		]);
		expect(invocations[0]?.direct_node_run_id).toBe(nodeResult?.node_run_id);
	});

	it("renders ToolNode input_template from upstream Handoff Text", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_template",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", {
					context_mode: "fresh",
					label: "Produce target",
					initial_prompt: "Return deployment target.",
				})
				.toolNode("tool_echo", {
					label: "Echo Tool",
					tool_name: "tool:test.echo",
					input_template: "Deploy {{producer}} now.",
				})
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("e_producer_tool", "producer", "tool_echo")
				.edge("e_tool_end", "tool_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:45.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-template-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			modelCompletion: () => "staging",
			extraHandlers: [createEchoToolHandler()],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_template",
			clientCommandId: "client_command_tool_node_template",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(
			readToolInvocations(db, started.flowRunId).filter(
				(row) => row.direct_node_run_id !== null,
			),
		).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.echo",
				graph_node_id: "tool_echo",
				direct_input_json: JSON.stringify("Deploy staging now."),
				operation_status: "finished",
				outcome: "success",
			}),
		]);
		expect(
			readNodeResults(db, started.flowRunId).find(
				(row) => row.graph_node_id === "tool_echo",
			),
		).toMatchObject({
			value_kind: "json", value: { text: "Deploy staging now." },
		});
	});

	it("keeps ToolNode templates on raw Handoff Text after incoming_contract typed enum validation", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_typed_view_boundary",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", {
					context_mode: "fresh",
					label: "Produce target",
					initial_prompt: "Return deployment target.",
				})
				.toolNode("tool_echo", {
					label: "Echo Tool",
					tool_name: "tool:test.echo",
					incoming_contract: {
						kind: "enum",
						values: ["ship"],
					},
					input_template: "Deploy {{producer}} now.",
				})
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("e_producer_tool", "producer", "tool_echo")
				.edge("e_tool_end", "tool_echo", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:46.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-typed-view-boundary");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			modelCompletion: () => " SHIP ",
			extraHandlers: [createEchoToolHandler()],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_typed_view_boundary",
			clientCommandId: "client_command_tool_node_typed_view_boundary",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		const guardChecks = readGuardChecks(db, started.flowRunId);
		expect(
			guardChecks.map((row) => ({
				...row,
				result: parseStoredJson(row.result_json),
			})),
		).toMatchObject([
			{
				guard_id: "incoming_contract",
				outcome: "passed",
				result: {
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
			readToolInvocations(db, started.flowRunId).filter(
				(row) => row.direct_node_run_id !== null,
			),
		).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.echo",
				graph_node_id: "tool_echo",
				direct_input_json: JSON.stringify("Deploy  SHIP  now."),
				operation_status: "finished",
				outcome: "success",
			}),
		]);
	});

	it("renders ToolNode input_template JSON for object-schema tools", async () => {
		const db = await openTempSessionDb();
		writeFileSync(
			join(db.session.project_root, "notes.txt"),
			"alpha\nbeta\n",
			"utf8",
		);
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_template_json",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", {
					context_mode: "fresh",
					label: "Produce file path",
					initial_prompt: "Return file path.",
				})
				.toolNode("tool_file_read", {
					label: "Read File",
					tool_name: "tool:file.read",
					input_template: '{"path":{{json:producer}}}',
				})
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("e_producer_tool", "producer", "tool_file_read")
				.edge("e_tool_end", "tool_file_read", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:47.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-json-template-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			modelCompletion: () => "notes.txt",
			extraHandlers: createFileSystemToolHandlers({
				defaultCwd: db.session.project_root,
			}),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_template_json",
			clientCommandId: "client_command_tool_node_template_json",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(
			readToolInvocations(db, started.flowRunId).filter(
				(row) => row.direct_node_run_id !== null,
			),
		).toEqual([
			expect.objectContaining({
				tool_id: "tool:file.read",
				graph_node_id: "tool_file_read",
				direct_input_json: JSON.stringify({ path: "notes.txt" }),
				operation_status: "finished",
				outcome: "success",
			}),
		]);
		expect(
			readNodeResults(db, started.flowRunId).find(
				(row) => row.graph_node_id === "tool_file_read",
			),
		).toMatchObject({
			value_kind: "json", value: { text: "alpha\nbeta\n" },
		});
	});

	it("preserves literal file contents through named read-to-write ToolNode templates", async () => {
		const db = await openTempSessionDb();
  const log = createTestPhaseLog("tool-node-literal-copy");
  let eventSeq = 0;
  const record = (phase: string, detail?: unknown) => {
   try {
    const rows = db.sqlite.prepare("SELECT event_seq,event_type,subject_id,payload_json FROM events WHERE event_seq>? AND event_type IN ('node_run.running','node_run.terminal') ORDER BY event_seq").all(eventSeq) as Array<{ event_seq: number }>;
    for (const row of rows) { log("node-event", row); eventSeq = row.event_seq; }
   } catch (error) { log("node-events-unavailable", String(error)); }
   log(phase, detail);
  };
  childPhases.record = record;
  try {
		const content = [
			"quotes: \"double\" and 'single'; backslashes: \\ \\\\",
			"dollars: $$ $& $` $'",
			"placeholders: {{input}} {{payload}} {{json:payload}} {{read_payload}} {{destination}} {{json:destination}}",
			"",
		].join("\n");
		writeFileSync(join(db.session.project_root, "source.txt"), content, "utf8");
		writeFileSync(
			join(db.session.project_root, "destination.txt"),
			"copy.txt",
			"utf8",
		);
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_literal_file_copy",
			createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("fork", { code: 'return JSON.stringify({payload: "", destination: ""});' })
				.toolNode("read_payload", {
					tool_name: "tool:file.read",
					input: { path: "source.txt" },
				})
				.toolNode("read_destination", {
					tool_name: "tool:file.read",
					input: { path: "destination.txt" },
				})
				.typeScriptNode("collect", { code: 'return JSON.stringify({path: ctx.inputs.destination.text, content: ctx.inputs.payload.text});' })
				.toolNode("write_copy", {
					tool_name: "tool:file.write",
					input_template:
						'{{input}}',
				})
				.end("end")
				.edge("c_start_fork", "start", "fork")
				.edge("c_start_payload", "fork", "read_payload")
				.edge("c_start_destination", "fork", "read_destination")
				.edge("d_payload_copy", "read_payload", "collect", { input_name: "payload" })
				.edge("d_destination_copy", "read_destination", "collect", { input_name: "destination" })
				.edge("collect_write", "collect", "write_copy")
				.edge("c_copy_end", "write_copy", "end")
				.build(),
			{},
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:48.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("tool-literal-file-copy"),
			now: () => clock.tick(),
			afterFlowExecutionStart: boundary => { record("execution-start", boundary); },
   extraHandlers: createFileSystemToolHandlers({ defaultCwd: db.session.project_root }).map(handler => ({
    ...handler,
    async execute(...args: Parameters<typeof handler.execute>) {
     record("file-tool-enter", { tool: handler.spec.tool_id });
     try { return await handler.execute(...args); }
     finally { record("file-tool-return", { tool: handler.spec.tool_id }); }
    },
   })),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_literal_file_copy",
			clientCommandId: "client_tool_node_literal_file_copy",
			requestedBy: { actorId: "actor_captain" },
		});
		record("drain-enter", { flow_run_id: started.flowRunId });
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		record("drain-return", drained);
		const nodeRuns = readNodeRunRows(db, started.flowRunId);
		expect(
			drained.terminalStatus,
			JSON.stringify(nodeRuns.map((row) => row.error_json)),
		).toBe("succeeded");
		expect(readFileSync(join(db.session.project_root, "copy.txt"))).toEqual(
			Buffer.from(content),
		);
		expect(readFileSync(join(db.session.project_root, "source.txt"))).toEqual(
			Buffer.from(content),
		);
		const results = readNodeResults(db, started.flowRunId);
		expect(
			results.find((row) => row.graph_node_id === "read_payload"),
		).toMatchObject({ value_kind: "json", value: { text: content } });
		expect(
			results.find((row) => row.graph_node_id === "read_destination"),
		).toMatchObject({ value_kind: "json", value: { text: "copy.txt" } });
		const invocations = readToolInvocations(db, started.flowRunId);
		expect(invocations).toHaveLength(3);
		for (const invocation of invocations) {
			expect(invocation).toMatchObject({
				operation_status: "finished",
				outcome: "success",
				source_model_call_id: null,
			});
			expect(invocation.direct_node_run_id).toBe(
				results.find((row) => row.graph_node_id === invocation.graph_node_id)
					?.node_run_id,
			);
		}
		const writeInvocation = invocations.find(
			(row) => row.graph_node_id === "write_copy",
		);
		expect(writeInvocation?.tool_id).toBe("tool:file.write");
		expect(parseStoredJson(writeInvocation?.direct_input_json ?? null)).toEqual(
			{ path: "copy.txt", content },
		);
		expect(
			db.sqlite.prepare("SELECT count(*) AS count FROM model_calls").get(),
		).toEqual({ count: 0 });
		expect(readActiveOperations(db, started.flowRunId)).toEqual([]);
  } finally { record("test-finish"); childPhases.record = undefined; }
	});

	it("fails ToolNode NodeRun when the tool result is a business failure", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_failure",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_fail", {
					label: "Failing Tool",
					tool_name: "tool:test.fail",
					input: { text: "bad input" },
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_fail")
				.edge("e_tool_end", "tool_fail", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:50.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-failure-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [createFailingToolHandler()],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_failure",
			clientCommandId: "client_command_tool_node_failure",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(readNodeResults(db, started.flowRunId)).toEqual([]);
		const failedRun = readNodeRunRows(db, started.flowRunId).find(
			(row) => row.graph_node_id === "tool_fail",
		);
		expect({
			...failedRun,
			error: parseStoredJson(failedRun?.error_json ?? null),
		}).toMatchObject({
			status: "failed",
			error: expect.objectContaining({ code: "test_tool_failed" }),
		});
		expect(readToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.fail",
				graph_node_id: "tool_fail",
				operation_status: "finished",
				outcome: "failure",
			}),
		]);
	});

	it("fails ToolNode NodeRun when tool input fails schema validation", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_schema_invalid",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_strict_echo", {
					label: "Strict Echo",
					tool_name: "tool:test.strict_echo",
					input: { text: 42 },
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_strict_echo")
				.edge("e_tool_end", "tool_strict_echo", "end")
				.build(),
		);
		let executed = false;
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:53.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-schema-invalid-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [
				createStrictEchoToolHandler(() => {
					executed = true;
				}),
			],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_schema_invalid",
			clientCommandId: "client_command_tool_node_schema_invalid",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(executed).toBe(false);
		expect(readNodeResults(db, started.flowRunId)).toEqual([]);
		const failedRun = readNodeRunRows(db, started.flowRunId).find(
			(row) => row.graph_node_id === "tool_strict_echo",
		);
		expect({
			...failedRun,
			error: parseStoredJson(failedRun?.error_json ?? null),
		}).toMatchObject({
			status: "failed",
			error: expect.objectContaining({ code: "tool_input_schema_invalid" }),
		});
		expect(readToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.strict_echo",
				graph_node_id: "tool_strict_echo",
				operation_status: "finished",
				outcome: "invalid",
			}),
		]);
	});

	it("cancels an in-flight ToolNode handler on FlowRun cancel", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_cancel",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_cancel", {
					label: "Cancellable Tool",
					tool_name: "tool:test.abortable_tool_node",
					input: { text: "wait for cancellation" },
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_cancel")
				.edge("e_tool_end", "tool_cancel", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:54.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-cancel-flow");
		const cancellationRegistry = createInMemoryFlowRunModelCancellationRegistry();
		const handler = createAbortableToolNodeHandler();
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			modelCancellationRegistry: cancellationRegistry,
			extraHandlers: [handler.handler],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_cancel",
			clientCommandId: "client_command_tool_node_cancel_start",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node_cancel",
				turnId: "turn_captain",
			},
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await handler.started.promise;

		const cancelled = await services.executionControlService.cancelFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_command_tool_node_cancel",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node_cancel",
				turnId: "turn_cancel",
			},
		});
		const reason = await handler.aborted.promise;
		await running;

		expect(cancelled).toMatchObject({
			status: "completed",
			targetStatus: "cancelled",
		});
		expect(reason).toBe("cancelled");
		expect(cancellationRegistry.activeCount()).toBe(0);
		expect(readFreshFlow(db, started.flowRunId)).toMatchObject({
			status: "cancelled",
			terminal_at: expect.any(String),
		});
		expect(
			readNodeRunRows(db, started.flowRunId).find(
				(row) => row.graph_node_id === "tool_cancel",
			),
		).toMatchObject({ status: "cancelled" });
		expect(readNodeResults(db, started.flowRunId)).toEqual([]);
		expect(readToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.abortable_tool_node",
				graph_node_id: "tool_cancel",
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
	});

	it("suppresses late successful ToolNode results after FlowRun cancel", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_late_success",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_late_success", {
					label: "Late Success Tool",
					tool_name: "tool:test.late_success_tool_node",
					input: { text: "ignore cancellation" },
					output_guard: enumOutputGuard(["late success"]),
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_late_success")
				.edge("e_tool_end", "tool_late_success", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:54.500Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-late-success-flow");
		const cancellationRegistry = createInMemoryFlowRunModelCancellationRegistry();
		const handler = createLateSuccessToolNodeHandler();
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			modelCancellationRegistry: cancellationRegistry,
			extraHandlers: [handler.handler],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_late_success",
			clientCommandId: "client_command_tool_node_late_success_start",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node_late_success",
				turnId: "turn_captain",
			},
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await handler.started.promise;

		const cancelled = await services.executionControlService.cancelFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_command_tool_node_late_success_cancel",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node_late_success",
				turnId: "turn_cancel",
			},
		});
		handler.release.resolve();
		await running;

		expect(cancelled).toMatchObject({
			status: "completed",
			targetStatus: "cancelled",
		});
		expect(cancellationRegistry.activeCount()).toBe(0);
		expect(readFreshFlow(db, started.flowRunId)).toMatchObject({
			status: "cancelled",
			terminal_at: expect.any(String),
		});
		expect(
			readNodeRunRows(db, started.flowRunId).find(
				(row) => row.graph_node_id === "tool_late_success",
			),
		).toMatchObject({ status: "cancelled" });
		expect(readNodeResults(db, started.flowRunId)).toEqual([]);
		expect(readGuardChecks(db, started.flowRunId)).toEqual([]);
		expect(readToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.late_success_tool_node",
				graph_node_id: "tool_late_success",
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
	});

	it("detaches a never-settling ToolNode on cancel and drains a later Flow", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_tool_node_never_settles";
		await persistCompiledGraph(
			db,
			graphVersionId,
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_never_settles", {
					label: "Never-settling Tool",
					tool_name: "tool:test.never_settling_tool_node",
					input: { text: "first call never settles" },
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_never_settles")
				.edge("e_tool_end", "tool_never_settles", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:54.750Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-never-settles-flow");
		const cancellationRegistry = createInMemoryFlowRunModelCancellationRegistry();
		const handler = createNeverSettlingThenSuccessToolNodeHandler();
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			modelCancellationRegistry: cancellationRegistry,
			extraHandlers: [handler.handler],
		});

		const first = await services.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "client_command_tool_node_never_start",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.flowRuntimeService.kick({
			flowRunId: first.flowRunId,
		});
		await handler.started.promise;

		await services.executionControlService.cancelFlowRun({
			flowRunId: first.flowRunId,
			clientCommandId: "client_command_tool_node_never_cancel",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(await handler.aborted.promise).toBe("cancelled");
		await settleWithin(running, "cancelled never-settling ToolNode kick");

		expect(
			cancellationRegistry.activeCount({ flowRunId: first.flowRunId }),
		).toBe(0);
		expect(readActiveOperations(db, first.flowRunId)).toEqual([]);
		expect(readFreshFlow(db, first.flowRunId)).toMatchObject({
			status: "cancelled",
			terminal_at: expect.any(String),
		});
		expect(readNodeResults(db, first.flowRunId)).toEqual([]);
		expect(readToolInvocations(db, first.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.never_settling_tool_node",
				graph_node_id: "tool_never_settles",
				outcome: "cancelled",
				operation_status: "finished",
			}),
		]);
		await expect(
			settleWithin(
				services.drainSchedulerUntilIdle({ flowRunId: first.flowRunId }),
				"cancelled never-settling ToolNode drainer",
			),
		).resolves.toMatchObject({ terminalStatus: "cancelled" });

		const second = await services.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "client_command_tool_node_after_never",
			requestedBy: { actorId: "actor_captain" },
		});
		await expect(
			services.drainSchedulerUntilIdle({ flowRunId: second.flowRunId }),
		).resolves.toMatchObject({ terminalStatus: "succeeded" });
		expect(handler.callCount).toBe(2);
		expect(readNodeResults(db, second.flowRunId)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ graph_node_id: "tool_never_settles" }),
			]),
		);
	});

	it("denies ToolNode execution when Effective Ability Policy rejects the tool", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_tool_node_policy_denied",
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool_mutating", {
					label: "Mutating Tool",
					tool_name: "tool:test.mutate",
					input: { text: "should not execute" },
					ability_request: {
						id: "policy_deny_mutating_toolnode",
						profile: "custom",
						tools: { mutating: "deny" },
					},
					output_guard: enumOutputGuard(["Mutated."]),
				})
				.end("end")
				.edge("e_start_tool", "start", "tool_mutating")
				.edge("e_tool_end", "tool_mutating", "end")
				.build(),
		);
		let executed = false;
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:55.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("tool-node-denied-flow");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [
				createMutatingToolHandler(() => {
					executed = true;
				}),
			],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_tool_node_policy_denied",
			clientCommandId: "client_command_tool_node_policy_denied",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_tool_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(executed).toBe(false);
		expect(readToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.mutate",
				graph_node_id: "tool_mutating",
				operation_status: "finished",
				outcome: "denied",
			}),
		]);
		expect(
			readGuardPolicyDecisions(db, started.flowRunId).map(
				(row) => row.reason_code,
			),
		).toContain("tool_denied");
		expect(readGuardChecks(db, started.flowRunId)).toEqual([]);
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

function createDurableSummaryToolHandler(onExecute: () => void): ToolHandler {
	return {
		spec: {
			tool_id: "tool:test.durable_summary",
			display_name: "Durable summary",
			description: "Returns one summary that round-trips through persistence.",
			input_schema: { type: "object", additionalProperties: true },
			kind: "builtin",
		},
		execute() {
			onExecute();
			return { ok: true, summary: "Durable summary." };
		},
	};
}

function parseStoredJson(value: string | null): unknown {
	return value === null ? undefined : JSON.parse(value);
}

function createAbortableToolNodeHandler(): {
	handler: ToolHandler;
	started: Deferred<void>;
	aborted: Deferred<string>;
} {
	const started = deferred<void>();
	const aborted = deferred<string>();
	return {
		started,
		aborted,
		handler: {
			spec: {
				tool_id: "tool:test.abortable_tool_node",
				display_name: "Abortable ToolNode",
				description: "Waits until the Flow NodeRun cancellation token aborts.",
				input_schema: { type: "object", additionalProperties: true },
				kind: "builtin",
				mutating: true,
				spec_hash: "abortable_tool_node_v1",
				source: { component: "tools", ref: "test.abortable_tool_node" },
			},
			async execute(ignoredInput, context) {
				started.resolve();
				const reason = await waitForToolAbort(context.cancellation);
				aborted.resolve(reason);
				return {
					ok: false,
					summary:
						reason === "interrupted"
							? "ToolNode interrupted."
							: "ToolNode cancelled.",
					error: {
						code:
							reason === "interrupted" ? "tool_interrupted" : "tool_cancelled",
						message:
							reason === "interrupted"
								? "ToolNode interrupted."
								: "ToolNode cancelled.",
						retryable: false,
					},
				};
			},
		},
	};
}

function createLateSuccessToolNodeHandler(): {
	handler: ToolHandler;
	started: Deferred<void>;
	release: Deferred<void>;
} {
	const started = deferred<void>();
	const release = deferred<void>();
	return {
		started,
		release,
		handler: {
			spec: {
				tool_id: "tool:test.late_success_tool_node",
				display_name: "Late Success ToolNode",
				description: "Ignores cancellation and succeeds after test release.",
				input_schema: { type: "object", additionalProperties: true },
				kind: "builtin",
				mutating: true,
				spec_hash: "late_success_tool_node_v1",
				source: { component: "tools", ref: "test.late_success_tool_node" },
			},
			async execute() {
				started.resolve();
				await release.promise;
				return {
					ok: true,
					summary: "late success",
					modelText: "late success",
				};
			},
		},
	};
}

function createNeverSettlingThenSuccessToolNodeHandler(): {
	handler: ToolHandler;
	started: Deferred<void>;
	aborted: Deferred<string>;
	callCount: number;
} {
	const started = deferred<void>();
	const aborted = deferred<string>();
	const subject = {
		callCount: 0,
		started,
		aborted,
		handler: {
			spec: {
				tool_id: "tool:test.never_settling_tool_node",
				display_name: "Never-settling ToolNode",
				description: "The first invocation ignores cancellation forever.",
				input_schema: { type: "object", additionalProperties: true },
				kind: "builtin" as const,
				mutating: true,
				spec_hash: "never_settling_tool_node_v1",
				source: {
					component: "tools" as const,
					ref: "test.never_settling_tool_node",
				},
			},
			async execute(
				ignoredInput: unknown,
				context: { cancellation?: ToolCancellationToken },
			) {
				subject.callCount += 1;
				if (subject.callCount === 1) {
					started.resolve();
					context.cancellation?.onAbort?.((reason) => aborted.resolve(reason));
					return new Promise<never>(() => undefined);
				}
				return { ok: true, summary: "later Flow succeeded" };
			},
		} satisfies ToolHandler,
	};
	return subject;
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

async function waitForToolAbort(
	cancellation: ToolCancellationToken | undefined,
): Promise<string> {
	if (cancellation?.aborted) return cancellation.reason ?? "cancelled";
	if (!cancellation?.onAbort) return "missing_listener";
	return new Promise((resolve) =>
		cancellation.onAbort?.((reason) => resolve(reason)),
	);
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
