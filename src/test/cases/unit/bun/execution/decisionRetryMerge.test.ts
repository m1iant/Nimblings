import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	readFreshFlow,
	readFlowVariables,
	readModelCalls,
	readNodeResults,
	readNodeRunRows,
	readOutputTexts,
	readToolInvocations,
	readTypeScriptExecutions,
} from "../../../../support/harnesses/flowReaders";

describe("Decision retry branches converge at one End", () => {
	it.each(["publish", "stop", "direct_stop"] as const)(
		"runs two actual variable-counted retries before %s and preserves the chosen path on reopen",
		async (destination) => {
			let db = await openTempSessionDb();
			await persistCompiledGraph(
				db,
				"snapshot_retry_merge",
				retryGraph(destination),
			);
			const services = createCurrentTestFlowServices({
				db,
				modelCompletion: () => {
					throw new Error("This deterministic graph must not request a model.");
				},
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: "graph_fixture_snapshot_retry_merge",
				graphVersionId: "snapshot_retry_merge",
				clientCommandId: "command_retry_merge",
				requestedBy: { actorId: "actor_captain" },
			});
			const flowRunId = started.flowRunId;
			try {
				const drained = await services.drainSchedulerUntilIdle({
					flowRunId: flowRunId,
				});
				expect(drained.terminalStatus).toBe("succeeded");
				const runs = readNodeRunRows(db, flowRunId);
				const selectedPath =
					destination === "publish"
						? ["publish", "output"]
						: destination === "stop"
							? ["stop"]
							: [];
				expect(runs.map((run) => run.graph_node_id)).toEqual([
					"start",
					"decide",
					"retry",
					"decide",
					"retry",
					"decide",
					...selectedPath,
					"end",
				]);
				expect(runs.every((run) => run.status === "succeeded")).toBe(true);
				expect(
					runs
						.filter((run) => run.graph_node_id === "decide")
						.map((run) => run.attempt),
				).toEqual([1, 2, 3]);
				expect(
					runs
						.filter((run) => run.graph_node_id === "retry")
						.map((run) => run.attempt),
				).toEqual([1, 2]);
				expect(runs.filter((run) => run.graph_node_id === "end")).toHaveLength(
					1,
				);
				expect(
					readNodeResults(db, flowRunId)
						.filter((result) => result.graph_node_id === "decide")
						.map((result) => JSON.parse(result.json_body ?? "null")),
				).toEqual([
					// A Decision record names the result it hands on to the chosen branch; Start hands on none.
					{ decision_value: "retry", selected_edge_id: "decide_retry" },
					{ decision_value: "retry", selected_edge_id: "decide_retry", handoff_result_id: expect.any(String) },
					{
						decision_value: destination,
						selected_edge_id:
							destination === "publish" ? "decide_publish" : "decide_stop",
						handoff_result_id: expect.any(String),
					},
				]);
				expect(readFlowVariables(db, flowRunId)).toEqual([
					{ variable_name: "count", is_set: true, value_json: 2 },
					{
						variable_name: "destination",
						is_set: true,
						value_json: destination,
					},
				]);
				expect(readOutputTexts(db, flowRunId)).toEqual(
					destination === "publish" ? ["Published after 2 retries."] : [],
				);
				const executions = readTypeScriptExecutions(db, flowRunId);
				expect(executions).toHaveLength(destination === "direct_stop" ? 5 : 6);
				expect(
					executions.every(
						(execution) =>
							execution.operation_status === "finished" &&
							execution.outcome === "success",
					),
				).toBe(true);
				expect(readModelCalls(db, flowRunId)).toEqual([]);
				expect(readToolInvocations(db, flowRunId)).toEqual([]);
			} finally {
				await services.agentRuntime.stop();
			}
			const beforeReopen = readNodeRunRows(db, flowRunId);
			db = await reopenTempSessionDb(db);
			expect(readFreshFlow(db, flowRunId)?.status).toBe("succeeded");
			expect(readNodeRunRows(db, flowRunId)).toEqual(beforeReopen);
		},
	);
});

function retryGraph(destination: "publish" | "stop" | "direct_stop") {
	const builder = createGraphFixtureBuilder({
		contract: {
			variables: [
				{ name: "count", type: "number", initial: 0 },
				{ name: "destination", type: "string", initial: destination },
			],
		},
	})
		.start("start")
		.decisionNode("decide", {
			code: "return (ctx.variables.get('count') ?? 0) < 2 ? 'retry' : (ctx.variables.get('destination') ?? 'stop')",
		})
		.typeScriptNode("retry", {
			reads_variables: ["count"],
			writes_variables: ["count"],
			code:
				"const count = (ctx.variables.get('count') ?? 0) + 1; ctx.variables.set('count', count); return 'Retry ' + count;",
		})
		.typeScriptNode("publish", {
			code: "return 'Published after ' + ctx.variables.get('count') + ' retries.'",
		})
		.outputNode("output")
		.end("end")
		.edge("start_decide", "start", "decide")
		.edge("decide_retry", "decide", "retry", { condition: {
			kind: "decision_case",
			value: "retry",
		} })
		.edge("retry_decide", "retry", "decide")
		.edge("decide_publish", "decide", "publish", { condition: {
			kind: "decision_case",
			value: "publish",
		} })
		.edge("publish_output", "publish", "output")
		.edge("output_end", "output", "end");
	if (destination === "direct_stop")
		builder.edge("decide_stop", "decide", "end", { condition: { kind: "default" } });
	else
		builder
			.typeScriptNode("stop", {
				code: "return 'Stopped after retry limit.'",
			})
			.edge("decide_stop", "decide", "stop", { condition: { kind: "default" } })
			.edge("stop_end", "stop", "end");
	return builder.build();
}
