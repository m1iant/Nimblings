import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	listNodeResultsSync,
	listToolInvocationsSync,
} from "../../../../../storage";
import {
	createCurrentTestFlowServices,
	createEchoToolHandler,
	createFakeShellToolHandler,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Flow node kinds", () => {
	it("runs Start, TypeScriptNode, Decision, Tool, Shell, Output and End nodes in one path through the normalized Flow runtime (AINode and Input are covered elsewhere)", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_flow_node_kinds",
			createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("producer", {
					label: "Produce verdict",
					code: 'return "ship"',
				})
				.decisionNode("decide", {
					label: "Select branch",
					code: "return ctx.inputs.producer.text.trim()",
				})
				.toolNode("tool_echo", {
					label: "Echo Tool",
					tool_name: "tool:test.echo",
					input: { text: "tool ok" },
				})
				.shellNode("shell_echo", {
					label: "Echo Shell",
					command: "echo shell ok",
					cwd: "/workspace",
					timeout_ms: 1000,
				})
				.outputNode("output", { label: "Display shell result" })
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("e_producer_decide", "producer", "decide")
				.edge("e_decide_tool", "decide", "tool_echo", { condition: {
					kind: "decision_case",
					value: "ship",
				} })
				.edge("e_tool_shell", "tool_echo", "shell_echo")
				.edge("e_shell_output", "shell_echo", "output")
				.edge("e_output_end", "output", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-24T00:05:00.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("flow-node-kinds");
		const services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [createEchoToolHandler(), createFakeShellToolHandler()],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_flow_node_kinds",
			clientCommandId: "client_command_flow_node_kinds",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_flow_node_kinds",
				turnId: "turn_flow_node_kinds",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(
			(await listNodeResultsSync(db, started.flowRunId)).map((row) => ({
				graph_node_id: row.graph_node_id,
				value_kind: row.value_kind,
				value: row.value_kind === "json" ? row.json_body : row.text_body,
			})),
		).toEqual([
			{ graph_node_id: "producer", value_kind: "text", value: "ship" },
			{
				graph_node_id: "decide",
				value_kind: "json",
				value: { decision_value: "ship", selected_edge_id: "e_decide_tool", handoff_result_id: expect.any(String) },
			},
			{ graph_node_id: "tool_echo", value_kind: "json", value: { text: "tool ok", data: { text: "tool ok" } } },
			{ graph_node_id: "shell_echo", value_kind: "json", value: { text: "shell ok", data: { command_display: "echo shell ok", cwd: "/workspace", duration_ms: 0, exit_code: 0, mode: "foreground", shell: null, signal: null, stderr_bytes: 0, stderr_preview: "", stderr_truncated: false, stdout_bytes: 9, stdout_preview: "shell ok\n", stdout_truncated: false, timed_out: false } } },
		]);
		expect(
			await listToolInvocationsSync(db, { flow_run_id: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.echo",
				outcome: "success",
			}),
			expect.objectContaining({
				tool_id: "tool:shell.exec",
				outcome: "success",
			}),
		]);
	});
});
