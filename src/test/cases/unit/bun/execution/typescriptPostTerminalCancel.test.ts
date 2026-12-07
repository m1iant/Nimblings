import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	type SessionDbHandle,
	type StorageTransaction,
} from "../../../../../storage";
import type { TypeScriptExecutionService } from "../../../../../typescriptExecution";
import {
	readEventRows,
	readFreshFlow,
	readFlowVariables,
	readNodeResults,
	readNodeRunRows,
	readOutputTexts,
	readTypeScriptExecutions,
} from "../../../../support/harnesses/flowReaders";
import {
	buildTypeScriptGuardDraftGraph,
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("flow deterministic runtime slice: TypeScript post-terminal cancel", () => {
	it("suppresses post-terminal TypeScript node, decision, and guard Flow writes after FlowRun cancel", async () => {
		const scenarios = [
			{
				name: "node",
				graphVersionId: "graph_version_post_terminal_typescript_node",
				draft: createGraphFixtureBuilder({
					contract: {
						variables: [{ name: "marker", type: "string", initial: "initial" }],
					},
				})
					.start("start")
					.typeScriptNode("format", {
						writes_variables: ["marker"],
						code: [
							'ctx.variables.set("marker", "post-terminal")',
							'return "post-terminal node result"',
						].join("\n"),
					})
					.outputNode("output", { label: "Display node result" })
					.end("end")
					.edge("e_start_format", "start", "format")
					.edge("e_format_output", "format", "output")
					.edge("e_output_end", "output", "end")
					.build(),
				assertAfterCancel: async (db: SessionDbHandle, flowRunId: string) => {
					expect(readNodeResults(db, flowRunId)).toMatchObject([
						{
							graph_node_id: "format",
							text_body: "post-terminal node result",
						},
					]);
					expect(readOutputTexts(db, flowRunId)).toEqual([]);
					expect(readFlowVariables(db, flowRunId)).toMatchObject([
						{
							variable_name: "marker",
							is_set: true,
							value_json: "post-terminal",
						},
					]);
					expect(
						readNodeRunRows(db, flowRunId).find(
							(row) => row.graph_node_id === "format",
						),
					).toMatchObject({ status: "succeeded" });
				},
			},
			{
				name: "decision",
				graphVersionId: "graph_version_post_terminal_typescript_decision",
				draft: createGraphFixtureBuilder()
					.start("start")
					.decisionNode("decide", { code: "return 'ship'" })
					.aiNode("ship_branch", {
						context_mode: "fresh",
						initial_prompt: "This branch must not run.",
					})
					.end("end")
					.edge("e_start_decide", "start", "decide")
					.edge("e_decide_ship", "decide", "ship_branch", { condition: {
						kind: "decision_case",
						value: "ship",
					} })
					.edge("e_ship_end", "ship_branch", "end")
					.build(),
				assertAfterCancel: async (db: SessionDbHandle, flowRunId: string) => {
					const results = readNodeResults(db, flowRunId);
					expect(
						JSON.parse(
							results.find((row) => row.graph_node_id === "decide")
								?.json_body ?? "null",
						),
					).toEqual({
						decision_value: "ship",
						selected_edge_id: "e_decide_ship",
					});
					expect(
						readNodeRunRows(db, flowRunId).find(
							(row) => row.graph_node_id === "decide",
						),
					).toMatchObject({ status: "succeeded" });
					expect(
						readNodeRunRows(db, flowRunId).find(
							(row) => row.graph_node_id === "ship_branch",
						),
					).toBeUndefined();
				},
			},
			{
				name: "guard",
				graphVersionId: "graph_version_post_terminal_typescript_guard",
				draft: buildTypeScriptGuardDraftGraph(),
				assertAfterCancel: async (db: SessionDbHandle, flowRunId: string) => {
					expect(readNodeResults(db, flowRunId)).toMatchObject([
						{ graph_node_id: "producer", value_kind: "json", value: { text: "allowed" } },
					]);
					expect(
						readNodeRunRows(db, flowRunId).find(
							(row) => row.graph_node_id === "guarded",
						),
					).toMatchObject({ status: "cancelled" });
					expect(
						readEventRows(db, flowRunId).map((event) => event.event_type),
					).not.toEqual(
						expect.arrayContaining([
							"guards.guard_check.completed",
							"guards.guard_check.failed",
							"flow.node_result.recorded",
						]),
					);
				},
			},
		];

		for (const scenario of scenarios) {
			const db = await openTempSessionDb();
			await persistCompiledGraph(db, scenario.graphVersionId, scenario.draft);
			const clock = createDeterministicClock({
				now: "2026-05-16T00:08:55.000Z",
				step_ms: 1,
			});
			const services = createCurrentTestFlowServices({
				db,
				ids: createDeterministicIdSource(
					`post-terminal-typescript-${scenario.name}`,
				),
				now: () => clock.tick(),
				typescript: createImmediateTypeScriptService(),
				modelCompletion: () => "allowed",
			});
			let cancelResult:
				| Awaited<ReturnType<typeof services.executionControlService.cancelFlowRun>>
				| undefined;
			let cancelPromise: Promise<void> | undefined;
			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId: scenario.graphVersionId,
				clientCommandId: `client_command_post_terminal_typescript_${scenario.name}_run`,
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_post_terminal_typescript",
					turnId: "turn_start",
				},
			});
			const restoreTerminalHook = installAfterNextTypeScriptBoundaryHook(
				db,
				() => {
					cancelPromise = services.executionControlService
						.cancelFlowRun({
							flowRunId: started.flowRunId,
							clientCommandId: `client_command_post_terminal_typescript_${scenario.name}_cancel`,
							requestedBy: {
								actorId: "actor_captain",
								conversationId: "conversation_post_terminal_typescript",
								turnId: "turn_cancel",
							},
						})
						.then((result) => {
							cancelResult = result;
						});
				},
			);

			try {
				await services.drainSchedulerUntilIdle({
					flowRunId: started.flowRunId,
				});
				await Promise.resolve();
				if (!cancelPromise) {
					throw new Error("Expected the TypeScript terminal hook to cancel.");
				}
				await cancelPromise;

				expect(cancelResult).toMatchObject({
					status: "completed",
					targetStatus: "cancelled",
				});
				expect(readFreshFlow(db, started.flowRunId)).toMatchObject({
					status: "cancelled",
				});
				const typeScriptExecutions = readTypeScriptExecutions(
					db,
					started.flowRunId,
				);
				if (scenario.name === "guard") {
					expect(typeScriptExecutions).toEqual([]);
				} else {
					expect(typeScriptExecutions).toMatchObject([
						{
							operation_status: "finished",
							outcome: "success",
						},
					]);
				}
				await scenario.assertAfterCancel(db, started.flowRunId);
			} finally {
				restoreTerminalHook();
			}
		}
	});
});

function createImmediateTypeScriptService(): TypeScriptExecutionService {
	return {
		async runTypeScriptNode(input) {
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				resultText: "post-terminal node result",
				requestedVariableWrites: [{ name: "marker", value: "post-terminal" }],
				diagnostics: [],
				logs: [],
			};
		},
		async runTypeScriptDecision(input) {
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				value: "ship",
				diagnostics: [],
				logs: [],
			};
		},
		async runTypeScriptGuard(input) {
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				result: { ok: true },
				diagnostics: [],
				logs: [],
			};
		},
	};
}

function installAfterNextTypeScriptBoundaryHook(
	db: SessionDbHandle,
	onTerminal: () => void,
): () => void {
	const originalTransactionImmediate = db.transactionImmediate?.bind(db);
	if (!originalTransactionImmediate) {
		throw new Error("Expected Fresh immediate transaction authority.");
	}
	let armed = true;
	db.transactionImmediate = (<T>(fn: (tx: StorageTransaction) => T): T => {
		const beforeSeq = latestEventSeq(db);
		const result = originalTransactionImmediate(fn);
		if (armed && hasTypeScriptBoundaryEventAfter(db, beforeSeq)) {
			armed = false;
			queueMicrotask(onTerminal);
		}
		return result;
	}) as NonNullable<SessionDbHandle["transactionImmediate"]>;
	return () => {
		db.transactionImmediate = originalTransactionImmediate;
	};
}

function latestEventSeq(db: SessionDbHandle): number {
	const row = db.sqlite
		.prepare("SELECT max(event_seq) AS event_seq FROM events")
		.get() as { event_seq: number | null };
	return row.event_seq ?? 0;
}

function hasTypeScriptBoundaryEventAfter(
	db: SessionDbHandle,
	eventSeq: number,
): boolean {
	return Boolean(
		db.sqlite
			.prepare(`
				SELECT 1 FROM events event
				JOIN typescript_executions execution
				  ON event.operation_id=execution.typescript_execution_id
				WHERE event.event_seq > ? AND event.event_type='operation.terminal'
				UNION ALL
				SELECT 1 FROM events event
				WHERE event.event_seq > ? AND event.event_type='guard_check.recorded'
				LIMIT 1
			`)
			.get(eventSeq, eventSeq),
	);
}
