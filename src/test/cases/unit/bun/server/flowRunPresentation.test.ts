import { readFlowRunPageWithSummaryParity as readFlowRunPage } from "../../../../support/fixtures/server/flowSummaryParity";
import { describe, expect, it } from "vitest";
import {
	ensureCaptainSessionFacts,
	readOperationDetail,
	readSessionPage,
	type AppServerContext,
} from "../../../../../server";
import {
	attemptSymbol,
	nodeRunsWaitingForUser,
	projectFlowRunVisits,
	readableFlowRunValue,
} from "../../../../../server/flowRuns/flowRunPresentation";
import { normalizeNodeFailure } from "../../../../../server/flowRuns/nodeFailure";
import { foldRunningSteps } from "../../../../../server/flowRuns/flowRunNodeLifecycle";
import { nodeRunSummaryDTO } from "../../../../../server/flowRuns/flowRunPageDtos";
import {
	createGraphWithSnapshot,
	createNodeRun,
	listInputRequestsSync,
	publishOutputNode,
	publishNodeResult,
	startNodeRun,
	type GuardCheckRow,
	type NodeRunRow,
} from "../../../../../storage";
import {
	buildOutputDraftGraph,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

describe("FlowRun presentation", () => {
	it.each(["Landscape", "Landscape ".repeat(1_200)])(
		"exposes an actual InputNode question and bounded durable answer/output across reload (%#)",
		async (answer) => {
			const db = await openTempSessionDb("flow-presentation");
			await ensureCaptainSessionFacts(db, undefined, undefined);
			const graph = createGraphFixtureBuilder()
				.start("start")
				.inputNode("ask", {
					prompt: "Which orientation should the picture use?",
					answer_label: "Orientation",
				})
				.outputNode("report")
				.end("end")
				.edge("a", "start", "ask")
				.edge("b", "ask", "report")
				.edge("c", "report", "end")
				.build();
			createGraphWithSnapshot(db, {
				graph_id: "graph_presentation",
				graph_snapshot_id: "snapshot_presentation",
				graph_json: graphSnapshotDocument(graph),
			});
			const runtime = createCurrentTestFlowServices({
				db,
				ids: createDeterministicIdSource("presentation"),
			});
			const context: AppServerContext = {
				db,
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				flowRunService: runtime.flowRunService,
				flowRuntimeService: runtime.flowRuntimeService,
			};
			const started = await runtime.flowRunService.startGraphVersionRun({
				graphId: "graph_presentation",
				graphVersionId: "snapshot_presentation",
				clientCommandId: "start",
				requestedBy: { actorId: "actor_captain" },
			});
			await runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			const pending = await readFlowRunPage(context, started.flowRunId);
			expect(pending?.presentation?.input_requests).toHaveLength(1);
			const request = pending!.presentation!.input_requests[0]!;
			expect(request).toMatchObject({
				graph_node_id: "ask",
				status: "pending",
				question: "Which orientation should the picture use?",
				answer_label: "Orientation",
			});
			expect(
				pending?.presentation?.visits.map((visit) => visit.graph_node_id),
			).toEqual(["ask"]);
			const answered = await runtime.executionControlService.answerInputRequest({
				inputRequestId: request.input_request_id,
				clientCommandId: "answer",
				answer,
				requestedBy: { actorId: "actor_captain" },
			});
			expect(answered.status).not.toBe("failed");
			await runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			const completed = await readFlowRunPage(context, started.flowRunId);
			expect(completed).toMatchObject({
				flow_status: "succeeded",
				presentation: {
					run_index: 1,
					input_requests: [
						{
							input_request_id: request.input_request_id,
							status: "answered",
							answer_preview: { truncated: answer.length > 8_000 },
						},
					],
					outputs: [
						{
							text:
								answer.slice(0, 16_000),
							truncated: answer.length > 16_000,
						},
					],
				},
			});
			const preview =
				completed?.presentation?.input_requests[0]?.answer_preview;
			expect(preview?.text.length).toBeLessThanOrEqual(8_001);
			if (answer.length <= 8_000) expect(preview?.text).toBe(answer);
			else expect(preview?.text).not.toBe(answer);
			expect(
				await readOperationDetail(context, request.input_request_id),
			).toMatchObject({
				status: "ok",
				view: {
					kind: "input",
					input_request_id: request.input_request_id,
					answer_value: answer,
				},
			});
			expect(await listInputRequestsSync(db, started.flowRunId)).toHaveLength(1);
			expect(
				db.sqlite
					.prepare(
						"SELECT COUNT(*) AS total FROM commands WHERE command_type='captain.send_message'",
					)
					.get(),
			).toEqual({ total: 0 });
			const reopened = await reopenTempSessionDb(db);
			const reloaded = await readFlowRunPage(
				{ ...context, db: reopened },
				started.flowRunId,
			);
			expect(reloaded?.presentation).toEqual(completed?.presentation);
			const session = await readSessionPage({ ...context, db: reopened });
			expect(session.graphs[0]?.latest_flow_run).toMatchObject({
				flow_run_id: started.flowRunId,
				graph_version_id: "snapshot_presentation",
				status: "succeeded",
			});
			expect(session.recent_flow_runs?.[0]?.flow_run_id).toBe(
				started.flowRunId,
			);
		},
		testTime(60_000),
	);

	it("keeps guard repair in its original visit as readiness changes and separates later loop arrivals", () => {
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("work", {
				initial_prompt: "Work",
				context_mode: "fresh",
				output_guard: {
					expression: {
						kind: "check",
						checker: {
							kind: "enum",
							input: { kind: "control_handoff" },
							values: ["bun test"],
						},
					},
				},
			})
			.end("end")
			.edge("a", "start", "work")
			.edge("b", "work", "end")
			.build();
		const context = {
			projectRoot: "/workspace",
			sessionId: "session",
		} as AppServerContext;
		const row = (
			id: string,
			attempt: number,
			status: string,
			ready?: number,
		): NodeRunRow => ({
			node_run_id: id,
			flow_run_id: "flow",
			graph_node_id: "work",
			attempt,
			status,
			ready_event_seq: ready,
			created_at: `2026-09-14T01:00:0${attempt}.000Z`,
			updated_at: `2026-09-14T01:00:0${attempt}.000Z`,
		});
		const runs = [
			row("first", 1, "failed", 10),
			row("repair", 2, "ready", 21),
			row("later-loop", 3, "succeeded", 40),
		];
		runs[0]!.error_json = {
			guard_id: "output_guard",
			message: "Result must name the test command.",
		};
		const guardChecks: GuardCheckRow[] = [{
			guard_check_id: "guard_first_output",
			flow_run_id: "flow",
			node_run_id: "first",
			graph_version_id: "snapshot",
			graph_node_id: "work",
			attempt: 1,
			guard_id: "output_guard",
			outcome: "failed",
			result_json: {
				ok: false,
				reason: "Result must name the test command.",
				repair: { selected: true, kind: "self", target_graph_node_id: "work", repair_attempt: 1 },
			},
			created_at: runs[1]!.created_at,
		}];
		const input = {
			graph,
			flow: {
				flow_run_id: "flow",
				graph_id: "graph",
				graph_version_id: "snapshot",
				status: "running",
				active: true,
				created_at: runs[0]!.created_at,
				updated_at: runs[0]!.updated_at,
			},
			snapshot: {
				graph_version_id: "snapshot",
				graph_id: "graph",
				revision_ordinal: 1,
				name: "Work",
				execution_profile_json: {
					rerun: "safe" as const,
					recovery: "resume" as const,
					reason: "Test",
				},
				graph_payload_json: graph,
				created_at: runs[0]!.created_at,
			},
			runs,
			summaries: runs.map((run) =>
				nodeRunSummaryDTO(run, {
					executionState: run.status === "failed" ? "failed" : "ran",
				}),
			),
			results: [],
			outputs: [],
			guardChecks,
		};
		// Output-guard self-repair names the failed check; it has no upstream
		// triggering run or published producer result (guard-repair-writer).
		const links = [
			{
				node_run_id: "repair",
				previous_node_run_id: "first",
				kind: "guard_repair" as const,
				cause_event_seq: 20,
				guard_check_id: "guard_first_output",
			},
		];
		const before = projectFlowRunVisits(context, input, [], links);
		expect(
			before.map((visit) => [
				visit.visit_id,
				visit.visit_no,
				visit.attempts.map((attempt) => attempt.node_run_id),
			]),
		).toEqual([
			["first", 1, ["first", "repair"]],
			["later-loop", 2, ["later-loop"]],
		]);
		expect(before[0]?.status).toBe("ready");
		expect(before[0]?.attempts[1]).toMatchObject({
			cause: "guard_repair",
			label: "repair 1/2",
		});
		// A later readiness coordinate (for example after a tool wait) does not
		// change the attempt's causal predecessor or its visit.
		runs[1]!.status = "running";
		runs[1]!.ready_event_seq = 31;
		input.summaries = runs.map((run) =>
			nodeRunSummaryDTO(run, { executionState: "ran" }),
		);
		const after = projectFlowRunVisits(context, input, [], links);
		expect(after.map((visit) => [
			visit.visit_id,
			visit.visit_no,
			visit.attempts.map((attempt) => attempt.node_run_id),
		])).toEqual([
			["first", 1, ["first", "repair"]],
			["later-loop", 2, ["later-loop"]],
		]);
		expect(after[0]?.status).toBe("running");
		expect(after[0]?.attempts[1]?.cause).toBe("guard_repair");
	});

	it("normalizes every recorded error_json shape into one readable failure", () => {
		const context = {
			projectRoot: "/workspace",
			sessionId: "session",
		} as AppServerContext;
		// AINode model failure / ai_node.fail: diagnostics list without a top-level message.
		expect(
			normalizeNodeFailure({
				diagnostics: [
					{
						code: "MODEL_CALL_FAILED",
						message: "Our servers are currently overloaded. Please try again later.",
					},
				],
			}),
		).toMatchObject({
			kind: "model_error",
			code: "MODEL_CALL_FAILED",
			message: "Our servers are currently overloaded. Please try again later.",
		});
		expect(
			normalizeNodeFailure({
				diagnostics: [{ code: "AI_NODE_FAIL_CALLED", message: "Cannot satisfy this regular expression." }],
			}),
		).toMatchObject({ kind: "model_gave_up", message: "Cannot satisfy this regular expression." });
		// Output guard rejection: guard_id + message, no code.
		expect(
			normalizeNodeFailure({
				guard_id: "output_guard",
				message: "Result must name the test command.",
			}),
		).toEqual({
			kind: "output_guard",
			code: "guard_rejected",
			message: "Result must name the test command.",
			guard_id: "output_guard",
		});
		// Admission rejection: incoming_contract with expected/actual.
		expect(
			normalizeNodeFailure({
				message: "Expected digits only.",
				graph_node_id: "output",
				node_run_id: "node_output",
				guard_id: "incoming_contract",
				expected: "digits",
				actual: "cat",
			}),
		).toEqual({
			kind: "input_guard",
			code: "guard_rejected",
			message: "Expected digits only.",
			guard_id: "incoming_contract",
			expected: "digits",
			actual: "cat",
		});
		// Policy denial: message + graph_node_id, nothing else.
		expect(
			normalizeNodeFailure({
				message: "Node admission was denied by its ability policy.",
				graph_node_id: "shell",
				node_run_id: "node_shell",
			}),
		).toMatchObject({ kind: "policy_denied" });
		// TypeScript / Decision: flattened diagnostics + message.
		expect(
			normalizeNodeFailure({
				message: "boom",
				name: "Error",
				stack: "Error: boom\n    at /workspace/src/a.ts:1:1",
				graph_node_id: "script",
				node_run_id: "node_script",
				diagnostics: { message: "boom", name: "Error" },
			}),
		).toEqual({ kind: "runtime_exception", code: "Error", message: "boom" });
		expect(
			normalizeNodeFailure({
				code: "decision_no_matching_edge",
				message: "Decision returned 3, which matches no outgoing edge.",
				decision_value: 3,
			}),
		).toMatchObject({ kind: "no_branch" });
		// ToolNode / Shell: ToolError.
		expect(
			normalizeNodeFailure({
				code: "CHECKER_TIMEOUT",
				message: "The checker timed out.",
				token: "SECRET_VALUE",
			}),
		).toEqual({
			kind: "tool_error",
			code: "CHECKER_TIMEOUT",
			message: "The checker timed out.",
		});
		expect(
			normalizeNodeFailure({
				code: "shell_command_failed",
				message: "Command exited with exit code 2.",
			}),
		).toMatchObject({ kind: "shell_exit" });
		// Runtime exception written by normalizedNodeExceptionValue.
		expect(
			normalizeNodeFailure({
				message: "ENOENT: /Users/private-person/missing.txt",
				name: "Error",
				stack: "Error: ENOENT",
			}),
		).toEqual({
			kind: "runtime_exception",
			code: "Error",
			message: "ENOENT: /Users/private-person/missing.txt",
		});
		// cancelled / interrupted write nothing.
		expect(normalizeNodeFailure(undefined)).toBeUndefined();
		const value = readableFlowRunValue({
			orientation: "Landscape",
			access_token: "SECRET_VALUE",
		});
		expect(value).toContain("orientation: Landscape");
		expect(value).toContain("SECRET_VALUE");
		expect(value).not.toContain('{"');
	});

	it("computes attempt symbols, durations, labels, guard marks and repair lineage on the server", () => {
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("fix", { label: "Fix", initial_prompt: "Fix", context_mode: "fresh" })
			.outputNode("verify", { label: "Verify" })
			.end("end")
			.edge("a", "start", "fix")
			.edge("b", "fix", "verify")
			.edge("c", "verify", "end")
			.build();
		const context = {
			projectRoot: "/workspace",
			sessionId: "session",
		} as AppServerContext;
		const at = (second: number) =>
			`2026-09-14T01:00:${String(second).padStart(2, "0")}.000Z`;
		const row = (
			id: string,
			node: string,
			attempt: number,
			status: string,
			extra: Partial<NodeRunRow> = {},
		): NodeRunRow => ({
			node_run_id: id,
			flow_run_id: "flow",
			graph_node_id: node,
			attempt,
			status,
			created_at: at(0),
			updated_at: at(0),
			...extra,
		});
		const runs = [
			row("fix-1", "fix", 1, "succeeded", {
				ready_event_seq: 10,
				started_at: at(0),
				terminal_at: at(12),
			}),
			row("verify-1", "verify", 1, "failed", {
				ready_event_seq: 20,
				started_at: at(12),
				terminal_at: at(12),
				error_json: {
					message: "Input must be digits only.",
					graph_node_id: "verify",
					node_run_id: "verify-1",
					guard_id: "incoming_contract",
					expected: "digits",
					actual: "a cat sentence",
				},
			}),
			row("fix-2", "fix", 2, "succeeded", {
				ready_event_seq: 30,
				started_at: at(13),
				terminal_at: at(22),
			}),
			row("verify-2", "verify", 2, "succeeded", {
				ready_event_seq: 40,
				started_at: at(22),
				terminal_at: at(23),
			}),
			row("fix-3", "fix", 3, "cancelled", {
				ready_event_seq: 50,
				started_at: at(30),
				terminal_at: at(43),
			}),
		];
		const guardCheck = (
			id: string,
			nodeRunId: string,
			node: string,
			attempt: number,
			outcome: GuardCheckRow["outcome"],
			result?: GuardCheckRow["result_json"],
		): GuardCheckRow => ({
			guard_check_id: id,
			flow_run_id: "flow",
			node_run_id: nodeRunId,
			graph_version_id: "snapshot",
			graph_node_id: node,
			attempt,
			guard_id: "incoming_contract",
			outcome,
			result_json: result,
			created_at: at(12),
		});
		const input = {
			graph,
			flow: {
				flow_run_id: "flow",
				graph_id: "graph",
				graph_version_id: "snapshot",
				status: "running",
				active: true,
				created_at: at(0),
				updated_at: at(0),
			},
			snapshot: {
				graph_version_id: "snapshot",
				graph_id: "graph",
				revision_ordinal: 1,
				name: "Fix and verify",
				execution_profile_json: {
					rerun: "safe" as const,
					recovery: "resume" as const,
					reason: "Test",
				},
				graph_payload_json: graph,
				created_at: at(0),
			},
			runs,
			summaries: runs.map((run) =>
				nodeRunSummaryDTO(run, {
					executionState:
						run.status === "failed"
							? "failed"
							: run.node_run_id === "verify-2"
								? "completed"
								: "ran",
				}),
			),
			results: [],
			outputs: [],
			guardChecks: [
				guardCheck("g1", "verify-1", "verify", 1, "failed", {
					ok: false,
					reason: "Input must be digits only. See /workspace/notes/spec.md",
					repair: {
						selected: true,
						kind: "upstream_ai_node",
						target_graph_node_id: "verify",
						source_graph_node_id: "fix",
						repair_attempt: 1,
					},
				}),
				guardCheck("g2", "verify-2", "verify", 2, "passed", { ok: true }),
			],
		};
		const links = [
			{
				node_run_id: "fix-2",
				previous_node_run_id: "fix-1",
				kind: "guard_repair" as const,
				cause_event_seq: 21,
				guard_check_id: "g1",
				triggering_node_run_id: "verify-1",
			},
			{
				node_run_id: "verify-2",
				previous_node_run_id: "verify-1",
				kind: "guard_recheck" as const,
				cause_event_seq: 31,
			},
		];
		const visits = projectFlowRunVisits(context, input, [], links);
		expect(visits.map((visit) => visit.visit_id)).toEqual(["fix-1", "verify-1", "fix-3"]);
		const [fix, verify, fixAgain] = visits;
		expect(fix?.ended_at).toBe(at(22));
		expect(
			fix?.attempts.map((attempt) => [
				attempt.node_run_id,
				attempt.symbol,
				attempt.duration_ms,
				attempt.label,
				attempt.repair_requested_by_label,
			]),
		).toEqual([
			["fix-1", "ran", 12_000, undefined, undefined],
			["fix-2", "ran", 9_000, "repair for Verify", "Verify"],
		]);
		expect(fix?.attempts[1]?.detail_line).toContain("repair requested by Verify");
		const rejected = verify?.attempts[0];
		expect(rejected).toMatchObject({
			symbol: "failed",
			duration_ms: 0,
			label: "input guard",
			error: {
				kind: "input_guard",
				guard_id: "incoming_contract",
				message: "Input must be digits only.",
				expected: "digits",
				actual: "a cat sentence",
			},
			guard: {
				incoming_contract: "failed",
				reason: "Input must be digits only. See /workspace/notes/spec.md",
				repair_attempt: 1,
				max_repair_attempts: 2,
			},
		});
		expect(rejected?.summary).toBe("input guard: Input must be digits only.");
		expect(rejected?.detail_line).toContain("Input guard failed: Input must be digits only. See /workspace/notes/spec.md");
		expect(rejected?.detail_line).toContain("repair 1 of 2");
		expect(JSON.stringify(rejected)).toContain("/workspace/notes/spec.md");
		expect(verify?.attempts[1]).toMatchObject({
			symbol: "done",
			duration_ms: 1_000,
			label: "re-check",
			guard: { incoming_contract: "passed" },
		});
		expect(verify?.ended_at).toBe(at(23));
		expect(fixAgain?.attempts[0]).toMatchObject({
			symbol: "stopped",
			label: "stopped",
			duration_ms: 13_000,
		});
		expect(fixAgain?.attempts[0]?.paused_after).toBeUndefined();

		const paused = projectFlowRunVisits(
			context,
			{ ...input, flow: { ...input.flow, status: "paused" } },
			[],
			links,
		);
		// Only the most recently settled attempt marks where the Flow paused;
		// earlier completed visits stay unmarked.
		expect(paused.map((visit) => visit.attempts.at(-1)?.paused_after)).toEqual([
			undefined,
			undefined,
			true,
		]);
	});

	it("labels an output guard failure without a planned repair as out of repairs", () => {
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("fix", { label: "Fix", initial_prompt: "Fix", context_mode: "fresh" })
			.end("end")
			.edge("a", "start", "fix")
			.edge("b", "fix", "end")
			.build();
		const context = { projectRoot: "/workspace", sessionId: "session" } as AppServerContext;
		const runs: NodeRunRow[] = [
			{
				node_run_id: "fix-1",
				flow_run_id: "flow",
				graph_node_id: "fix",
				attempt: 1,
				status: "failed",
				ready_event_seq: 10,
				created_at: "2026-09-14T01:00:00.000Z",
				updated_at: "2026-09-14T01:00:03.000Z",
				started_at: "2026-09-14T01:00:00.000Z",
				terminal_at: "2026-09-14T01:00:03.000Z",
				error_json: { guard_id: "output_guard", message: "Result must name the test command." },
			},
			{
				node_run_id: "fix-2",
				flow_run_id: "flow",
				graph_node_id: "fix",
				attempt: 2,
				status: "running",
				ready_event_seq: 20,
				created_at: "2026-09-14T01:00:03.000Z",
				updated_at: "2026-09-14T01:00:03.000Z",
				started_at: "2026-09-14T01:00:03.000Z",
			},
		];
		const guardChecks: GuardCheckRow[] = [
			{
				guard_check_id: "g1",
				flow_run_id: "flow",
				node_run_id: "fix-1",
				graph_version_id: "snapshot",
				graph_node_id: "fix",
				attempt: 1,
				guard_id: "output_guard",
				outcome: "failed",
				result_json: {
					ok: false,
					reason: "Result must name the test command.",
					repair: { selected: true, kind: "self", target_graph_node_id: "fix", repair_attempt: 2 },
				},
				created_at: "2026-09-14T01:00:03.000Z",
			},
		];
		const base = {
			graph,
			flow: {
				flow_run_id: "flow",
				graph_id: "graph",
				graph_version_id: "snapshot",
				status: "running",
				active: true,
				created_at: runs[0]!.created_at,
				updated_at: runs[0]!.updated_at,
			},
			snapshot: {
				graph_version_id: "snapshot",
				graph_id: "graph",
				revision_ordinal: 1,
				name: "Fix",
				execution_profile_json: { rerun: "safe" as const, recovery: "resume" as const, reason: "Test" },
				graph_payload_json: graph,
				created_at: runs[0]!.created_at,
			},
			results: [],
			outputs: [],
		};
		const withRepair = projectFlowRunVisits(
			context,
			{
				...base,
				runs,
				summaries: runs.map((run) =>
					nodeRunSummaryDTO(run, { executionState: run.status === "failed" ? "failed" : "ran" }),
				),
				guardChecks,
			},
			[],
			[
				{
					node_run_id: "fix-2",
					previous_node_run_id: "fix-1",
					kind: "guard_repair" as const,
					cause_event_seq: 11,
					guard_check_id: "g1",
				},
			],
		);
		expect(withRepair).toHaveLength(1);
		expect(
			withRepair[0]?.attempts.map((attempt) => [attempt.symbol, attempt.label, attempt.duration_ms]),
		).toEqual([
			["failed", "output guard", 3_000],
			["running", "repair 2/2", undefined],
		]);
		expect(withRepair[0]?.attempts[0]?.guard).toEqual({
			output_guard: "failed",
			reason: "Result must name the test command.",
			repair_attempt: 2,
			max_repair_attempts: 2,
		});
		expect(withRepair[0]?.ended_at).toBeUndefined();

		const exhausted = projectFlowRunVisits(
			context,
			{
				...base,
				runs: [runs[0]!],
				summaries: [nodeRunSummaryDTO(runs[0]!, { executionState: "failed" })],
				guardChecks: [
					{
						...guardChecks[0]!,
						result_json: {
							ok: false,
							reason: "Result must name the test command.",
							repair: { selected: false, kind: "self", target_graph_node_id: "fix" },
						},
					},
				],
			},
			[],
			[],
		);
		expect(exhausted[0]?.attempts[0]?.label).toBe("output guard · no repairs left");
		expect(exhausted[0]?.attempts[0]?.detail_line).toBe(
			"Output guard failed: Result must name the test command. · no automatic repair left",
		);
	});

	it("reads the repair number of a repair attempt from the failed check its link names, not the first failed check of the planning run", () => {
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("fix", { label: "Fix", initial_prompt: "Fix", context_mode: "fresh" })
			.end("end")
			.edge("a", "start", "fix")
			.edge("b", "fix", "end")
			.build();
		const context = { projectRoot: "/workspace", sessionId: "session" } as AppServerContext;
		const runs: NodeRunRow[] = [
			{
				node_run_id: "fix-1",
				flow_run_id: "flow",
				graph_node_id: "fix",
				attempt: 1,
				status: "failed",
				ready_event_seq: 10,
				created_at: "2026-09-14T01:00:00.000Z",
				updated_at: "2026-09-14T01:00:03.000Z",
				started_at: "2026-09-14T01:00:00.000Z",
				terminal_at: "2026-09-14T01:00:03.000Z",
				error_json: { guard_id: "output_guard", message: "Result must name the test command." },
			},
			{
				node_run_id: "fix-2",
				flow_run_id: "flow",
				graph_node_id: "fix",
				attempt: 2,
				status: "running",
				ready_event_seq: 20,
				created_at: "2026-09-14T01:00:03.000Z",
				updated_at: "2026-09-14T01:00:03.000Z",
				started_at: "2026-09-14T01:00:03.000Z",
			},
		];
		const failedCheck = (id: string, repairAttempt: number, at: string): GuardCheckRow => ({
			guard_check_id: id,
			flow_run_id: "flow",
			node_run_id: "fix-1",
			graph_version_id: "snapshot",
			graph_node_id: "fix",
			attempt: 1,
			guard_id: "output_guard",
			outcome: "failed",
			result_json: {
				ok: false,
				reason: "Result must name the test command.",
				repair: { selected: true, kind: "self", target_graph_node_id: "fix", repair_attempt: repairAttempt },
			},
			created_at: at,
		});
		// Two failed checks in the same planning run, the later one first in the list a reader sees.
		const guardChecks: GuardCheckRow[] = [
			failedCheck("g_earlier", 1, "2026-09-14T01:00:02.000Z"),
			failedCheck("g_later", 2, "2026-09-14T01:00:03.000Z"),
		];
		const base = {
			graph,
			flow: {
				flow_run_id: "flow",
				graph_id: "graph",
				graph_version_id: "snapshot",
				status: "running",
				active: true,
				created_at: runs[0]!.created_at,
				updated_at: runs[0]!.updated_at,
			},
			snapshot: {
				graph_version_id: "snapshot",
				graph_id: "graph",
				revision_ordinal: 1,
				name: "Fix",
				execution_profile_json: { rerun: "safe" as const, recovery: "resume" as const, reason: "Test" },
				graph_payload_json: graph,
				created_at: runs[0]!.created_at,
			},
			results: [],
			outputs: [],
		};
		const labelFor = (guardCheckId: string) => {
			const visits = projectFlowRunVisits(
				context,
				{
					...base,
					runs,
					summaries: runs.map((run) =>
						nodeRunSummaryDTO(run, { executionState: run.status === "failed" ? "failed" : "ran" }),
					),
					guardChecks,
				},
				[],
				[
					{
						node_run_id: "fix-2",
						previous_node_run_id: "fix-1",
						kind: "guard_repair" as const,
						cause_event_seq: 11,
						guard_check_id: guardCheckId,
					},
				],
			);
			return visits[0]?.attempts[1]?.label;
		};
		expect(labelFor("g_later")).toBe("repair 2/2");
		expect(labelFor("g_earlier")).toBe("repair 1/2");
		// A link that names no check this run has gets no invented number.
		expect(labelFor("g_missing")).toBe("repair");
	});

	it("keeps a digit-only text output verbatim in the Outputs block and the Output row summary", async () => {
		const digits = "235672939922312384512080919979245552004822320228683630512290";
		const db = await openTempSessionDb("flow-presentation-output");
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_output_text",
			flowRunId: "flow_output_text",
			nodeRunId: "producer_output_text",
			graphNodeId: "ai_complete",
			draft: buildOutputDraftGraph(),
		});
		const result = publishNodeResult(db, {
			node_result_id: "result_output_text",
			node_run_id: "producer_output_text",
			value: { kind: "text", text: digits },
		});
		createNodeRun(db, {
			node_run_id: "node_output_text",
			flow_run_id: "flow_output_text",
			graph_node_id: "output",
			status: "ready",
		});
		startNodeRun(db, "node_output_text");
		publishOutputNode(db, {
			output_node_run_id: "node_output_text",
			producer_node_run_id: "producer_output_text",
			source_node_result_id: result.node_result_id,
		});
		const context = {
			db,
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
		} as AppServerContext;
		const page = await readFlowRunPage(context, "flow_output_text");
		expect(page?.presentation?.outputs).toEqual([
			expect.objectContaining({
				graph_node_id: "output",
				label: "Display completion",
				text: digits,
				truncated: false,
			}),
		]);
		expect(page?.updated_at).toBeTruthy();
		const outputVisit = page?.presentation?.visits.find(
			(visit) => visit.graph_node_id === "output",
		);
		expect(outputVisit?.summary).toBe(digits);
		expect(outputVisit?.attempts[0]).toMatchObject({
			symbol: "done",
			detail_line: digits,
		});
		expect(outputVisit?.attempts[0]?.label).toBeUndefined();
		expect(JSON.stringify(page?.presentation)).not.toContain("2.3567293992231236e+59");
	});
});

describe("user-facing waiting states", () => {
	it("shows a tool call or a spawned Agent as running and only waiting for the user as waiting", () => {
		expect(attemptSymbol("waiting_tool", "ran")).toBe("running");
		expect(attemptSymbol("waiting_agent", "ran")).toBe("running");
		expect(attemptSymbol("running", "ran")).toBe("running");
		expect(attemptSymbol("waiting_input", "ran")).toBe("waiting");
		// After each wait a started NodeRun passes through `ready`: it stays running; an unstarted one is queued.
		expect(attemptSymbol("ready", "ran", true)).toBe("running");
		expect(attemptSymbol("ready", "not_run")).toBe("queued");
		expect(attemptSymbol("waiting_input", "ran", true)).toBe("waiting");
	});

	it("folds one attempt's stretch of work into one Running step; only waiting for the user splits it", () => {
		const steps = (statuses: string[]) => statuses.map((status, index) => ({
			id: `event:${index}`, kind: "status" as const, status, label: status, event_seq: index, occurred_at: `2026-10-29T00:00:0${index}.000Z`,
		}));
		const shown = (statuses: string[]) => foldRunningSteps(steps(statuses)).map(step => step.status);
		expect(shown(["ready", "running", "waiting_agent", "ready", "running", "waiting_tool", "ready", "running", "succeeded"]))
			.toEqual(["ready", "running", "succeeded"]);
		const split = foldRunningSteps(steps(["ready", "running", "waiting_agent", "ready", "running", "waiting_input", "ready", "running", "waiting_graph", "ready", "running", "succeeded"]));
		expect(split.map(step => step.status)).toEqual(["ready", "running", "waiting_input", "running", "succeeded"]);
		// The stretch after the answer starts at the `ready` that followed it.
		expect(split[3]).toMatchObject({ id: "event:6", label: "Running" });
		// Guard and branch steps stay in place inside the stretch.
		const guarded = foldRunningSteps([...steps(["ready", "running", "waiting_tool", "ready", "running"]),
			{ id: "guard", kind: "guard" as const, status: "passed", label: "Output guard passed" }, ...steps(["succeeded"])]);
		expect(guarded.map(step => step.status)).toEqual(["ready", "running", "passed", "succeeded"]);
	});

	it("names the NodeRuns waiting for the user: questionnaires, interactions and plain-text replies, never tool calls", () => {
		const runs = [
			{ node_run_id: "asks", status: "waiting_input" },
			{ node_run_id: "interacts", status: "waiting_interaction" },
			{ node_run_id: "replied", status: "running" },
			{ node_run_id: "tool", status: "waiting_tool" },
			{ node_run_id: "works", status: "running" },
		];
		expect([...nodeRunsWaitingForUser({ status: "running" }, runs, [{ node_run_id: "replied" }])].sort())
			.toEqual(["asks", "interacts", "replied"]);
		// An ended Run waits for nobody.
		expect(nodeRunsWaitingForUser({ status: "cancelled" }, runs, [{ node_run_id: "replied" }]).size).toBe(0);
	});
});
