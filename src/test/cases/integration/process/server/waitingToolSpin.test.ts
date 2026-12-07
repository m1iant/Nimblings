import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { openReadonlySqliteDatabase } from "../../../../../storage/sqlite/connection";
import { isAlive, withRestartHost, type RestartEvent } from "../../../../support/fixtures/server/restartHost.support";
import { SPIN_ANSWER_ID, SPIN_GATE } from "../../../../support/fixtures/server/waitingToolSpinScenario.support";
import { testTime } from "../../../../support/common/testTime";

const HEARTBEAT_DEADLINE_MS = 15_000;

describe("waiting_tool does not starve the product host", { timeout: testTime(75_000) }, () => {
	it.each([
		["ShellNode", "waiting_tool_spin_shell"],
		["AINode", "waiting_tool_spin_ainode"],
	])("%s: answering Captain's questionnaire leaves timers alive and the foreground command can finish its Flow", async (kind, scenario) => {
		let taskDir = "";
		let commandPid = 0;
		try {
			await withRestartHost(scenario, async (run) => {
				taskDir = run.taskDir;
				run.startChild();
				const ready = await run.waitForEvent("wake_requested");
				expect(ready).toMatchObject({ kind: "wake_requested", before_wake_timer_alive: true, flow_status: "waiting_tool", node_status: "waiting_tool",
					question: { actor_id: "actor_captain", node_run_id: null, status: "pending" } });
				commandPid = Number(ready.command_pid);
				expect(isAlive(commandPid)).toBe(true);
				expect(existsSync(join(run.workspaceRoot, SPIN_GATE))).toBe(false);
				let heartbeat: RestartEvent | undefined;
				try {
					heartbeat = await run.waitForEvent("timer_alive_after_wake", HEARTBEAT_DEADLINE_MS);
				} catch (error) {
					// Only the expected missing heartbeat becomes the regression assertion. Setup/child errors stay their own failures.
					if (!(error instanceof Error) || !error.message.startsWith('Timed out waiting for the child host\'s "timer_alive_after_wake"')) throw error;
					run.signalChild("SIGKILL");
					expect(await run.waitForChildExit(10_000)).toEqual({ code: null, signal: "SIGKILL" });
				}
				// A readonly connection observes what the product committed, even if the answering route never got a JS timeslice to return.
				const db = openReadonlySqliteDatabase(String(ready.db_path));
				try {
					const answer = db.prepare("SELECT command_type, status FROM commands WHERE client_command_id=?").get(SPIN_ANSWER_ID);
					const question = db.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get((ready.question as { input_request_id: string }).input_request_id);
					const flowRun = db.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(String(ready.flow_run_id));
					const node = db.prepare("SELECT status FROM node_runs WHERE node_run_id=?").get(String(ready.node_run_id));
					const tools = db.prepare(`SELECT tool.tool_id, tool.result_item_id, tool.direct_node_run_id, call.turn_id, turn_row.node_run_id AS model_node_run_id,
						operation.operation_status FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
						LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
						LEFT JOIN turns turn_row ON turn_row.turn_id=call.turn_id WHERE tool.tool_id='tool:shell.exec'`).all();
					expect(answer).toEqual({ command_type: "input.answer", status: "applied" });
					expect(question).toEqual({ status: "answered" });
					expect(flowRun).toEqual({ status: "waiting_tool" });
					expect(node).toEqual({ status: "waiting_tool" });
					expect(tools).toHaveLength(1);
					expect(tools[0]).toMatchObject({ tool_id: "tool:shell.exec", operation_status: "running", result_item_id: null });
					if (kind === "ShellNode") expect(tools[0]).toMatchObject({ direct_node_run_id: ready.node_run_id, turn_id: null });
					else expect(tools[0]).toMatchObject({ direct_node_run_id: null, turn_id: expect.any(String), model_node_run_id: ready.node_run_id });
				} finally { db.close(); }
				expect(heartbeat, `${kind}: the host's 100ms timer did not run within ${HEARTBEAT_DEADLINE_MS}ms after a real Captain answer; parent killed the host`).toBeDefined();
				expect(heartbeat).toMatchObject({ flow_status: "waiting_tool", node_status: "waiting_tool" });
				// Only a live host gets the gate. No scheduler kick/control/DB mutation is used to make the command settle.
				writeFileSync(join(run.workspaceRoot, SPIN_GATE), "open");
				const finished = await run.waitForEvent("flow_finished", 25_000);
				expect(finished).toMatchObject({ flow_run_id: ready.flow_run_id, flow_status: "succeeded", node_status: "succeeded", end: { status: "succeeded" }, flow_count: { n: 1 } });
				expect(finished.shell).toEqual([expect.objectContaining({ operation_status: "finished", outcome: "success" })]);
				const [shell] = finished.shell as Array<{ result_item_id: string | null; result_json: string | null; json_body: string | null }>;
				if (kind === "ShellNode") {
					// Direct node calls have no model Conversation item: their structured result is stored on the ToolInvocation itself.
					expect(shell).toMatchObject({ result_item_id: null, json_body: null, result_json: expect.any(String) });
					expect(JSON.parse(shell!.result_json!)).toMatchObject({ mode: "foreground", exit_code: 0, timed_out: false,
						stdout_preview: "SPIN-COMMAND-FINISHED\n", stderr_preview: "" });
				} else {
					expect(shell).toMatchObject({ result_item_id: expect.any(String), result_json: null,
						json_body: expect.stringContaining("SPIN-COMMAND-FINISHED") });
				}
				expect(run.events().find((event) => event.kind === "answer_receipt")).toMatchObject({ response: { http_status: 200, body: { status: "completed" } } });
				run.signalChild("SIGTERM");
				expect(await run.waitForChildExit()).toEqual({ code: 0, signal: null });
				expect(run.events().map((event) => event.kind)).toContain("close_succeeded");
			});
		} finally {
			if (commandPid > 0) expect(isAlive(commandPid)).toBe(false);
			if (taskDir) expect(existsSync(taskDir)).toBe(false);
		}
	});
});
