import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type AppServerContext, handleAppServerHttpReadRequest } from "../../../../../server";
import {
	completeTypeScriptExecution, createFlowRun, createGraphWithSnapshot, createNodeRun,
	createActorConversation, createStorageToolInvocationPersistence, startTurn,
	markFlowRunRunning, startNodeRun, startTypeScriptExecution,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { createFileSystemToolHandlers, createToolInvocationService, createToolRegistry } from "../../../../../tools";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server HTTP execution OperationDetail read router", () => {
	it("reads TypeScript facts and an executed file update through the router without storage-field leakage", async () => {
		const db = await openTempSessionDb();
		const services = createCurrentTestFlowServices({ db });
		const context: AppServerContext = { sessionId: db.session.session_id, db, projectRoot: db.session.project_root,
			flowRunService: services.flowRunService };
		const graph = createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("ts_node", { code: "return String(21 * 2)" })
			.end("end")
			.edge("edge_start_ts", "start", "ts_node")
			.edge("edge_ts_end", "ts_node", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_http_ts_detail",
			graph_snapshot_id: "graph_snapshot_http_ts_detail",
			graph_json: graphSnapshotDocument(graph),
			created_at: "2026-05-23T12:59:55.000Z",
		});
		createFlowRun(db, {
			flow_run_id: "flow_run_http_ts_detail",
			graph_snapshot_id: "graph_snapshot_http_ts_detail",
			created_at: "2026-05-23T12:59:56.000Z",
		});
		markFlowRunRunning(db, "flow_run_http_ts_detail", "2026-05-23T12:59:57.000Z");
		createNodeRun(db, {
			node_run_id: "node_run_http_ts_detail",
			flow_run_id: "flow_run_http_ts_detail",
			graph_node_id: "ts_node",
			status: "ready",
			created_at: "2026-05-23T12:59:58.000Z",
		});
		startNodeRun(db, "node_run_http_ts_detail", "2026-05-23T12:59:59.000Z");
		startTypeScriptExecution(db, {
			typescript_execution_id: "typescript_execution_http_detail",
			node_run_id: "node_run_http_ts_detail",
			input: { source: "return String(21 * 2)" },
			created_at: "2026-05-23T13:00:00.000Z",
		});
		completeTypeScriptExecution(db, {
			typescript_execution_id: "typescript_execution_http_detail",
			outcome: "success",
			result: {
				value: { answer: "HTTP_TYPESCRIPT_RESULT_SECRET" },
				writes: [{ name: "secret", value: "HTTP_TYPESCRIPT_WRITE_SECRET" }],
			},
			diagnostics: [
				{
					code: "ts_ok",
					severity: "info",
					message: "HTTP_TYPESCRIPT_DIAGNOSTIC_SECRET",
					path: ["HTTP_TYPESCRIPT_PATH_SECRET"],
				},
			],
			terminal_at: "2026-05-23T13:00:01.000Z",
		});
		createActorConversation(db, { actor_id: "actor_file", actor_kind: "captain", conversation_id: "conversation_file" });
		db.transaction(tx => {
			const item = appendAcceptedItemInTx(tx, { item_id: "input_file", conversation_id: "conversation_file",
				item_kind: "user_input", text_body: "Update the file." });
			createTurnInTx(tx, { turn_id: "turn_file", conversation_id: "conversation_file", actor_id: "actor_file", input_item_id: item.item_id });
		});
		startTurn(db, "turn_file");
		mkdirSync(join(db.session.project_root, "src"), { recursive: true });
		const target = join(db.session.project_root, "src/server.java");
		writeFileSync(target, "old\n");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: db.session.project_root })),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const updated = await service.execute({ tool_id: "tool:file.update", surface: "test",
			tool_invocation_id: "tool_invocation_http_file_update", operation_id: "tool_invocation_http_file_update",
			input: { path: "src/server.java", replacements: [{ old_text: "old\n", new_text: "new\n" }] },
			provenance: { session_id: db.session.session_id, actor_id: "actor_file", conversation_id: "conversation_file", turn_id: "turn_file" },
		});
		expect(updated.result.ok).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("new\n");
		const read = async (operationId: string, sessionId = context.sessionId) => {
			const result = await handleAppServerHttpReadRequest(context, { method: "GET", path: `/sessions/${sessionId}/operations/${operationId}` });
			return { statusCode: result.statusCode, body: JSON.parse(result.body) };
		};
		const typeScript = await read("typescript_execution_http_detail");
		const fileChange = await read("tool_invocation_http_file_update");
		expect(typeScript).toMatchObject({ statusCode: 200, body: { status: "ok", detail_kind: "typescript", content_refs: [],
			view: { kind: "typescript", typescript_execution_id: "typescript_execution_http_detail", has_result: true,
				result: { value_kind: "object", has_value_field: true, has_writes_field: true, write_count: 1 },
				has_diagnostics: true, diagnostics: { count: 1, codes: ["ts_ok"], has_messages: true, has_paths: true },
				flow_run_id: "flow_run_http_ts_detail", node_run_id: "node_run_http_ts_detail", graph_snapshot_id: "graph_snapshot_http_ts_detail", graph_node_id: "ts_node" } } });
		expect(fileChange).toMatchObject({ statusCode: 200, body: { status: "ok", detail_kind: "file_change", content_refs: [],
			view: { kind: "file_change", tool_invocation_id: "tool_invocation_http_file_update", tool_id: "tool:file.update",
				change_kind: "update", target_path: expect.objectContaining({ inside_project: true, relative_path: "src/server.java" }),
				diff_preview: expect.objectContaining({ text: expect.stringContaining("-old\n+new") }) } } });
		const visible = JSON.stringify({ typeScript, fileChange });
		for (const suffix of ["RESULT", "WRITE", "DIAGNOSTIC", "PATH"])
			expect(visible).toContain(`HTTP_TYPESCRIPT_${suffix}_SECRET`);
		const missing = await read("operation_missing");
		const foreign = await read("typescript_execution_http_detail", "session_other");
		expect(missing).toMatchObject({ statusCode: 404, body: { status: "not_found", session_id: context.sessionId, operation_id: "operation_missing" } });
		expect(foreign).toMatchObject({ statusCode: 404, body: { status: "not_found", session_id: "session_other", operation_id: "typescript_execution_http_detail" } });
		for (const response of [typeScript, fileChange, missing, foreign]) {
			const serialized = JSON.stringify(response.body);
			for (const raw of [db.session.project_root, db.session.db_path, "request_ref_json", "result_json", "diagnostics_json", "logs_ref_json", "input_json", "files_json", "payload_json"])
				expect(serialized).not.toContain(raw);
		}
		for (const response of [missing, foreign]) expect(JSON.stringify(response.body)).not.toContain("HTTP_TYPESCRIPT_");
		await services.agentRuntime.stop();
	});
});
