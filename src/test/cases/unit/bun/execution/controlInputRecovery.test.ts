import { describe, expect, it } from "vitest";

import { createAINodeExecutionServices } from "../../../../../execution";
import { FakeProviderAdapter, type FakeProviderScript } from "../../../../support/fakes/modelProviderFake";
import type { SessionDbHandle } from "../../../../../storage";
import {
	buildLinearDraftGraph,
	buildOutputDraftGraph,
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	buildInputDraftGraph,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("normalized current-process Flow control and Input", () => {
	it("answers one direct InputNode through its shared Tool/Input owner", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"snapshot_control_input",
			buildInputDraftGraph(),
		);
		const services = currentServices(db, "input");
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "snapshot_control_input",
			clientCommandId: "client_control_input_start",
			requestedBy: { actorId: "actor_captain" },
		});

		const running = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await waitForFlowStatus(db, started.flowRunId, "waiting_input");
		expect((await running).result).toMatchObject({
			kind: "blocked",
			reason: "waiting_input",
		});
		const request = one<{ input_request_id: string; operation_status: string }>(
			db,
			`SELECT request.input_request_id, operation.operation_status
			 FROM input_requests request
			 JOIN operations operation ON operation.operation_id=request.input_request_id
			 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
			 JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			 WHERE node.flow_run_id=?`,
			started.flowRunId,
		);
		expect(request.operation_status).toBe("running");
		expect(
			await services.executionControlService.answerInputRequest({
				inputRequestId: request.input_request_id,
				answer: "Release captain: Lin",
				clientCommandId: "client_control_input_answer",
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
			one<{
				request_status: string;
				operation_status: string;
				outcome: string;
				result_json: string;
			}>(
				db,
				`SELECT request.status AS request_status,
				        operation.operation_status, operation.outcome, tool.result_json
				 FROM input_requests request
				 JOIN operations operation ON operation.operation_id=request.input_request_id
				 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
				 WHERE request.input_request_id=?`,
				request.input_request_id,
			),
		).toEqual({
			request_status: "answered",
			operation_status: "finished",
			outcome: "success",
			result_json: '"Release captain: Lin"',
		});
		assertIntegrity(db);
	});

	it("pauses before dispatch, blocks ordinary runtime work, and continues the same FlowRun", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"snapshot_control_pause",
			buildLinearDraftGraph(),
		);
		const services = currentServices(db, "pause", {
			modelScripts: [completionScript("continued normalized Flow")],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "snapshot_control_pause",
			clientCommandId: "client_control_pause_start",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(
			await services.executionControlService.pauseFlowRun({
				flowRunId: started.flowRunId,
				clientCommandId: "client_control_pause",
				requestedBy: { actorId: "actor_captain" },
			}),
		).toMatchObject({ status: "completed" });
		expect(flowRunStatus(db, started.flowRunId)).toBe("paused");
		const waitingKick = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		const pauseBoundary = await Promise.race([
			waitingKick.then(() => "settled" as const),
			new Promise<"waiting">((resolve) =>
				setTimeout(() => resolve("waiting"), 20),
			),
		]);
		expect(pauseBoundary).toBe("waiting");
		expect(
			await services.executionControlService.resumeFlowRun({
				flowRunId: started.flowRunId,
				clientCommandId: "client_control_continue",
				requestedBy: { actorId: "actor_captain" },
			}),
		).toMatchObject({ status: "completed" });
		expect(flowRunStatus(db, started.flowRunId)).toBe("queued");
		expect((await waitingKick).result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(
			one<{ status: string }>(
				db,
				"SELECT status FROM flow_runs WHERE flow_run_id=?",
				started.flowRunId,
			),
		).toEqual({ status: "succeeded" });
		assertIntegrity(db);
	});

	it("persists the terminal Stop fence before completing finite runtime cleanup", async () => {
		const db = await openTempSessionDb();
		const graph = createGraphFixtureBuilder()
			.start("start")
			.end("end")
			.edge("edge", "start", "end")
			.build();
		await persistCompiledGraph(db, "snapshot_control_stop", graph);
		const observedStatuses: string[] = [];
		const services = currentServices(db, "stop", {
			mcpRuntimeCleanupService: {
				cleanupMcpRuntime(input) {
					observedStatuses.push(
						one<{ status: string }>(db, "SELECT status FROM flow_runs LIMIT 1")
							.status,
					);
					return Promise.resolve({
						reason: input.reason,
						stoppedServerIds: [],
					});
				},
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "snapshot_control_stop",
			clientCommandId: "client_control_stop_start",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(
			await services.executionControlService.cancelFlowRun({
				flowRunId: started.flowRunId,
				clientCommandId: "client_control_stop",
				requestedBy: { actorId: "actor_captain" },
			}),
		).toMatchObject({ status: "completed" });
		expect(observedStatuses).toEqual(["cancelled"]);
		expect(
			one<{ status: string; terminal_at: string | null }>(
				db,
				"SELECT status, terminal_at FROM flow_runs WHERE flow_run_id=?",
				started.flowRunId,
			),
		).toMatchObject({
			status: "cancelled",
			terminal_at: expect.any(String),
		});
		assertIntegrity(db);
	});

	it("publishes AINode result and Output facts without projection rebuild authority", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"snapshot_control_output",
			buildOutputDraftGraph(),
		);
		const services = currentServices(db, "output", {
			modelScripts: [completionScript("normalized output")],
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "snapshot_control_output",
			clientCommandId: "client_control_output_start",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(await kickUntilTerminal(services, started.flowRunId)).toBe(
			"succeeded",
		);
		expect(
			db.sqlite
				.prepare(
					`SELECT result.json_body
					 FROM node_results AS result
					 JOIN node_runs AS node ON node.node_run_id = result.node_run_id
					 WHERE node.flow_run_id = ?
					 ORDER BY result.created_at`,
				)
				.all(started.flowRunId),
		).toEqual([{ json_body: JSON.stringify({ text: "normalized output" }) }]);
		expect(
			db.sqlite
				.prepare(
					`SELECT result.json_body
					 FROM output_node_emissions AS output
					 JOIN node_runs AS output_node
					   ON output_node.node_run_id = output.output_node_run_id
					 JOIN node_results AS result
					   ON result.node_result_id = output.source_node_result_id
					 WHERE output_node.flow_run_id = ?
					 ORDER BY output.created_at`,
				)
				.all(started.flowRunId),
		).toEqual([{ json_body: JSON.stringify({ text: "normalized output" }) }]);
		assertIntegrity(db);
	});
});

function currentServices(
	db: SessionDbHandle,
	suffix: string,
	overrides: Partial<
		Pick<
			Parameters<typeof createAINodeExecutionServices>[0],
			"mcpRuntimeCleanupService"
		>
	> & { modelScripts?: readonly FakeProviderScript[] } = {},
) {
	const { modelScripts, ...runtimeOverrides } = overrides;
	const adapter = new FakeProviderAdapter({
		id: `fake-${suffix}`,
		scripts: modelScripts,
	});
	const clock = createDeterministicClock({
		now: "2026-09-01T00:00:00.000Z",
		step_ms: 1,
	});
	return createAINodeExecutionServices({
		db,
		ids: createDeterministicIdSource(`control-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: adapter.id, model_id: "control" },
		adapter,
		...runtimeOverrides,
	});
}

function completionScript(handoffText: string): FakeProviderScript {
	return {
		script_id: `complete-${handoffText}`,
		events: [
			{
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: `call-${handoffText}`,
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: handoffText },
				},
			},
		],
	};
}

async function kickUntilTerminal(
	services: ReturnType<typeof currentServices>,
	flowRunId: string,
): Promise<string> {
	for (let attempt = 0; attempt < 20; attempt += 1) {
		const result = (await services.flowRuntimeService.kick({ flowRunId: flowRunId }))
			.result;
		if (result.kind === "terminal") return result.status;
		if (result.kind === "blocked") {
			throw new Error(`Flow unexpectedly blocked: ${result.reason}.`);
		}
	}
	throw new Error("Flow did not become terminal within 20 kicks.");
}

async function waitForFlowStatus(
	db: SessionDbHandle,
	flowRunId: string,
	status: string,
): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		const current = one<{ status: string }>(
			db,
			"SELECT status FROM flow_runs WHERE flow_run_id=?",
			flowRunId,
		).status;
		if (current === status) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Flow ${flowRunId} did not reach ${status}.`);
}

function one<T>(db: SessionDbHandle, sql: string, ...params: string[]): T {
	const row = db.sqlite.prepare(sql).get(...params) as T | undefined;
	if (!row) throw new Error(`Expected one row for ${sql}.`);
	return row;
}

function flowRunStatus(db: SessionDbHandle, flowRunId: string): string {
	return one<{ status: string }>(
		db,
		"SELECT status FROM flow_runs WHERE flow_run_id=?",
		flowRunId,
	).status;
}

function assertIntegrity(db: SessionDbHandle): void {
	expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
		integrity_check: "ok",
	});
	expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}
