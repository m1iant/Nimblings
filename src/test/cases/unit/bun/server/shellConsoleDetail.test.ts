import { describe, expect, it } from "vitest";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { createForegroundRealShellAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	readFlowRunPage,
	readOperationDetail,
	readShellLiveOutputSnapshot,
	runGraphVersionCommand,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { listToolInvocationsSync } from "../../../../../storage";
import {
	drainAppServerRuntime,
	nodeCommand,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Shell console output", () => {
	it("saves a ShellNode's colored console output for the page and hands plain text downstream", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_shell_console",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_console", {
					label: "Build",
					command: nodeCommand([
						"process.stdout.write('\\u001b[32mcompiled\\u001b[0m\\n');",
						"setTimeout(() => process.stderr.write('\\u001b[33mwarning\\u001b[0m\\n'), 50);",
						"setTimeout(() => process.stdout.write('done\\n'), 100);",
					].join(" ")),
					cwd: db.session.project_root,
					timeout_ms: 5000,
				})
				.end("end")
				.edge("e_start", "start", "shell_console")
				.edge("e_end", "shell_console", "end")
				.build(),
		);
		const clock = createDeterministicClock({ now: "2026-10-29T06:00:00.000Z", step_ms: 1 });
		const context = createForegroundRealShellAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-shell-console"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});
		const command = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_shell_console"),
			graphVersionId: "graph_version_shell_console",
			clientCommandId: "client_command_shell_console",
			requestedBy: { actorId: "actor_captain", conversationId: "conversation_shell_console", turnId: "turn_1" },
		});
		const flowRunId = command.status === "accepted" && command.target_ref?.kind === "flow_run" ? command.target_ref.flow_run_id : "";
		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");

		const [invocation] = await listToolInvocationsSync(db, { flow_run_id: flowRunId });
		const detail = await readOperationDetail(context, invocation?.operation_id ?? "");
		if (detail.status !== "ok" || detail.view.kind !== "shell") throw new Error("expected a Shell detail");
		expect(detail.view.console_output).toEqual({
			text: "\u001b[32mcompiled\u001b[0m\n\u001b[33mwarning\u001b[0m\ndone\n",
			bytes: expect.any(Number),
			truncated: false,
		});
		expect(detail.view.live_stream_id).toBeUndefined();
		expect(detail.launched_by).toEqual({
			label: "Build · FlowRun 1 · Attempt 1",
			target: { kind: "flow_run", flow_run_id: flowRunId, node_run_id: expect.any(String) },
		});
		expect(detail.parameters?.map((parameter) => parameter.name)).toEqual(expect.arrayContaining(["cwd", "timeout_ms"]));
		expect(detail.parameters?.map((parameter) => parameter.name)).not.toContain("command");

		// The handoff downstream and the model's text carry no color codes.
		const page = await readFlowRunPage(context, flowRunId);
		if (page?.status !== "ok") throw new Error("expected FlowRun page");
		expect(page.node_results[0]?.result_preview?.text).toMatch(/^compiled\nwarning\ndone\n/);
		expect(page.node_results[0]?.result_preview?.text).not.toContain("\u001b");
		// The page finds the step's console output through its shell.exec call.
		const shellAttempt = page.presentation?.visits.find((visit) => visit.node_kind === "ShellNode")?.attempts.at(-1);
		expect(shellAttempt?.shell_tool_invocation_id).toBe(invocation?.tool_invocation_id);

		// A finished foreground command has no live console to read.
		await expect(readShellLiveOutputSnapshot(context, invocation?.operation_id ?? "")).resolves.toMatchObject({
			status: "not_active",
			process_ref: `process_${invocation?.tool_invocation_id}`,
		});
	});
});
