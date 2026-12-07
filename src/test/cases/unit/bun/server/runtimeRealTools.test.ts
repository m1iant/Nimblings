import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { createForegroundRealShellAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	getFlowRunPageRoute,
	getOperationDetailRoute,
	readFlowRunPage,
	readOperationDetail,
	runGraphVersionCommand,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	listToolInvocationsSync,
} from "../../../../../storage";
import {
	createForegroundRealShellToolHandlers,
} from "../../../../../tools";
import {
	drainAppServerRuntime,
	nodeCommand,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: real tool runtimes", () => {
	it("creates AppServerContext with explicit foreground real shell runtime", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_app_server_real_shell",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_real", {
					label: "Real Shell",
					command: nodeCommand(
						"process.stdout.write('server-real-shell');",
					),
					cwd: db.session.project_root,
					timeout_ms: 1000,
				})
				.end("end")
				.edge("e_start_shell_real", "start", "shell_real")
				.edge("e_shell_real_end", "shell_real", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:23:30.000Z",
			step_ms: 1,
		});
		const context = createForegroundRealShellAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-real-shell"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_real_shell"),
			graphVersionId: "graph_version_app_server_real_shell",
			clientCommandId: "client_command_app_server_real_shell",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_real_shell",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		const toolInvocations = await listToolInvocationsSync(db, {
			flow_run_id: flowRunId,
		});
		expect(toolInvocations[0]).toMatchObject({
			tool_id: "tool:shell.exec",
			operation_status: "finished",
			outcome: "success",
		});
		expect(toolInvocations[0]).not.toHaveProperty("tool_spec_version_id");
		expect(toolInvocations[0]?.result_item_id).toBeUndefined();
		expect(toolInvocations[0]?.artifact_ids).toBeUndefined();
		const page = await readFlowRunPage(context, flowRunId);
		expect(page).toMatchObject({
			status: "ok",
			flow_run_id: flowRunId,
			flow_status: "succeeded",
			node_results: [
				{
					result_preview: {
						text: expect.stringMatching(/^server-real-shell\n+```json\n\{\n {2}"command_display"/),
					},
					value_kind: "json",
				},
			],
		});
		if (page?.status !== "ok") throw new Error("expected FlowRun page");
		expect(page.node_results[0]).not.toHaveProperty("content_refs");
		await expect(
			getFlowRunPageRoute(context, {
				sessionId: "session_app_server",
				flowRunId: flowRunId,
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				session_id: "session_app_server",
				flow_run_id: flowRunId,
				flow_status: "succeeded",
				node_results: [
					{
						result_preview: {
							text: expect.stringMatching(/^server-real-shell\n+```json\n/),
						},
						value_kind: "json",
					},
				],
			},
		});
		await expect(
			getFlowRunPageRoute(context, {
				sessionId: "session_app_server",
				flowRunId: "flow_run_missing",
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_app_server",
				flow_run_id: "flow_run_missing",
			},
		});
		await expect(
			getFlowRunPageRoute(context, {
				sessionId: "session_other",
				flowRunId: flowRunId,
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				flow_run_id: flowRunId,
			},
		});
		expect(page.recent_operations).toHaveLength(1);
		expect(page.recent_operations[0]).toMatchObject({
			operation_kind: "tool",
			tool_id: "tool:shell.exec",
			operation_status: "finished",
			outcome: "success",
		});
		const shellOperation = toolInvocations.find(
			(invocation) => invocation.tool_id === "tool:shell.exec",
		);
		expect(shellOperation).toMatchObject({
			tool_id: "tool:shell.exec",
			operation_status: "finished",
			outcome: "success",
		});
		expect(JSON.stringify(shellOperation)).not.toContain("artifact_");
		expect(JSON.stringify(shellOperation)).not.toContain("detail_ref_json");
		const shellDetail = await readOperationDetail(
			context,
			shellOperation?.operation_id ?? "",
		);
		expect(shellDetail).toMatchObject({
			status: "ok",
			session_id: "session_app_server",
			detail_kind: "shell",
			operation: {
				operation_id: shellOperation?.operation_id,
			},
			related_refs: expect.arrayContaining([
				{
					kind: "flow_run",
					session_id: "session_app_server",
					flow_run_id: flowRunId,
				},
			]),
			view: {
				kind: "shell",
				tool_invocation_id: toolInvocations[0]?.tool_invocation_id,
				tool_id: "tool:shell.exec",
				tool_kind: undefined,
				invocation_surface: "shell_node",
				operation_status: "finished",
				outcome: "success",
				command: expect.stringContaining("server-real-shell"),
				cwd_summary: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: ".",
					display_name: expect.any(String),
				},
				mode: "foreground",
				process: undefined,
			},
		});
		if (shellDetail.status !== "ok" || shellDetail.view.kind !== "shell") {
			throw new Error("expected shell detail");
		}
		expect(shellDetail.content_refs).toEqual([]);
		expect(shellDetail.evidence_refs).toEqual([]);
		expect(shellDetail.view.process).toBeUndefined();
		expect(shellDetail.view).not.toHaveProperty("stdout_ref");
		expect(shellDetail.view).not.toHaveProperty("stdout_preview");
		// Parameters show the call's own arguments as written (the ShellNode cwd is the
		// project root here); everything else keeps the absolute path out.
		const { parameters, ...shellDetailWithoutParameters } = shellDetail as { parameters?: unknown };
		expect(JSON.stringify(shellDetailWithoutParameters)).not.toContain(db.session.project_root);
		expect(parameters).toEqual(expect.arrayContaining([{ name: "cwd", value: db.session.project_root }]));
		const shellRoute = await getOperationDetailRoute(context, {
			sessionId: "session_app_server",
			operationId: shellOperation?.operation_id ?? "",
		});
		expect(shellRoute).toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				session_id: "session_app_server",
				detail_kind: "shell",
				operation: {
					operation_id: shellOperation?.operation_id,
				},
				view: {
					kind: "shell",
					tool_invocation_id: toolInvocations[0]?.tool_invocation_id,
					tool_id: "tool:shell.exec",
					process: undefined,
				},
			},
		});
		if (
			shellRoute.http_status !== 200 ||
			shellRoute.body.status !== "ok" ||
			shellRoute.body.view.kind !== "shell"
		) {
			throw new Error("expected shell operation route");
		}
		expect(shellRoute.body.content_refs).toEqual([]);
		expect(shellRoute.body.view.process).toBeUndefined();
		expect(await readOperationDetail(context, "operation_missing")).toEqual({
			status: "not_found",
			session_id: "session_app_server",
			operation_id: "operation_missing",
		});
		await expect(
			getOperationDetailRoute(context, {
				sessionId: "session_app_server",
				operationId: "operation_missing",
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_app_server",
				operation_id: "operation_missing",
			},
		});
		const wrongSessionRoute = await getOperationDetailRoute(context, {
			sessionId: "session_other",
			operationId: shellOperation?.operation_id ?? "",
		});
		expect(wrongSessionRoute).toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				operation_id: shellOperation?.operation_id ?? "",
			},
		});
		expect(JSON.stringify(wrongSessionRoute)).not.toContain("artifact_");
		expect(JSON.stringify(wrongSessionRoute)).not.toContain(
			"server-real-shell",
		);
		expect(toolInvocations).toEqual([
			expect.objectContaining({
				tool_id: "tool:shell.exec",
				operation_status: "finished",
				outcome: "success",
				input_json: expect.objectContaining({
					command: nodeCommand(
						"process.stdout.write('server-real-shell');",
					),
					mode: "foreground",
					cwd: db.session.project_root,
					timeout_ms: 1000,
				}),
				result_json: expect.objectContaining({
					stdout_preview: "server-real-shell",
					stdout_bytes: Buffer.byteLength("server-real-shell"),
					stdout_truncated: false,
				}),
			}),
		]);
		expect(
			(toolInvocations[0] as { content_refs_json?: unknown } | undefined)
				?.content_refs_json,
		).toBeUndefined();
		const toolResult = toolInvocations[0]?.result_json;
		expect(toolResult).not.toHaveProperty("contentRefs");
		expect(toolResult).not.toHaveProperty("structured");
		expect(toolResult).not.toHaveProperty("stdout_ref");
	});

	it("keeps large foreground shell stdout only in bounded previews", async () => {
		const db = await openTempSessionDb();
		const command = nodeCommand(
			"process.stdout.write('BEGIN:' + 'a'.repeat(70000) + ':MIDDLE:' + 'b'.repeat(70000) + ':END');",
		);
		await persistGraphVersion(
			db,
			"graph_version_app_server_real_shell_archive",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_real_archive", {
					label: "Real Shell Archive",
					command,
					cwd: db.session.project_root,
					timeout_ms: 1000,
				})
				.end("end")
				.edge("e_start_shell_real_archive", "start", "shell_real_archive")
				.edge("e_shell_real_archive_end", "shell_real_archive", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:23:45.000Z",
			step_ms: 1,
		});
		const context = createForegroundRealShellAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-real-shell-archive"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_real_shell_archive"),
			graphVersionId: "graph_version_app_server_real_shell_archive",
			clientCommandId: "client_command_app_server_real_shell_archive",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_real_shell_archive",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		const toolInvocations = await listToolInvocationsSync(db, {
			flow_run_id: flowRunId,
		});
		expect(toolInvocations[0]).toMatchObject({
			tool_id: "tool:shell.exec",
			operation_status: "finished",
			outcome: "success",
		});
		expect(toolInvocations[0]).not.toHaveProperty("tool_spec_version_id");
		expect(toolInvocations[0]?.result_item_id).toBeUndefined();
		expect(toolInvocations[0]?.artifact_ids).toBeUndefined();

		const page = await readFlowRunPage(context, flowRunId);
		if (page?.status !== "ok") {
			throw new Error("expected FlowRun page");
		}
		const nodeResult = page.node_results.find(
			(result) => result.graph_node_id === "shell_real_archive",
		);
		expect(nodeResult).toMatchObject({
			value_kind: "json",
		});
		expect(nodeResult).not.toHaveProperty("content_refs");
		expect(nodeResult?.result_preview.truncated).toBe(true);
		expect(nodeResult?.result_preview.text).not.toContain(":MIDDLE:");

		expect(page.recent_operations).toHaveLength(1);
		expect(page.recent_operations[0]).toMatchObject({
			operation_kind: "tool",
			tool_id: "tool:shell.exec",
			operation_status: "finished",
			outcome: "success",
		});
		const shellOperation = toolInvocations.find(
			(invocation) => invocation.tool_id === "tool:shell.exec",
		);
		const shellDetail = await readOperationDetail(
			context,
			shellOperation?.operation_id ?? "",
		);
		expect(shellDetail).toMatchObject({
			status: "ok",
			detail_kind: "shell",
			view: {
				kind: "shell",
				mode: "foreground",
				process: undefined,
			},
		});
		if (shellDetail.status !== "ok" || shellDetail.view.kind !== "shell") {
			throw new Error("expected shell detail");
		}
		expect(shellDetail.content_refs).toEqual([]);
		expect(shellDetail.evidence_refs).toEqual([]);
		expect(shellDetail.view).not.toHaveProperty("stdout_preview");
		expect(shellDetail.view).not.toHaveProperty("stdout_ref");
		expect(
			(toolInvocations[0] as { content_refs_json?: unknown } | undefined)
				?.content_refs_json,
		).toBeUndefined();
		const toolResult = toolInvocations[0]?.result_json;
		expect(toolResult).toMatchObject({
			stdout_bytes: 140_018,
			stdout_truncated: true,
		});
		expect(toolResult).not.toHaveProperty("contentRefs");
		expect(toolResult).not.toHaveProperty("structured");
		expect(toolResult).not.toHaveProperty("stdout_ref");
	});

	it("attributes foreground real shell through a named runtime capability", async () => {
		const db = await openTempSessionDb();

		expect(() =>
			createForegroundRealShellAppServerContext({
				sessionId: "session_app_server",
				projectRoot: db.session.project_root,
				db,
				ids: createDeterministicIdSource("server-shell-capability"),
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({ scripts: [] }),
				extraCapabilities: [
					{
						capability_id: "runtime.duplicate_shell",
						phase: "phase2",
						handlers: createForegroundRealShellToolHandlers(),
					},
				],
			}),
		).toThrow(
			"Tool tool:shell.exec is registered by both runtime.shell.real_foreground and runtime.duplicate_shell.",
		);
	});
});
