import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	findFreePort,
	javaHttpServerShellCommand,
} from "../../../../support";
import { createForegroundRealShellAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	readFlowRunPage,
	runGraphVersionCommand,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { listToolInvocationsSync } from "../../../../../storage";
import {
	drainAppServerRuntime,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: Java listener real tool runtime", () => {
	it("executes Java HTTP server evidence through AppServer real ShellNode runtime", async () => {
		const db = await openTempSessionDb();
		const port = await findFreePort();
		await persistGraphVersion(
			db,
			"graph_version_app_server_java_shell_evidence",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("java_shell", {
					label: "Java HTTP Server Evidence",
					command: javaHttpServerShellCommand(port),
					cwd: db.session.project_root,
					timeout_ms: 15_000,
				})
				.end("end")
				.edge("e_start_java_shell", "start", "java_shell")
				.edge("e_java_shell_end", "java_shell", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:24:00.000Z",
			step_ms: 1,
		});
		const context = createForegroundRealShellAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-java-shell-evidence"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(
				"graph_version_app_server_java_shell_evidence",
			),
			graphVersionId: "graph_version_app_server_java_shell_evidence",
			clientCommandId: "client_command_app_server_java_shell_evidence",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_java_shell_evidence",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		expect(existsSync(join(db.session.project_root, "nimblings.md"))).toBe(true);
		expect(
			readFileSync(
				join(db.session.project_root, "SimpleHttpServer.java"),
				"utf8",
			),
		).toContain("HttpServer.create");
		expect(
			readFileSync(join(db.session.project_root, "response.html"), "utf8"),
		).toContain("Nimblings Java ShellNode runtime");
		expect(
			readFileSync(join(db.session.project_root, "server.log"), "utf8"),
		).toContain("request GET /");
		expect(
			readFileSync(join(db.session.project_root, "cleanup.log"), "utf8"),
		).toContain("JAVA_HTTP_SERVER_CLEANUP_OK");

		const page = await readFlowRunPage(context, flowRunId);
		const toolInvocations = await listToolInvocationsSync(db, {
			flow_run_id: flowRunId,
		});
		expect(page).toMatchObject({
			status: "ok",
			flow_status: "succeeded",
			node_results: [
				{
					graph_node_id: "java_shell",
				},
			],
		});
		expect(toolInvocations).toEqual([
			expect.objectContaining({
				tool_id: "tool:shell.exec",
				operation_status: "finished",
				outcome: "success",
				input_json: expect.objectContaining({
					cwd: db.session.project_root,
					mode: "foreground",
				}),
				result_json: expect.objectContaining({
					exit_code: 0,
					stdout_preview: expect.stringContaining(
						"JAVA_HTTP_SERVER_RUNTIME_OK",
					),
				}),
			}),
		]);
	});
});
