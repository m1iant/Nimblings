import { describe, expect, it } from "vitest";

import type { GraphDefinition } from "../../../../../graph";
import { projectFlowRunNodeExecutionStates } from "../../../../../graphCanvas/executionState";

describe("Flow node execution-state projection", () => {
	it("keeps earlier loop iterations ran and completes only the exited iteration", () => {
		const projection = projectFlowRunNodeExecutionStates({
			graph: loopGraph(),
			flow_status: "running",
			node_runs: [
				run("generate_1", "generate", "succeeded", 10),
				{
					...run("decide_1", "decide", "succeeded", 20),
					selected_edge_id: "continue_loop",
				},
				run("generate_2", "generate", "succeeded", 30),
				{
					...run("decide_2", "decide", "succeeded", 40),
					selected_edge_id: "exit_loop",
				},
			],
		});

		expect(Object.fromEntries(projection.by_node_run_id)).toEqual({
			generate_1: "ran",
			decide_1: "ran",
			generate_2: "completed",
			decide_2: "completed",
		});
		expect(Object.fromEntries(projection.by_graph_node_id)).toEqual({
			generate: "completed",
			decide: "completed",
			end: "not_run",
		});
		expect([...projection.cyclic_graph_node_ids].sort()).toEqual([
			"decide",
			"generate",
		]);
	});

	it("does not guess that the latest successful loop iteration is final", () => {
		const projection = projectFlowRunNodeExecutionStates({
			graph: loopGraph(),
			flow_status: "running",
			node_runs: [
				run("generate_1", "generate", "succeeded", 10),
				{
					...run("decide_1", "decide", "succeeded", 20),
					selected_edge_id: "continue_loop",
				},
				run("generate_2", "generate", "succeeded", 30),
			],
		});

		expect(projection.by_node_run_id.get("generate_1")).toBe("ran");
		expect(projection.by_node_run_id.get("generate_2")).toBe("ran");
		expect(projection.by_graph_node_id.get("generate")).toBe("ran");
		expect(projection.by_graph_node_id.get("end")).toBe("not_run");
	});

	it("uses successful FlowRun closure when no explicit exit selection is available", () => {
		const projection = projectFlowRunNodeExecutionStates({
			graph: loopGraph(),
			flow_status: "succeeded",
			node_runs: [
				run("generate_1", "generate", "succeeded", 10),
				run("generate_2", "generate", "succeeded", 30),
			],
		});

		expect(projection.by_node_run_id.get("generate_1")).toBe("ran");
		expect(projection.by_node_run_id.get("generate_2")).toBe("completed");
	});

	it("projects a failed later iteration without promoting an earlier success", () => {
		const projection = projectFlowRunNodeExecutionStates({
			graph: loopGraph(),
			flow_status: "failed",
			node_runs: [
				run("generate_1", "generate", "succeeded", 10),
				run("generate_2", "generate", "failed", 30),
			],
		});

		expect(projection.by_node_run_id.get("generate_1")).toBe("ran");
		expect(projection.by_node_run_id.get("generate_2")).toBe("failed");
		expect(projection.by_graph_node_id.get("generate")).toBe("failed");
	});

	it("orders latest runs by ready sequence instead of input array order", () => {
		const input = {
			graph: linearGraph(),
			flow_status: "running",
			node_runs: [
				run("work_new", "work", "succeeded", 20),
				run("work_old", "work", "succeeded", 10),
			],
		};
		const projection = projectFlowRunNodeExecutionStates(input);
		const reordered = projectFlowRunNodeExecutionStates({
			...input,
			node_runs: [...input.node_runs].reverse(),
		});

		expect(
			projection.latest_node_run_by_graph_node_id.get("work")?.node_run_id,
		).toBe("work_new");
		expect(projection.by_node_run_id.get("work_old")).toBe("ran");
		expect(projection.by_node_run_id.get("work_new")).toBe("completed");
		expect(Object.fromEntries(reordered.by_node_run_id)).toEqual(
			Object.fromEntries(projection.by_node_run_id),
		);
		expect(
			reordered.latest_node_run_by_graph_node_id.get("work")?.node_run_id,
		).toBe("work_new");
	});

	it("keeps an unstarted run distinct from a node that has already run", () => {
		const projection = projectFlowRunNodeExecutionStates({
			graph: linearGraph(),
			flow_status: "running",
			node_runs: [run("work_ready", "work", "ready", 10)],
		});

		expect(projection.by_node_run_id.get("work_ready")).toBe("not_run");
		expect(projection.by_graph_node_id.get("work")).toBe("not_run");
		expect(projection.by_graph_node_id.get("end")).toBe("not_run");
	});

	it("keeps a failed loop attempt visible while its fresh recovery attempt has not run", () => {
		const projection = projectFlowRunNodeExecutionStates({
			graph: loopGraph(),
			flow_status: "running",
			node_runs: [
				run("generate_failed", "generate", "failed", 20),
				run("generate_recovery", "generate", "ready", 30),
			],
		});

		expect(projection.by_node_run_id.get("generate_failed")).toBe("failed");
		expect(projection.by_node_run_id.get("generate_recovery")).toBe("ran");
		expect(projection.by_graph_node_id.get("generate")).toBe("ran");
		expect(projection.by_graph_node_id.get("decide")).toBe("not_run");
		expect(projection.by_graph_node_id.get("end")).toBe("not_run");
	});

	it("treats an AINode recovery boundary as the failed state of that attempt", () => {
		const projection = projectFlowRunNodeExecutionStates({
			graph: loopGraph(),
			flow_status: "needs_recovery",
			node_runs: [
				run("generate_recovery_boundary", "generate", "needs_recovery", 20),
			],
		});

		expect(
			projection.by_node_run_id.get("generate_recovery_boundary"),
		).toBe("failed");
		expect(projection.by_graph_node_id.get("generate")).toBe("failed");
		expect(projection.by_graph_node_id.get("decide")).toBe("not_run");
	});

	it("completes only the recovered final loop attempt after the exit decision", () => {
		const projection = projectFlowRunNodeExecutionStates({
			graph: loopGraph(),
			flow_status: "running",
			node_runs: [
				run("generate_failed", "generate", "failed", 20),
				run("generate_recovered", "generate", "succeeded", 30),
				{
					...run("decide_exit", "decide", "succeeded", 40),
					selected_edge_id: "exit_loop",
				},
			],
		});

		expect(projection.by_node_run_id.get("generate_failed")).toBe("failed");
		expect(projection.by_node_run_id.get("generate_recovered")).toBe(
			"completed",
		);
		expect(projection.by_node_run_id.get("decide_exit")).toBe("completed");
		expect(projection.by_graph_node_id.get("generate")).toBe("completed");
	});
});

function run(
	nodeRunId: string,
	graphNodeId: string,
	status: string,
	readyEventSeq: number,
) {
	return {
		node_run_id: nodeRunId,
		graph_node_id: graphNodeId,
		status,
		attempt: readyEventSeq,
		ready_event_seq: readyEventSeq,
	};
}

function loopGraph(): Pick<GraphDefinition, "nodes" | "edges"> {
	return {
		nodes: [
			{ graph_node_id: "generate", kind: "AINode" },
			{ graph_node_id: "decide", kind: "DecisionNode" },
			{ graph_node_id: "end", kind: "EndNode" },
		],
		edges: [
			executionEdge("generated", "generate", "decide"),
			executionEdge("continue_loop", "decide", "generate"),
			executionEdge("exit_loop", "decide", "end"),
		],
	} as unknown as Pick<GraphDefinition, "nodes" | "edges">;
}

function linearGraph(): Pick<GraphDefinition, "nodes" | "edges"> {
	return {
		nodes: [
			{ graph_node_id: "work", kind: "AINode" },
			{ graph_node_id: "end", kind: "EndNode" },
		],
		edges: [executionEdge("work_end", "work", "end")],
	} as unknown as Pick<GraphDefinition, "nodes" | "edges">;
}

function executionEdge(edgeId: string, from: string, to: string): GraphDefinition["edges"][number] {
	return { edge_id: edgeId, kind: "execution", from: { graph_node_id: from }, to: { graph_node_id: to } };
}
