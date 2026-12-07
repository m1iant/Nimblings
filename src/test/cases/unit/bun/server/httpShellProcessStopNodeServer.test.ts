import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { readShellProcess } from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendNativeDirectToolEvent } from "../../../../support/fixtures/server/nativeToolInvocationFixtures.support";

describe("server Node HTTP Shell process stop mutation route", () => {
	it("stops a projected async shell process without inlining shell bodies", async () => {
		const db = await openTempSessionDb();
		const stopCalls: string[] = [];
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessController: {
				async stop(input) {
					stopCalls.push(`${input.processRef}:${input.signal ?? "SIGTERM"}`);
					return {
						process_ref: input.processRef,
						found: true,
						status: "stopped",
						stop_signal: input.signal ?? "SIGTERM",
						escalated: false,
						exit_code: null,
						signal: "SIGTERM",
						stdout: {
							text: "SHELL_STOP_SECRET_PREVIEW",
							bytes: 42,
							truncated: false,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 7,
					};
				},
			},
		} satisfies AppServerContext;
		await appendShellProcessProjection(db);
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const wrongSession = await postJson(
				`${listener.url}/sessions/session_other/operations/operation_http_shell_stop/shell-process/stop`,
				invalidCommandBody("client_command_http_shell_wrong_session"),
			);
			expect(stopCalls).toEqual([]);
			const stopped = await postJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_shell_stop/shell-process/stop`,
				commandBody("client_command_http_shell_stop"),
			);
			const idempotentRetry = await postJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_shell_stop/shell-process/stop`,
				commandBody("client_command_http_shell_stop"),
			);
			const changedSignalAfterTerminal = await postJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_shell_stop/shell-process/stop`,
				commandBody("client_command_http_shell_stop", "SIGKILL"),
			);
			const differentCommandAlreadyApplied = await postJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_shell_stop/shell-process/stop`,
				commandBody("client_command_http_shell_stop_after_terminal"),
			);
			const stoppedProcess = await readShellProcess(
				db,
				"process_tool_invocation_http_shell_stop",
			);

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					operation_id: "operation_http_shell_stop",
				},
			});
			expect(stopped).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: expect.any(String),
					command_type: "shell_process.stop",
					result_ref: {
						kind: "operation",
						session_id: "session_app_server",
						operation_id: "operation_http_shell_stop",
					},
					read_model_hint: {
						kind: "operation_detail",
						session_id: "session_app_server",
						operation_id: "operation_http_shell_stop",
					},
				},
			});
			expect(idempotentRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "operation",
						session_id: "session_app_server",
						operation_id: "operation_http_shell_stop",
					},
					read_model_hint: {
						kind: "operation_detail",
						session_id: "session_app_server",
						operation_id: "operation_http_shell_stop",
					},
				},
			});
			expect(changedSignalAfterTerminal).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "operation",
						session_id: "session_app_server",
						operation_id: "operation_http_shell_stop",
					},
				},
			});
			expect(differentCommandAlreadyApplied).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "operation",
						session_id: "session_app_server",
						operation_id: "operation_http_shell_stop",
					},
					read_model_hint: {
						kind: "operation_detail",
						session_id: "session_app_server",
						operation_id: "operation_http_shell_stop",
					},
				},
			});
			expect(stopCalls).toEqual([
				"process_tool_invocation_http_shell_stop:SIGTERM",
			]);
			expect(stoppedProcess).toMatchObject({
				process_ref: "process_tool_invocation_http_shell_stop",
				operation: {
					operation_status: "finished",
					outcome: "cancelled",
				},
				terminal: { kind: "cancelled" },
			});

			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain("invalid_requested_by");
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_SHELL_STOP_WRONG_SESSION_SECRET",
			);
			expect(wrongSessionSerialized).not.toContain(
				"process_tool_invocation_http_shell_stop",
			);
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);

			const serialized = JSON.stringify({
				stopped: stopped.body,
				idempotentRetry: idempotentRetry.body,
				changedSignalAfterTerminal: changedSignalAfterTerminal.body,
				differentCommandAlreadyApplied: differentCommandAlreadyApplied.body,
			});
			expect(serialized).not.toContain("SHELL_STOP_SECRET");
			expect(serialized).not.toContain("java SimpleHttpServer");
			expect(serialized).not.toContain(
				"process_tool_invocation_http_shell_stop",
			);
			expect(serialized).not.toContain("stdout");
			expect(serialized).not.toContain("stderr");
			expect(serialized).not.toContain("input_json");
			expect(serialized).not.toContain("result_json");
			expect(serialized).not.toContain("readiness_json");
			expect(serialized).not.toContain("async_lifecycle_json");
			expect(serialized).not.toContain("graph_version_http_shell_stop");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});
});

async function appendShellProcessProjection(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): Promise<void> {
	const operationId = "operation_http_shell_stop";
	const processRef = "process_tool_invocation_http_shell_stop";
	const toolInput = {
		command: "java SimpleHttpServer SHELL_STOP_SECRET_COMMAND",
		mode: "background",
		readiness: {
			kind: "http_get",
			url: "http://example.invalid/SHELL_STOP_SECRET_URL",
			expected_status: 200,
		},
		async_lifecycle: {
			kill_on_flow_terminal: true,
			kill_on_session_close: true,
		},
	};
	appendNativeDirectToolEvent(db, {
		event_id: "evt_http_shell_stop_started",
		event_type: "tools.tool_invocation.started",
		occurred_at: "2026-05-23T15:00:00.000Z",
		actor_id: "actor_captain",
		operation_id: operationId,
		payload: {
			tool_invocation_id: operationId,
			operation_id: operationId,
			tool_kind: "shell",
			tool_id: "tool:shell.exec",
			invocation_surface: "captain_agent_tool_call",
			input: toolInput,
		},
	});
	appendNativeDirectToolEvent(db, {
		event_id: "evt_http_shell_stop_completed",
		event_type: "tools.tool_invocation.completed",
		occurred_at: "2026-05-23T15:00:01.000Z",
		actor_id: "actor_captain",
		operation_id: operationId,
		payload: {
			tool_invocation_id: operationId,
			operation_id: operationId,
			operation_status: "finished",
			outcome: "success",
			result: {
				ok: true,
				summary: `Started async shell process ${processRef}.`,
				structured: {
					mode: "background",
					command_display: toolInput.command,
					cwd: db.session.project_root,
					shell: null,
					process_ref: processRef,
					status: "ready",
					timed_out: false,
					duration_ms: 3,
					ownership_scope: "tool_invocation",
					readiness: {
						kind: "http_get",
						status: "ready",
						url: toolInput.readiness.url,
						expected_status: 200,
						status_code: 200,
					},
				},
			},
		},
	});
}

function commandBody(
	clientCommandId: string,
	signal?: string,
): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload: {
			...(signal ? { signal } : {}),
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_http_shell_stop",
				turn_id: "turn_http_shell_stop",
			},
		},
	};
}

function invalidCommandBody(clientCommandId: string): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload: {
			requested_by: "HTTP_SHELL_STOP_WRONG_SESSION_SECRET",
		},
	};
}

async function postJson(
	url: string,
	body: Record<string, unknown>,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url, {
		method: "POST",
		body: JSON.stringify(body),
	});
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}
