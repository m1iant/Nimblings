import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	type SessionDbHandle,
} from "../../../../../storage";
import type { TypeScriptExecutionService } from "../../../../../typescriptExecution";
import {
	buildBadJsonTypeScriptProducerGraph,
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	readEventRows,
	readNodeRunRows,
	readTypeScriptExecutions,
} from "../../../../support/harnesses/flowReaders";

describe("flow scheduler readiness status boundary", () => {
	it("persists ready before running for executable node attempts", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_scheduler_ready",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", { context_mode: "fresh", initial_prompt: "Return a result." })
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("e_producer_end", "producer", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-21T08:00:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("scheduler-ready-flow"),
			now: () => clock.tick(),
			modelCompletion: () => "ready boundary fixture",
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_scheduler_ready",
			clientCommandId: "client_command_scheduler_ready",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_scheduler_ready",
				turnId: "turn_scheduler_ready",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		for (const graphNodeId of ["start", "producer", "end"]) {
			expect(statusTransitions(db, started.flowRunId, graphNodeId)).toEqual(
				graphNodeId === "producer"
					? [
							"node_run.ready",
							"node_run.execution_entered",
							"node_run.running",
							"node_run.waiting",
							"node_run.ready",
							"node_run.running",
							"node_run.terminal:succeeded",
						]
					: [
							"node_run.ready",
							"node_run.execution_entered",
							"node_run.running",
							"node_run.terminal:succeeded",
						],
			);
		}
	});

	it("fails incoming guards from ready without recording running", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_scheduler_guard_ready",
			buildBadJsonTypeScriptProducerGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-21T08:05:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("scheduler-guard-ready-flow"),
			now: () => clock.tick(),
			typescript: createBadJsonProducerService(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_scheduler_guard_ready",
			clientCommandId: "client_command_scheduler_guard_ready",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_scheduler_guard_ready",
				turnId: "turn_scheduler_guard_ready",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(statusTransitions(db, started.flowRunId, "consume")).toEqual([
			"node_run.ready",
			"node_run.running",
			"node_run.terminal:failed",
		]);
		expect(readTypeScriptExecutions(db, started.flowRunId)).toMatchObject(
			[{ graph_node_id: "producer", outcome: "success" }],
		);
		expect(
			readNodeRunRows(db, started.flowRunId).find(
				(row) => row.graph_node_id === "consume",
			),
		).toMatchObject({ status: "failed" });
	});
});

function createBadJsonProducerService(): TypeScriptExecutionService {
	return {
		async runTypeScriptNode(input) {
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				resultText: "not-json",
				requestedVariableWrites: [],
				diagnostics: [],
				logs: [],
			};
		},
		async runTypeScriptDecision() {
			throw new Error("Unexpected TypeScript decision execution");
		},
		async runTypeScriptGuard() {
			throw new Error("Unexpected TypeScript guard execution");
		},
	};
}

function statusTransitions(
	db: SessionDbHandle,
	flowRunId: string,
	graphNodeId: string,
): string[] {
	const nodeRunIds = new Set(
		readNodeRunRows(db, flowRunId)
			.filter((row) => row.graph_node_id === graphNodeId)
			.map((row) => row.node_run_id),
	);
	return readEventRows(db, flowRunId)
		.filter(
			(event) =>
				event.subject_kind === "node_run" &&
				event.subject_id !== null &&
				nodeRunIds.has(event.subject_id),
		)
		.map((event) => {
			if (event.event_type !== "node_run.terminal") return event.event_type;
			const payload = JSON.parse(event.payload_json) as { status: string };
			return `${event.event_type}:${payload.status}`;
		});
}
