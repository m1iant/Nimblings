import { describe, expect, it } from "vitest";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { readQueueScopeOwnerSync } from "../../../../../storage/commands/commandQueueState";
import {
	readFlowRunAttemptLinksSync,
	submitCommand,
} from "../../../../../storage";

import type { JsonValue } from "../../../../../core";
import type { ModelRequest } from "../../../../../model";
import type { ToolHandler } from "../../../../../tools";
import { createGuardRunner } from "../../../../../guards";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { guardRepairPrompt } from "../../../../../execution/flowRuns/nodes/guardRuntime";
import { readNodeWorkCountSync } from "../../../../../storage/flowRuns/nodeWorkCountPolicy";
import { readDurableNodeAdmissionTypedViews } from "../../../../../execution/flowRuns/nodes/nodeAdmission";
import { ExecutionIntentionalYieldError } from "../../../../../execution/types";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	readConversationItems,
	readFreshFlow,
	readGuardChecks,
	readModelCalls,
	readNodeResults,
	readNodeRunRows,
	readToolInvocations,
	readFreshTurns,
	readTypeScriptExecutions,
} from "../../../../support/harnesses/flowReaders";
import {
	createCurrentTestFlowServices,
	createEchoToolHandler,
	createFakeShellToolHandler,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Flow Guard repair runtime", () => {
	it("preserves real empty and falsy diagnostics and labels bounded excerpts without inventing absent fields", () => {
		const base = {
			guardId: "input_guard",
			targetGraphNodeId: "consumer",
			plan: {
				source_node_run_id: "source_run",
				source_graph_node_id: "source",
				repair_attempt: 1,
			},
		};
		const prompt = guardRepairPrompt({
			...base,
			result: {
				ok: false,
				reason: "",
				expected: 0,
				actual: false,
			},
		});
		expect(prompt).toContain("Guard reason: ");
		expect(prompt).toContain("Required result: 0");
		expect(prompt).toContain("Observed result: false");
		const absent = guardRepairPrompt({
			...base,
			result: { ok: false },
		});
		expect(absent).not.toContain("Guard reason:");
		expect(absent).not.toContain("Required result:");
		expect(absent).not.toContain("Observed result:");
		const long = guardRepairPrompt({
			...base,
			result: {
				ok: false,
				reason: "🚀".repeat(2000),
				expected: null,
				actual: "x".repeat(3000),
			},
		});
		expect(long).toContain("Required result: null");
		expect(long.match(/\[truncated\]/g)).toHaveLength(2);
		expect(long).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
		expect(long.length).toBeLessThan(5000);
	});
	it.each(["output", "predecessor"] as const)(
		"admits a %s repair with fresh restrictive policy and input Guard facts",
		async (kind) => {
			const db = await openTempSessionDb();
			const graph = admittedRepairGraph(kind);
			await persistCompiledGraph(db, `admitted_${kind}`, graph);
			const requests: ModelRequest[] = [];
			const run = await execute(
				db,
				`admitted_${kind}`,
				`admitted-${kind}`,
				["draft", "ship"],
				{
					requests,
					extraHandlers: [createEchoToolHandler()],
				},
			);
			expect(run.status).toBe("succeeded");
			expect(requests).toHaveLength(2);
			const links = readFlowRunAttemptLinksSync(db, run.flowRunId);
			expect(links).toContainEqual(expect.objectContaining({ kind: "guard_repair" }));
			if (kind === "predecessor") expect(links).toContainEqual(expect.objectContaining({ kind: "guard_recheck" }));
			const attempts = readNodeRunRows(db, run.flowRunId).filter(
				(node) => node.graph_node_id === "writer",
			);
			expect(attempts.map((node) => node.attempt)).toEqual([1, 2]);
			for (const node of attempts) {
				expect(
					db.sqlite
						.prepare(
							"SELECT outcome FROM guard_policy_decisions WHERE node_run_id=?",
						)
						.all(node.node_run_id),
				).toEqual([{ outcome: "allowed" }]);
				const inputFacts = readGuardChecks(db, run.flowRunId).filter(
					(fact) =>
						fact.node_run_id === node.node_run_id &&
						["input_guard", "incoming_contract"].includes(fact.guard_id),
				);
				expect(
					inputFacts.map((fact) => [fact.guard_id, fact.outcome]).sort(),
				).toEqual([
					["incoming_contract", "passed"],
					["input_guard", "passed"],
				]);
				expect(
					readDurableNodeAdmissionTypedViews(db, node.node_run_id),
				).toContainEqual(
					expect.objectContaining({
						name: "seed",
						value_kind: "enum",
						value: "ship",
					}),
				);
			}
			expect(readModelCalls(db, run.flowRunId)).toHaveLength(2);
		},
	);

	it("checks the current policy again and denies a repair before another ModelCall", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"repair_denied",
			admittedRepairGraph("output"),
		);
		const run = await execute(
			db,
			"repair_denied",
			"repair-denied",
			["draft", "ship"],
			{
				extraHandlers: [createEchoToolHandler()],
				serviceOptions: {
					policyResolver: (input) => {
							const row = input.nodeRunId
								? (db.sqlite
										.prepare(
											"SELECT attempt FROM node_runs WHERE node_run_id=?",
										)
										.get(input.nodeRunId) as { attempt: number } | undefined)
								: undefined;
							return resolveNodeAbilityPolicy(
								input.graphNodeId === "writer" && row?.attempt === 2
									? {
											...input,
											nodeGuardPolicy: {
												id: "current_denial",
												tools: {
													toolIds: { deny: ["tool:ai_node.complete"] },
												},
											},
										}
									: input,
							);
					},
				},
			},
		);
		expect(run.status).toBe("failed");
		expect(readModelCalls(db, run.flowRunId)).toHaveLength(1);
		const second = readNodeRunRows(db, run.flowRunId).find(
			(node) => node.graph_node_id === "writer" && node.attempt === 2,
		);
		expect(second?.status).toBe("failed");
		expect(readFreshTurns(db, run.flowRunId).at(-1)?.status).toBe("failed");
		expect(
			db.sqlite
				.prepare(
					"SELECT outcome FROM guard_policy_decisions WHERE node_run_id=?",
				)
				.get(second?.node_run_id ?? "missing"),
		).toEqual({ outcome: "denied" });
	});
	it("keeps committed repair admission facts once across pause and Continue", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"repair_paused",
			admittedRepairGraph("output"),
		);
		let services!: Services;
		let paused = false;
		let yieldedAfterContinue = false;
		let flowRunId = "";
		const running = execute(
			db,
			"repair_paused",
			"repair-paused",
			["draft", "ship"],
			{
				extraHandlers: [createEchoToolHandler()],
				onServices(value) {
					services = value;
				},
				serviceOptions: {
					beforeFlowExecutionStart(boundary) {
						if (
							!paused ||
							yieldedAfterContinue ||
							boundary.kind !== "node_run_running" ||
							readFreshFlow(db, boundary.flowRunId)?.status !== "running"
						)
							return;
						const turn = readFreshTurns(db, boundary.flowRunId).find(
							(turn) => turn.node_run_id === boundary.nodeRunId,
						);
						expect(turn?.status).toBe("queued");
						expect(turn?.started_at).toBeNull();
						yieldedAfterContinue = true;
						// A fresh kick must read the committed admission, not evaluate it again.
						throw new ExecutionIntentionalYieldError(
							"pause_resume_admission_checkpoint",
						);
					},
					async afterFlowExecutionStart(boundary) {
						if (
							paused ||
							boundary.kind !== "node_run_ready" ||
							!boundary.nodeRunId
						)
							return;
						const node = db.sqlite
							.prepare(
								"SELECT graph_node_id,attempt FROM node_runs WHERE node_run_id=?",
							)
							.get(boundary.nodeRunId) as
							| { graph_node_id: string; attempt: number }
							| undefined;
						if (node?.graph_node_id !== "writer" || node.attempt !== 2) return;
						paused = true;
						flowRunId = boundary.flowRunId;
						await services.executionControlService.pauseFlowRun({
							flowRunId: flowRunId,
							clientCommandId: "pause_repair_admission",
							requestedBy: { actorId: "actor_captain" },
						});
					},
				},
			},
		).then(
			(result) => ({ result, error: undefined }),
			(error: unknown) => ({ result: undefined, error }),
		);
		await expect
			.poll(
				() => (flowRunId ? readFreshFlow(db, flowRunId)?.status : undefined),
				{ message: "Repair pause must be durable" },
			)
			.toBe("paused");
		const repair = readNodeRunRows(db, flowRunId).find(
			(node) => node.graph_node_id === "writer" && node.attempt === 2,
		);
		expect(repair?.status).toBe("ready");
		expect(readFreshTurns(db, flowRunId).at(-1)).toMatchObject({
			status: "paused",
			started_at: null,
		});
		const before = readGuardChecks(db, flowRunId).filter(
			(fact) => fact.node_run_id === repair?.node_run_id,
		);
		expect(before).toHaveLength(2);
		expect(readModelCalls(db, flowRunId)).toHaveLength(1);
		await services.executionControlService.resumeFlowRun({
			flowRunId: flowRunId,
			clientCommandId: "continue_repair_admission",
			requestedBy: { actorId: "actor_captain" },
		});
		expect((await running).error).toBeInstanceOf(
			ExecutionIntentionalYieldError,
		);
		const result = await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		expect(result.terminalStatus).toBe("succeeded");
		const after = readGuardChecks(db, flowRunId).filter(
			(fact) =>
				fact.node_run_id === repair?.node_run_id &&
				fact.guard_id !== "output_guard",
		);
		expect(after).toEqual(before);
		expect(
			db.sqlite
				.prepare(
					"SELECT outcome FROM guard_policy_decisions WHERE node_run_id=?",
				)
				.all(repair?.node_run_id ?? "missing"),
		).toEqual([{ outcome: "allowed" }]);
		expect(readModelCalls(db, flowRunId)).toHaveLength(2);
	});

	it("provides actual Guard diagnostics once without publishing the rejected NodeResult", async () => {
		const rejected = "ordinary-candidate-runtime-sensitive-366";
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"output_redaction",
			outputGuardedAINodeGraph(),
		);
		const requests: ModelRequest[] = [];
		const run = await execute(
			db,
			"output_redaction",
			"output-redaction",
			[rejected, "ship"],
			{
				requests,
			},
		);

		expect(run.status).toBe("succeeded");
		expect(requests).toHaveLength(2);
		const repairRequest = JSON.stringify(requests[1]);
		expect(repairRequest).toContain("Expected one of ship.");
		expect(repairRequest).toContain("output_guard");
		expect(repairRequest).toContain("Required result:");
		expect(repairRequest).toContain("ship");
		expect(repairRequest).not.toContain("Original node task:");
		expect(repairRequest).not.toContain("Current turn instruction:");
		expect(repairRequest).toContain("Guard reason:");
		expect(repairRequest).toContain("Observed result:");
		expect(repairRequest).toContain(rejected);
		const original = outputGuardedAINodeGraph().nodes.find(
			(node) => node.kind === "AINode",
		);
		if (original?.kind !== "AINode")
			throw new Error("Missing original assignment");
		const requestText =
			requests[1]?.input.map((item) => item.text).join("\n") ?? "";
		// The assignment is in the node tasks, once; the visits' messages do not repeat it.
		expect(requestText.split(original.config.initial_prompt)).toHaveLength(2);
		expect(requestText.split("Guard: output_guard")).toHaveLength(2);
		const repairItem = readConversationItems(db, run.flowRunId).find(
			(item) => item.item_kind === "system" && item.text_body !== null,
		);
		expect(repairItem?.text_body).toContain("Expected one of ship.");
		expect(repairItem?.text_body).toContain(rejected);
		expect(
			JSON.stringify(readGuardChecks(db, run.flowRunId)),
		).not.toContain(rejected);
		expect(
			JSON.stringify(readNodeResults(db, run.flowRunId)),
		).not.toContain(rejected);
	});

	it("repairs an AINode OutputGuard failure with a fresh repair turn and records only the repaired result", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"output_repair",
			outputGuardedAINodeGraph(),
		);
		const run = await execute(db, "output_repair", "output-repair", [
			"draft",
			"ship",
		]);

		expect(run.status).toBe("succeeded");
		expect(resultTexts(db, run.flowRunId, "writer")).toEqual(["ship"]);
		const checks = readGuardChecks(db, run.flowRunId);
		expect(checks.map((row) => row.outcome)).toEqual(["failed", "passed"]);
		expect(json(checks[0]?.result_json)).toMatchObject({
			reason: "Expected one of ship.",
			repair: {
				selected: true,
				kind: "repair_current_node",
				repair_attempt: 1,
			},
		});
		const turns = readFreshTurns(db, run.flowRunId);
		expect(turns.map((row) => row.status)).toEqual(["failed", "completed"]);
		expect(turns[1]?.conversation_id).toBe(turns[0]?.conversation_id);
		expect(turns[1]?.parent_turn_id).toBe(turns[0]?.turn_id);
		expect(
			readNodeRunRows(db, run.flowRunId)
				.filter((row) => row.graph_node_id === "writer")
				.map((row) => ({ attempt: row.attempt, status: row.status })),
		).toEqual([
			{ attempt: 1, status: "failed" },
			{ attempt: 2, status: "succeeded" },
		]);
		expect(readModelCalls(db, run.flowRunId)).toHaveLength(2);
	});

	it("fails the Flow after the automatic output repair budget is exhausted", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "output_budget", outputGuardedAINodeGraph());
		const run = await execute(db, "output_budget", "output-budget", ["draft", "draft", "ship"],
			{ runtimeLimits: { maxRepairAttemptsPerNode: 1 } });
		expect(run.status).toBe("failed");
		expect(run.lastStep).toMatchObject({ kind: "terminal", status: "failed" });
		expect(readFreshFlow(db, run.flowRunId)).toMatchObject({ status: "failed" });
		expect(resultTexts(db, run.flowRunId, "writer")).toEqual([]);
		expect(readFreshTurns(db, run.flowRunId).map((turn) => turn.status)).toEqual(["failed", "failed"]);
		const checks = readGuardChecks(db, run.flowRunId);
		expect(checks.map((row) => row.outcome)).toEqual(["failed", "failed"]);
		expect(checks.filter((row) => selectedRepair(row.result_json))).toHaveLength(1);
		expect(readModelCalls(db, run.flowRunId)).toHaveLength(2);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM events WHERE event_type='node_run.recovery_eligible'").get()).toEqual({ total: 0 });
	});

	it("repairs a downstream InputGuard failure by retrying the predecessor AINode", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"input_predecessor",
			predecessorAINodeGraph("input"),
		);
		const run = await execute(
			db,
			"input_predecessor",
			"input-predecessor",
			["draft", "ship"],
			{
				extraHandlers: [createEchoToolHandler()],
			},
		);

		expect(run.status).toBe("succeeded");
		expect(resultTexts(db, run.flowRunId, "producer")).toEqual([
			"draft",
			"ship",
		]);
		expect(resultTexts(db, run.flowRunId, "consume")).toEqual(["consumed"]);
		assertPredecessorRepair(db, run.flowRunId, "input_guard");
	});

	it("repairs a downstream incoming_contract failure by retrying the predecessor AINode", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"contract_predecessor",
			predecessorAINodeGraph("contract"),
		);
		const run = await execute(
			db,
			"contract_predecessor",
			"contract-predecessor",
			["draft", "ship"],
			{
				extraHandlers: [createEchoToolHandler()],
			},
		);

		expect(run.status).toBe("succeeded");
		expect(resultTexts(db, run.flowRunId, "producer")).toEqual([
			"draft",
			"ship",
		]);
		expect(resultTexts(db, run.flowRunId, "consume")).toEqual(["consumed"]);
		assertPredecessorRepair(db, run.flowRunId, "incoming_contract");
	});

	it("fails without user recovery selection after the InputGuard repair budget is exhausted", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"input_budget",
			predecessorAINodeGraph("input"),
		);
		const run = await execute(
			db,
			"input_budget",
			"input-budget",
			["draft", "draft", "ship"],
			{
				extraHandlers: [createEchoToolHandler()],
				runtimeLimits: { maxRepairAttemptsPerNode: 1 },
			},
		);

		expect(run.status).toBe("failed");
		const checks = readGuardChecks(db, run.flowRunId);
		expect(checks.map((row) => row.outcome)).toEqual(["failed", "failed"]);
		expect(
			checks.filter((row) => selectedRepair(row.result_json)),
		).toHaveLength(1);
		expect(resultTexts(db, run.flowRunId, "producer")).toEqual([
			"draft",
			"draft",
		]);
		expect(resultTexts(db, run.flowRunId, "consume")).toEqual([]);
		expect(readTypeScriptExecutions(db, run.flowRunId)).toHaveLength(0);
		expect(readFreshFlow(db, run.flowRunId)).toMatchObject({
			status: "failed",

		});
		expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM events WHERE event_type='node_run.recovery_eligible'").get()).toEqual({ total: 0 });
	});

	

	

	

	

	

	

	

	

	it("does not auto-repair a non-AINode predecessor after downstream InputGuard failure", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"unsafe_predecessor",
			toolToToolGuardGraph(),
		);
		const run = await execute(
			db,
			"unsafe_predecessor",
			"unsafe-predecessor",
			[],
			{
				extraHandlers: [createEchoToolHandler()],
			},
		);

		expect(run.status).toBe("failed");
		const checks = readGuardChecks(db, run.flowRunId);
		expect(checks).toHaveLength(1);
		expect(json(checks[0]?.result_json)).toMatchObject({
			reason: "Expected one of ship.",
			failing_input: {
				source_node_id: "producer",
				edge_id: "e_producer_consume",
			},
			repair: { selected: false, kind: "fail_node" },
		});
		expect(resultTexts(db, run.flowRunId, "producer")).toEqual(["draft"]);
		expect(resultTexts(db, run.flowRunId, "consume")).toEqual([]);
		expect(readNodeRunRows(db, run.flowRunId)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					graph_node_id: "producer",
					attempt: 1,
					status: "succeeded",
				}),
				expect.objectContaining({
					graph_node_id: "consume",
					attempt: 1,
					status: "failed",
				}),
			]),
		);
	});

	it("fails closed for ToolNode and ShellNode predecessors after downstream InputGuard failure", async () => {
		const cases = [
			{
				id: "tool_predecessor",
				graph: toolToTypeScriptGuardGraph(),
				handler: createEchoToolHandler(),
				toolId: "tool:test.echo",
			},
			{
				id: "shell_predecessor",
				graph: shellToTypeScriptGuardGraph(),
				handler: createFakeShellToolHandler(),
				toolId: "tool:shell.exec",
			},
		] as const;
		for (const testCase of cases) {
			const db = await openTempSessionDb();
			await persistCompiledGraph(db, testCase.id, testCase.graph);
			const run = await execute(db, testCase.id, testCase.id, [], {
				extraHandlers: [testCase.handler],
			});
			expect(run.status).toBe("failed");
			const check = readGuardChecks(db, run.flowRunId)[0];
			expect(check).toMatchObject({
				guard_id: "input_guard",
				outcome: "failed",
			});
			expect(selectedRepair(check?.result_json)).toBe(false);
			expect(readToolInvocations(db, run.flowRunId)).toMatchObject([
				{ tool_id: testCase.toolId, outcome: "success" },
			]);
			expect(readTypeScriptExecutions(db, run.flowRunId)).toHaveLength(0);
			expect(resultTexts(db, run.flowRunId, "producer")).toHaveLength(1);
			expect(resultTexts(db, run.flowRunId, "consume")).toHaveLength(0);
		}
	});
});

type Services = ReturnType<typeof createCurrentTestFlowServices>;
type ExecuteOptions = {
	requests?: ModelRequest[];
	extraHandlers?: readonly ToolHandler<JsonValue>[];
	runtimeLimits?: Parameters<
		typeof createCurrentTestFlowServices
	>[0]["runtimeLimits"];
	onServices?: (services: Services) => void;
	serviceOptions?: Pick<
		Parameters<typeof createCurrentTestFlowServices>[0],
		| "policyResolver"
		| "beforeFlowExecutionStart"
		| "afterFlowExecutionStart"
		| "guard"
	>;
};

async function execute(
	db: Parameters<typeof createCurrentTestFlowServices>[0]["db"],
	graphVersionId: string,
	idPrefix: string,
	completions: readonly (string | Error)[],
	options: ExecuteOptions = {},
): Promise<{
	flowRunId: string;
	status?: string;
	lastStep?: unknown;
	services: Services;
}> {
	const clock = createDeterministicClock({
		now: "2026-05-21T10:00:00.000Z",
		step_ms: 1,
	});
	let completion = 0;
	const services = createCurrentTestFlowServices({
		db,
		...options.serviceOptions,
		ids: createDeterministicIdSource(idPrefix),
		now: () => clock.tick(),
		...(options.runtimeLimits ? { runtimeLimits: options.runtimeLimits } : {}),
		...(options.extraHandlers ? { extraHandlers: options.extraHandlers } : {}),
		modelCompletion: ({ request }) => {
			options.requests?.push(request);
			const value =
				completions[Math.min(completion, completions.length - 1)] ?? "draft";
			completion += 1;
			if (value instanceof Error) throw value;
			return value;
		},
	});
	options.onServices?.(services);
	const started = await services.flowRunService.startGraphVersionRun({
		graphVersionId,
		clientCommandId: `command_${idPrefix}`,
		requestedBy: {
			actorId: "actor_captain",
			conversationId: `conversation_${idPrefix}`,
			turnId: `turn_${idPrefix}`,
		},
	});
	const drained = await services.drainSchedulerUntilIdle({
		flowRunId: started.flowRunId,
	});
	return {
		flowRunId: started.flowRunId,
		status: drained.terminalStatus,
		lastStep: drained.steps.at(-1),
		services,
	};
}

function assertPredecessorRepair(
	db: Parameters<typeof readGuardChecks>[0],
	flowRunId: string,
	guardId: string,
): void {
	const checks = readGuardChecks(db, flowRunId);
	expect(checks.map((row) => row.outcome)).toEqual(["failed", "passed"]);
	expect(json(checks[0]?.result_json)).toMatchObject({
		reason: "Expected one of ship.",
		repair: {
			selected: true,
			kind: "repair_predecessor",
			source_graph_node_id: "producer",
			target_graph_node_id: "consume",
		},
	});
	expect(checks.map((row) => row.guard_id)).toEqual([guardId, guardId]);
	const turns = readFreshTurns(db, flowRunId);
	expect(turns).toHaveLength(2);
	expect(turns[1]?.conversation_id).toBe(turns[0]?.conversation_id);
	expect(turns[1]?.parent_turn_id).toBe(turns[0]?.turn_id);
	const runs = readNodeRunRows(db, flowRunId);
	expect(
		runs
			.filter((row) => row.graph_node_id === "producer")
			.map((row) => row.attempt),
	).toEqual([1, 2]);
	expect(
		runs
			.filter((row) => row.graph_node_id === "consume")
			.map((row) => row.attempt),
	).toEqual([1, 2]);
	expect(readModelCalls(db, flowRunId)).toHaveLength(2);
}

function resultTexts(
	db: Parameters<typeof readNodeResults>[0],
	flowRunId: string,
	graphNodeId: string,
): Array<string | null> {
	return readNodeResults(db, flowRunId)
		.filter((row) => row.graph_node_id === graphNodeId)
		.map((row) => typeof row.value === "string" ? row.value : (row.value as { text: string }).text);
}

function selectedRepair(value: string | null | undefined): boolean {
	const parsed = json(value) as { repair?: { selected?: boolean } } | undefined;
	return parsed?.repair?.selected === true;
}

function json(value: string | null | undefined): JsonValue | undefined {
	return value ? (JSON.parse(value) as JsonValue) : undefined;
}

function outputGuardedAINodeGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("writer", {
			context_mode: "fresh",
			initial_prompt: "Return the release verdict.",
			output_guard: enumGuard("control"),
		})
		.end("end")
		.edge("e_start_writer", "start", "writer")
		.edge("e_writer_end", "writer", "end")
		.build();
}

function admittedRepairGraph(kind: "output" | "predecessor") {
	const builder = createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("seed", { code: 'return "ship";' })
		.aiNode("writer", {
			context_mode: "fresh",
			initial_prompt: "Return draft, then ship after actual Guard feedback.",
			input_guard: enumGuard("control"),
			incoming_contract: { kind: "enum", values: ["ship"] },
			...(kind === "output" ? { output_guard: enumGuard("control") } : {}),
		})
		.end("end")
		.edge("start_seed", "start", "seed")
		.edge("seed_writer", "seed", "writer");
	if (kind === "predecessor")
		builder
			.toolNode("consume", {
				tool_name: "tool:test.echo",
				input: { text: "consumed" },
				input_guard: enumGuard("writer"),
			})
			.edge("writer_consume", "writer", "consume")
			.edge("consume_end", "consume", "end");
	else builder.edge("writer_end", "writer", "end");
	const draft = builder.build();
	const writer = draft.nodes.find((node) => node.graph_node_id === "writer");
	if (!writer) throw new Error("Missing repair writer fixture");
	writer.ability_request = {
		id: "writer_only",
		tools: {
			toolIds: { allow: ["tool:ai_node.complete", "tool:ai_node.fail"] },
		},
	};
	return draft;
}

function predecessorAINodeGraph(kind: "input" | "contract") {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("producer", {
			context_mode: "fresh",
			initial_prompt: "Return ship or draft.",
		})
		.toolNode("consume", {
			tool_name: "tool:test.echo",
			input: { text: "consumed" },
			...(kind === "input"
				? { input_guard: enumGuard("producer") }
				: { incoming_contract: { kind: "enum" as const, values: ["ship"] } }),
		})
		.end("end")
		.edge("e_start_producer", "start", "producer")
		.edge("e_producer_consume", "producer", "consume")
		.edge("e_consume_end", "consume", "end")
		.build();
}

function toolToToolGuardGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.toolNode("producer", {
			tool_name: "tool:test.echo",
			input: { text: "draft" },
		})
		.toolNode("consume", {
			tool_name: "tool:test.echo",
			input: { text: "consumed" },
			input_guard: enumGuard("producer"),
		})
		.end("end")
		.edge("e_start_producer", "start", "producer")
		.edge("e_producer_consume", "producer", "consume")
		.edge("e_consume_end", "consume", "end")
		.build();
}

function toolToTypeScriptGuardGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.toolNode("producer", {
			tool_name: "tool:test.echo",
			input: { text: "draft" },
		})
		.typeScriptNode("consume", {
			code: "return ctx.inputs.producer.text.trim()",
			input_guard: enumGuard("producer"),
		})
		.end("end")
		.edge("e_start_producer", "start", "producer")
		.edge("e_producer_consume", "producer", "consume")
		.edge("e_consume_end", "consume", "end")
		.build();
}

function shellToTypeScriptGuardGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.shellNode("producer", {
			command: "echo draft",
			cwd: "/workspace",
			timeout_ms: 1000,
		})
		.typeScriptNode("consume", {
			code: "return ctx.inputs.producer.text.trim()",
			input_guard: enumGuard("producer"),
		})
		.end("end")
		.edge("e_start_producer", "start", "producer")
		.edge("e_producer_consume", "producer", "consume")
		.edge("e_consume_end", "consume", "end")
		.build();
}

function enumGuard(
	source: "control" | "producer" | "writer",
	values = ["ship"],
) {
	return {
		expression: {
			kind: "check" as const,
			checker: {
				kind: "enum" as const,
				input:
					source === "control"
						? ({ kind: "control_handoff" } as const)
						: ({ kind: "data_input", source_node_id: source } as const),
				values,
			},
		},
	};
}
