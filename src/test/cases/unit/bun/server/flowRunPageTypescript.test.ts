import { describe, expect, it } from "vitest";

import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import type { AppServerContext } from "../../../../../server";
import {
	readFlowRunPage,
	readOperationDetail,
} from "../../../../../server";
import {
	completeTypeScriptNode,
	completeTypeScriptExecution,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	failTypeScriptNode,
	markFlowRunRunning,
	startNodeRun,
	startTypeScriptExecution,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server FlowRun page TypeScript execution summaries", () => {
	it("summarizes TypeScript executions without result or diagnostic bodies", async () => {
		const db = await openTempSessionDb();
		const draft = createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("ts_node", { code: "return String(21 * 2)" })
			.end("end")
			.edge("e_start_ts", "start", "ts_node")
			.edge("e_ts_end", "ts_node", "end")
			.build();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_ts_page",
			flowRunId: "flow_run_ts_page",
			nodeRunId: "node_run_ts_page",
			graphNodeId: "ts_node",
			draft,
			createdAt: "2026-05-21T02:20:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		startTypeScriptExecution(db, {
			typescript_execution_id: "typescript_execution_page",
			node_run_id: "node_run_ts_page",
			input: { source: "return String(21 * 2)" },
			created_at: "2026-05-21T02:20:01.000Z",
		});
		completeTypeScriptExecution(db, {
			typescript_execution_id: "typescript_execution_page",
			outcome: "success",
			result: {
				value: "secret-typescript-result",
				writes: [{ name: "answer", value: "secret-write" }],
			},
			diagnostics: [
				{
					code: "ts_secret",
					severity: "info",
					message: "secret-typescript-diagnostic",
				},
			],
			terminal_at: "2026-05-21T02:20:02.000Z",
		});

		const page = await readFlowRunPage(context, "flow_run_ts_page");

		expect(page).toMatchObject({
			status: "ok",
			nodes: [
				{
					node_run_id: "node_run_ts_page",
					execution_operation_ref: {
						kind: "operation",
						session_id: context.sessionId,
						operation_id: "typescript_execution_page",
					},
				},
			],
			recent_operations: [
				{
					operation_id: "typescript_execution_page",
					operation_kind: "typescript",
					operation_status: "finished",
					outcome: "success",
				},
			],
		});
		expect(page).not.toHaveProperty("typescript_executions");
		expect(JSON.stringify(page)).not.toContain("secret-typescript-result");
		expect(JSON.stringify(page)).not.toContain("secret-write");
		expect(JSON.stringify(page)).not.toContain("secret-typescript-diagnostic");
		const target = page?.nodes[0]?.execution_operation_ref;
		if (!target) throw new Error("expected TypeScript execution target");
		expect(
			await readOperationDetail(context, target.operation_id),
		).toMatchObject({
			status: "ok",
			view: {
				kind: "typescript",
				typescript_execution_id: target.operation_id,
				node_run_id: "node_run_ts_page",
				flow_run_id: "flow_run_ts_page",
				source_preview: "return String(21 * 2)",
				result_value: { value: "secret-typescript-result" },
			},
		});
	});

	it("keeps execution targets in their exact sequential FlowRun and attempt", async () => {
		const db = await openTempSessionDb();
		const snapshotId = "snapshot_reused";
		createGraphWithSnapshot(db, {
			graph_id: "graph_reused",
			graph_snapshot_id: snapshotId,
			graph_json: graphSnapshotDocument(
				createGraphFixtureBuilder()
					.start("start")
					.typeScriptNode("ts_node", { code: "return 'answer'" })
					.end("end")
					.edge("to_ts", "start", "ts_node")
					.edge("to_end", "ts_node", "end")
					.build(),
			),
		});
		const context = {
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		for (const flowRunId of ["flow_first", "flow_second"]) {
			createFlowRun(db, {
				flow_run_id: flowRunId,
				graph_snapshot_id: snapshotId,
			});
			markFlowRunRunning(db, flowRunId);
			for (const attempt of [1, 2]) {
				const nodeRunId = `${flowRunId}_attempt_${attempt}`;
				const operationId = `${nodeRunId}_typescript`;
				createNodeRun(db, {
					node_run_id: nodeRunId,
					flow_run_id: flowRunId,
					graph_node_id: "ts_node",
					status: "ready",
				});
				const before = await readFlowRunPage(context, flowRunId);
				const unexecuted = before?.nodes.find(
					(row) => row.node_run_id === nodeRunId,
				);
				expect(unexecuted?.attempt).toBe(attempt);
				expect(unexecuted?.execution_operation_ref).toBeUndefined();
				startNodeRun(db, nodeRunId);
				startTypeScriptExecution(db, {
					typescript_execution_id: operationId,
					node_run_id: nodeRunId,
					input: {},
				});
				if (attempt === 1) {
					failTypeScriptNode(db, {
						typescript_execution_id: operationId,
						node_run_id: nodeRunId,
						outcome: "failure",
						diagnostics: [{ message: "failed attempt" }],
					});
				} else {
					completeTypeScriptNode(db, {
						typescript_execution_id: operationId,
						flow_run_id: flowRunId,
						node_run_id: nodeRunId,
						result_text: "answer",
						variable_writes: [],
					});
				}
			}
			terminalizeFlowRun(db, { flow_run_id: flowRunId, status: "succeeded" });
		}
		for (const flowRunId of ["flow_first", "flow_second"]) {
			const page = await readFlowRunPage(context, flowRunId);
			expect(page?.graph_version_id).toBe(snapshotId);
			expect(page?.flow_status).toBe("succeeded");
			expect(page?.nodes.map((row) => row.execution_operation_ref)).toEqual(
				[1, 2].map((attempt) => ({
					kind: "operation",
					session_id: context.sessionId,
					operation_id: `${flowRunId}_attempt_${attempt}_typescript`,
				})),
			);
			for (const node of page?.nodes ?? []) {
				if (!node.execution_operation_ref) throw new Error("missing execution");
				expect(
					await readOperationDetail(
						context,
						node.execution_operation_ref.operation_id,
					),
				).toMatchObject({
					status: "ok",
					view: {
						kind: "typescript",
						flow_run_id: flowRunId,
						graph_snapshot_id: snapshotId,
						node_run_id: node.node_run_id,
						attempt: node.attempt,
					},
				});
			}
		}
	});
});
