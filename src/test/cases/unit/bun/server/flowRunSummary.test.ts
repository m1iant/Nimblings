import { describe, expect, it, vi } from "vitest";
import { createAppServerHttpReadRouter } from "../../../../../server/http/readRouter";
import type { AppServerContext } from "../../../../../server";
import {
	getFlowRunSummaryRoute,
	readFlowRunSummary,
} from "../../../../../server/flowRuns/flowRunSummary";
import {
	createFlowRun,
	createGraphWithSnapshot,
	markFlowRunRunning,
	startInputRequest,
	submitCommand,
	createNodeRun,
	publishNodeResult,
	publishOutputNode,
	startNodeRun,
} from "../../../../../storage";
import {
	buildOutputDraftGraph,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { readFlowRunPageWithSummaryParity } from "../../../../support/fixtures/server/flowSummaryParity";
import { instrumentSqlExecutions, type CapturedSqlExecution } from "../../../../support/fixtures/storage/introspectionSqlWork.support";

describe("Flow card read scope", () => {
	it("hydrates only current/latest/output-source results and skips graph layout, transcript and operation scans", async () => {
		const db = await openTempSessionDb("flow_summary_scope");
		const flowRunId = "flow_summary_scope";
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_summary",
			flowRunId: flowRunId,
			nodeRunId: "attempt_0",
			graphNodeId: "ai_complete",
			draft: buildOutputDraftGraph(),
		});
		for (let index = 0; index < 13; index++) {
			if (index) {
				createNodeRun(db, {
					node_run_id: `attempt_${index}`,
					flow_run_id: flowRunId,
					graph_node_id: "ai_complete",
					attempt: index + 1,
					status: "ready",
				});
				startNodeRun(db, `attempt_${index}`);
			}
			publishNodeResult(db, {
				node_result_id: `result_${index}`,
				node_run_id: `attempt_${index}`,
				value:
					index === 0
						? {
								kind: "json",
								value: {
									answer: "published value",
									access_token: "hidden-secret",
								},
							}
						: {
								kind: "text",
								text:
									index === 12 ? "" : index === 11
										? "Latest successful answer"
										: `UNNEEDED_ATTEMPT_${index} ${"x".repeat(30000)}`,
							},
			});
		}
		createNodeRun(db, {
			node_run_id: "output_1",
			flow_run_id: flowRunId,
			graph_node_id: "output",
			status: "ready",
		});
		startNodeRun(db, "output_1");
		publishOutputNode(db, {
			output_node_run_id: "output_1",
			producer_node_run_id: "attempt_0",
			source_node_result_id: "result_0",
		});
		createNodeRun(db, {
			node_run_id: "attempt_current",
			flow_run_id: flowRunId,
			graph_node_id: "ai_complete",
			attempt: 14,
			status: "ready",
		});
		startNodeRun(db, "attempt_current");
		const context = {
			db,
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
		} as AppServerContext;
		await readFlowRunPageWithSummaryParity(context, flowRunId);
		// Observe the public read boundary, including warm statement-cache hits.
		const captured: CapturedSqlExecution[] = [];
		const prepare = vi.fn(instrumentSqlExecutions(db, captured).sqlite.prepare);
		const sqlite = new Proxy(db.sqlite, { get(target, key) {
			return key === "prepare" ? prepare : Reflect.get(target, key, target);
		} });
		const observedDb = new Proxy(db, { get(target, key) {
			return key === "sqlite" ? sqlite : Reflect.get(target, key, target);
		} });
		try {
			const summary = await readFlowRunSummary({ ...context, db: observedDb }, flowRunId);
			expect(summary?.latest_ai_node_result?.summary).toBe(
				"Latest successful answer",
			);
			expect(summary?.current_work).toMatchObject([
				{ visit_id: "attempt_current", summary: "Working", symbol: "running" },
			]);
			expect(summary?.presentation.outputs[0]?.text).toContain(
				"published value",
			);
			expect(summary).not.toHaveProperty("graph");
			expect(summary).not.toHaveProperty("nodes");
			expect(summary).not.toHaveProperty("active_operations");
			const sql = prepare.mock.calls.map(([query]) => String(query));
			for (const query of sql) {
				// Stable physical table boundaries also catch unwanted reads that return no rows.
				expect(query).not.toMatch(/\b(?:from|join)\s+["`\[]?(?:guard_checks|guard_policy_decisions|flow_variables)\b/iu);
				// Attempt lineage already joins input identity; it must not scan the transcript or Operations.
				expect(query).not.toMatch(/\bfrom\s+["`\[]?(?:conversation_items|operations)\b/iu);
			}
			// Metadata and full results have disjoint row shapes, even for the same result ID.
			const metadata = captured.filter((execution) => execution.rows.length > 0 && execution.rows.every((row) =>
				hasFields(row, ["node_run_id", "node_result_id", "status", "ready_event_seq"])));
			expect(metadata).toHaveLength(1);
			expect(metadata[0]?.params).toEqual([flowRunId]);
			expect(metadata[0]?.rows.map((row) => (row as { node_run_id: string }).node_run_id).sort()).toEqual([
				...Array.from({ length: 13 }, (_, index) => `attempt_${index}`), "output_1", "attempt_current",
			].sort());
			for (const row of metadata[0]?.rows ?? []) {
				expect(row).toMatchObject({ text_body: null, json_body: null });
			}
			const bodies = captured.filter((execution) => execution.rows.length > 0 && execution.rows.every((row) =>
				hasFields(row, ["node_result_id", "node_run_id", "text_body", "json_body"]) && !Object.hasOwn(row, "status")));
			expect(bodies).toHaveLength(3);
			expect(bodies.flatMap((execution) => execution.rows.map((row) => (row as { node_result_id: string }).node_result_id)).sort()).toEqual(["result_0", "result_11", "result_12"]);
			for (const execution of bodies) {
				const ids = execution.rows.map((row) => (row as { node_result_id: string }).node_result_id);
				expect(execution.rows.length).toBeLessThanOrEqual(500);
				expect(execution.params).toHaveLength(ids.length + 1);
				expect(execution.params).toEqual(expect.arrayContaining([flowRunId, ...ids]));
			}
			expect(JSON.stringify(captured.flatMap((execution) => execution.rows))).not.toContain("UNNEEDED_ATTEMPT_");
		} finally {
			prepare.mockRestore();
		}
		expect(
			await getFlowRunSummaryRoute(context, {
				sessionId: "another_session",
				flowRunId: flowRunId,
			}),
		).toMatchObject({ http_status: 404 });
		expect(
			await getFlowRunSummaryRoute(context, {
				sessionId: context.sessionId,
				flowRunId: "absent",
			}),
		).toMatchObject({ http_status: 404 });
		expect(
			await getFlowRunSummaryRoute(context, {
				sessionId: context.sessionId,
				flowRunId: flowRunId,
			}),
		).toMatchObject({
			http_status: 200,
			body: { graph_version_id: "snapshot_summary", flow_run_id: flowRunId },
		});
	});
	it("serves every pending question and only the latest settled answer through the independent route", async () => {
		const db = await openTempSessionDb("flow_summary_questions");
		const graph = createGraphFixtureBuilder()
			.start("start")
			.inputNode("ask_0", { prompt: "Question 0?" })
			.inputNode("ask_1", { prompt: "Question 1?" })
			.inputNode("ask_2", { prompt: "Question 2?" })
			.inputNode("ask_3", { prompt: "Question 3?" })
			.end("end")
			.edge("start_ask", "start", "ask_0")
			.edge("ask_01", "ask_0", "ask_1")
			.edge("ask_12", "ask_1", "ask_2")
			.edge("ask_23", "ask_2", "ask_3")
			.edge("ask_end", "ask_3", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_questions",
			graph_snapshot_id: "snapshot_questions",
			graph_json: graphSnapshotDocument(graph),
		});
		createFlowRun(db, {
			flow_run_id: "flow_questions",
			graph_snapshot_id: "snapshot_questions",
		});
		markFlowRunRunning(db, "flow_questions");
		for (let index = 0; index < 4; index++) {
			const at = `2026-09-24T00:00:0${index}.000Z`;
			createNodeRun(db, {
				node_run_id: `ask_${index}`,
				flow_run_id: "flow_questions",
				graph_node_id: `ask_${index}`,
				attempt: 1,
				status: "ready",
				created_at: at,
			});
			startNodeRun(db, `ask_${index}`, at);
			startInputRequest(db, {
				tool_invocation_id: `question_${index}`,
				direct: {
					node_run_id: `ask_${index}`,
					input: { prompt: `Question ${index}?`, answer_label: "Answer" },
				},
				created_at: at,
			});
			if (index < 2) {
				expect(
					submitCommand(db, {
						command_type: "input.answer",
						client_command_id: `answer_${index}`,
						input_request_id: `question_${index}`,
						answer: `Answer ${index}`,
						now: at,
						server_ids: { command_id: `command_${index}` },
					}).kind,
				).toBe("accepted");

			}
		}
		const context = {
			db,
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
		} as AppServerContext;
		await readFlowRunPageWithSummaryParity(context, "flow_questions");
		const router = createAppServerHttpReadRouter(context);
		const route = `/sessions/${context.sessionId}/flow-runs/flow_questions/summary`;
		const response = await router.handle({ method: "GET", path: route });
		expect(response?.statusCode).toBe(200);
		const body = JSON.parse(response!.body);
		expect(body.kind).toBe("flow_run_summary");
		expect(
			body.presentation.input_requests.map(
				(input: { input_request_id: string }) => input.input_request_id,
			),
		).toEqual(["question_1", "question_2", "question_3"]);
		expect(body.presentation.input_requests[0].answer_preview.text).toBe(
			"Answer 1",
		);
		expect(body).not.toHaveProperty("graph");
		expect(
			(await router.handle({ method: "POST", path: route }))?.statusCode,
		).toBe(405);
		expect(
			(
				await router.handle({
					method: "GET",
					path: route.replace(context.sessionId, "foreign"),
				})
			)?.statusCode,
		).toBe(404);
	});
});

function hasFields(row: unknown, fields: readonly string[]): row is Record<string, unknown> {
	return typeof row === "object" && row !== null && fields.every((field) => Object.hasOwn(row, field));
}
