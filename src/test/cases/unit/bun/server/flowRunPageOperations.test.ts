import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import {
	readFlowRunPage,
	readOperationDetail,
} from "../../../../../server";
import {
	completeManagedShell,
	completeToolInvocation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	markFlowRunRunning,
	startManagedShell,
	startNodeRun,
	startToolInvocation,
} from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server FlowRun page Operation summaries", () => {
	it("integrates a bounded Operation window without claiming search exhaustion", async () => {
		const db = await openTempSessionDb();
		const flowRunId = "flow_run_operation_page";
		const graphNodeIds = Array.from(
			{ length: 25 },
			(_, index) => `tool_${index}`,
		);
		const builder = createGraphFixtureBuilder().start("start");
		for (const graphNodeId of graphNodeIds) {
			builder.toolNode(graphNodeId, {
				tool_name: "tool:search.text",
				input: {},
			});
		}
		builder.end("end");
		for (let index = 0; index <= graphNodeIds.length; index += 1) {
			const source = index === 0 ? "start" : graphNodeIds[index - 1];
			const target = graphNodeIds[index] ?? "end";
			builder.edge(`edge_${source}_${target}`, source as string, target);
		}
		createGraphWithSnapshot(db, {
			graph_id: "graph_operation_page",
			graph_snapshot_id: "graph_snapshot_operation_page",
			graph_json: graphSnapshotDocument(builder.build()),
			created_at: at(1),
		});
		createFlowRun(db, {
			flow_run_id: flowRunId,
			graph_snapshot_id: "graph_snapshot_operation_page",
			created_at: at(2),
		});
		markFlowRunRunning(db, flowRunId, at(3));
		const nodeRunIds = graphNodeIds.map((graphNodeId, index) => {
			const nodeRunId = `node_run_operation_page_${index}`;
			createNodeRun(db, {
				node_run_id: nodeRunId,
				flow_run_id: flowRunId,
				graph_node_id: graphNodeId,
				status: "ready",
				created_at: at(4),
			});
			startNodeRun(db, nodeRunId, at(5));
			return nodeRunId;
		});
		for (let index = 0; index < 22; index += 1) {
			startToolInvocation(db, {
				tool_invocation_id: operationId(index),
				tool_id: "tool:search.text",
				direct: {
					node_run_id: nodeRunIds[index] as string,
					input: { query: `query ${index}` },
				},
				created_at: at(index + 10),
			});
			completeToolInvocation(db, {
				tool_invocation_id: operationId(index),
				outcome: "success",
				result: { index },
				terminal_at: at(40),
			});
		}
		for (let index = 22; index < 25; index += 1) {
			startToolInvocation(db, {
				tool_invocation_id: operationId(index),
				tool_id: "tool:search.text",
				direct: {
					node_run_id: nodeRunIds[index] as string,
					input: { query: `query ${index}` },
				},
				created_at: at(index + 10),
			});
		}
		const context = {
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		const page = await readFlowRunPage(context, flowRunId);

		expect(page).not.toBeNull();
		if (!page) throw new Error("expected FlowRun page");
		expect(page.active_operations.map((row) => row.operation_id)).toEqual([
			operationId(24),
			operationId(23),
			operationId(22),
		]);
		expect(page.recent_operations.map((row) => row.operation_id)).toEqual(
			Array.from({ length: 17 }, (_, offset) => operationId(21 - offset)),
		);
		expect(page.active_operations[0]).toMatchObject({
			view_boundary: { kind: "current_latest" },
			operation_kind: "tool",
			operation_status: "starting",
			tool_id: "tool:search.text",
			compact_target: "query 24",
			target_ref: {
				kind: "operation",
				session_id: db.session.session_id,
				operation_id: operationId(24),
			},
		});
		expect(page.recent_operations).toHaveLength(17);
		expect(page.active_search_exhausted).toBe(true);
		expect(page.active_next_before_event_seq).toBeUndefined();
		expect(page.recent_search_exhausted).toBe(false);
		expect(page.nodes).toHaveLength(nodeRunIds.length);
		for (const [index, nodeRunId] of nodeRunIds.entries()) {
			expect(
				page.nodes.find((row) => row.node_run_id === nodeRunId)
					?.execution_operation_ref,
			).toEqual({
				kind: "operation",
				session_id: context.sessionId,
				operation_id: operationId(index),
			});
		}
		expect(
			page.recent_operations.some((row) => row.operation_id === operationId(0)),
		).toBe(false);
		expect(page.recent_next_before_event_seq).toEqual(expect.any(Number));
		expect(
			page.recent_operations.every(
				(row) =>
					row.operation_status === "finished" && row.outcome === "success",
			),
		).toBe(true);
	});

	it.each(["starting", "failure"] as const)(
		"selects the latest admitted direct Tool when it is %s despite an older success at the same timestamp",
		async (latestState) => {
			const db = await openTempSessionDb();
			await createRunningGraphNodeFixture(db, {
				graphVersionId: "snapshot_direct",
				flowRunId: "flow_direct",
				nodeRunId: "node_direct",
				graphNodeId: "tool",
				draft: createGraphFixtureBuilder()
					.start("start")
					.toolNode("tool", { tool_name: "tool:search.text", input: {} })
					.end("end")
					.edge("to_tool", "start", "tool")
					.edge("to_end", "tool", "end")
					.build(),
				createdAt: at(1),
			});
			const context = {
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				db,
			} as AppServerContext;
			expect(
				(await readFlowRunPage(context, "flow_direct"))?.nodes[0]
					?.execution_operation_ref,
			).toBeUndefined();
			// Equal timestamps and reversed IDs leave admission Event order decisive.
			for (const id of ["tool_z_old", "tool_a_new"]) {
				startToolInvocation(db, {
					tool_invocation_id: id,
					tool_id: "tool:search.text",
					direct: {
						node_run_id: "node_direct",
						input: { query: "private-input" },
					},
					created_at: at(10),
				});
				if (id === "tool_z_old") {
					completeToolInvocation(db, {
						tool_invocation_id: id,
						outcome: "success",
						result: { value: "private-result" },
						terminal_at: at(10),
					});
					startNodeRun(db, "node_direct", at(10));
				}
			}
			if (latestState === "failure") {
				completeToolInvocation(db, {
					tool_invocation_id: "tool_a_new",
					outcome: "failure",
					error: { message: "private-failure" },
					terminal_at: at(20),
				});
			}
			const page = await readFlowRunPage(context, "flow_direct");
			expect(page?.nodes[0]?.execution_operation_ref).toEqual({
				kind: "operation",
				session_id: context.sessionId,
				operation_id: "tool_a_new",
			});
			expect(JSON.stringify(page?.nodes)).not.toMatch(
				/private-(input|failure|result)/,
			);
		},
	);

	it.each(["foreground", "background"] as const)(
		"opens the direct %s ShellNode launcher, with process linkage owned by Tool detail",
		async (mode) => {
			const db = await openTempSessionDb();
			await createRunningGraphNodeFixture(db, {
				graphVersionId: "snapshot_shell",
				flowRunId: "flow_shell",
				nodeRunId: "node_shell",
				graphNodeId: "shell",
				draft: createGraphFixtureBuilder()
					.start("start")
					.shellNode("shell", { command: "printf fixture" })
					.end("end")
					.edge("to_shell", "start", "shell")
					.edge("to_end", "shell", "end")
					.build(),
				createdAt: at(1),
			});
			startToolInvocation(db, {
				tool_invocation_id: "shell_launcher",
				tool_id: "tool:shell.exec",
				direct: {
					node_run_id: "node_shell",
					input: { command: "printf fixture", mode },
				},
				created_at: at(10),
			});
			completeToolInvocation(db, {
				tool_invocation_id: "shell_launcher",
				outcome: "success",
				result:
					mode === "background"
						? { mode, process_ref: "managed_process" }
						: { mode },
				terminal_at: at(12),
			});
			if (mode === "background") {
				startManagedShell(db, {
					process_ref: "managed_process",
					origin_tool_invocation_id: "shell_launcher",
					command: "printf fixture",
					created_at: at(12),
				});
				completeManagedShell(db, {
					process_ref: "managed_process",
					outcome: "success",
					exit_code: 0,
					timed_out: false,
					terminal_at: at(20),
				});
			}
			const context = {
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				db,
			} as AppServerContext;
			const page = await readFlowRunPage(context, "flow_shell");
			const target = page?.nodes[0]?.execution_operation_ref;
			expect(target).toEqual({
				kind: "operation",
				session_id: context.sessionId,
				operation_id: "shell_launcher",
			});
			if (!target) throw new Error("missing Shell launcher target");
			expect(
				await readOperationDetail(context, target.operation_id),
			).toMatchObject({
				status: "ok",
				view: {
					kind: "shell",
					tool_invocation_id: "shell_launcher",
					mode,
					process_ref: mode === "background" ? "managed_process" : undefined,
				},
			});
		},
	);
});

function operationId(index: number): string {
	return `tool_page_${index.toString().padStart(2, "0")}`;
}

function at(second: number): string {
	return `2026-09-04T06:00:${second.toString().padStart(2, "0")}.000Z`;
}
