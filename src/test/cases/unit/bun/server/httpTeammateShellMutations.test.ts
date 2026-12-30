import { resolveSessionDbRef } from "../../../../../storage";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { type AppServerContext } from "../../../../../server";
import { type AppServerTeammateShellMutationRouteFacades } from "../../../../../server/http/teammateShellMutations";

describe("server HTTP teammate/shell mutation adapter", () => {
	it("dispatches teammate and shell mutation paths to framework-free facades", async () => {
		const calls: Array<{ route: string; params: unknown; body: unknown }> = [];
		const routerContext = createContext();
		const routerInput = {
				facades: createRecordingFacades(calls),
			};

		const createBody = commandBody({
			requested_by: { actor_id: "user_1" },
			id: "teammate_1",
			name: "Planner",
			description: "Plans work.",
			prompt: "Plan carefully.",
		});
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/teammates",
				body: JSON.stringify(createBody),
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "teammate_create",
					params: { sessionId: "session_app_server" },
					body: createBody,
				},
			},
		);

		const updateBody = commandBody({
			requested_by: { actor_id: "user_1" },
			name: "Builder",
		});
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "PATCH",
				path: "/sessions/session_app_server/teammates/teammate%3Aone",
				body: JSON.stringify(updateBody),
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "teammate_update",
					params: {
						sessionId: "session_app_server",
						teammateId: "teammate:one",
					},
					body: updateBody,
				},
			},
		);

		const deleteBody = commandBody({
			requested_by: { actor_id: "user_1" },
		});
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "DELETE",
			path: "/sessions/session_app_server/teammates/teammate_1",
			body: JSON.stringify(deleteBody),
		}, { facades: { teammateShell: routerInput.facades } });

		const refreshBody = commandBody({
			requested_by: { actor_id: "user_1" },
			mode: "read_only_diagnostics",
		});
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/teammates/refresh",
			body: JSON.stringify(refreshBody),
		}, { facades: { teammateShell: routerInput.facades } });

		const stopBody = commandBody({
			requested_by: { actor_id: "user_1" },
			signal: "SIGTERM",
		});
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/operations/operation%3A1/shell-process/stop",
				body: JSON.stringify(stopBody),
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 202,
				body: {
					status: "ok",
					route: "shell_process_stop",
					params: {
						sessionId: "session_app_server",
						operationId: "operation:1",
					},
					body: stopBody,
				},
			},
		);

		const confirmBody = commandBody({ requested_by: { actor_id: "user_1" } });
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/operations/operation%3A1/shell-process/confirm-ended",
				body: JSON.stringify(confirmBody),
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 202,
				body: {
					status: "ok",
					route: "shell_process_confirm_ended",
					params: { sessionId: "session_app_server", operationId: "operation:1" },
					body: confirmBody,
				},
			},
		);

		const agentStopBody = commandBody({ requested_by: { actor_id: "user_1" } });
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/agent-spawns/spawn%3A1/stop",
				body: JSON.stringify(agentStopBody),
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 202,
				body: {
					status: "ok",
					route: "agent_spawn_stop",
					params: { sessionId: "session_app_server", agentSpawnId: "spawn:1" },
					body: agentStopBody,
				},
			},
		);

		const moveBody = commandBody({ requested_by: { actor_id: "user_1" } });
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/operations/operation%3A1/move-to-background",
				body: JSON.stringify(moveBody),
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 202,
				body: {
					status: "ok",
					route: "tool_call_move_to_background",
					params: { sessionId: "session_app_server", operationId: "operation:1" },
					body: moveBody,
				},
			},
		);

		expect(calls).toEqual([
			{
				route: "teammate_create",
				params: { sessionId: "session_app_server" },
				body: createBody,
			},
			{
				route: "teammate_update",
				params: {
					sessionId: "session_app_server",
					teammateId: "teammate:one",
				},
				body: updateBody,
			},
			{
				route: "teammate_delete",
				params: {
					sessionId: "session_app_server",
					teammateId: "teammate_1",
				},
				body: deleteBody,
			},
			{
				route: "teammates_refresh",
				params: { sessionId: "session_app_server" },
				body: refreshBody,
			},
			{
				route: "shell_process_stop",
				params: {
					sessionId: "session_app_server",
					operationId: "operation:1",
				},
				body: stopBody,
			},
			{
				route: "shell_process_confirm_ended",
				params: { sessionId: "session_app_server", operationId: "operation:1" },
				body: confirmBody,
			},
			{
				route: "agent_spawn_stop",
				params: { sessionId: "session_app_server", agentSpawnId: "spawn:1" },
				body: agentStopBody,
			},
			{
				route: "tool_call_move_to_background",
				params: { sessionId: "session_app_server", operationId: "operation:1" },
				body: moveBody,
			},
		]);
	});

	it("returns teammate/shell invalid JSON responses before facade dispatch", async () => {
		const routerContext = createContext();
		const routerInput = {
				facades: createThrowingFacades(),
			};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/teammates",
				body: "{not json",
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "malformed_json",
				},
			},
		);

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/teammates",
				body: JSON.stringify({ client_command_id: "client_command_1" }),
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "invalid_command_envelope",
				},
			},
		);
	});

	it("returns teammate/shell JSON 405 for matched routes with unsupported methods", async () => {
		const routerContext = createContext();
		const routerInput = {
				facades: createThrowingFacades(),
			};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "GET",
				path: "/sessions/session_app_server/teammates",
				body: "{not parsed",
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					allowed_methods: ["POST"],
				},
			},
		);

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/teammates/teammate_1",
				body: "{not parsed",
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					allowed_methods: ["PATCH", "DELETE"],
				},
			},
		);

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "PATCH",
				path: "/sessions/session_app_server/operations/operation_1/shell-process/stop",
				body: "{not parsed",
			}, { facades: { teammateShell: routerInput.facades } }),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					allowed_methods: ["POST"],
				},
			},
		);
	});

	it("returns JSON 404 for unknown routes", async () => {
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(
				createContext(),
				{
					method: "POST",
					path: "/sessions/session_app_server/operations/operation_1/shell-process",
					body: JSON.stringify(commandBody()),
				},
				{ facades: { teammateShell: createThrowingFacades() } },
			),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					path: "/sessions/session_app_server/operations/operation_1/shell-process",
				},
			},
		);
	});
});

function expectJsonResponse(
	response: {
		statusCode: number;
		headers: Record<string, string>;
		body: string;
	},
	expected: { statusCode: number; body: Record<string, unknown> },
): void {
	expect(response).toMatchObject({
		statusCode: expected.statusCode,
		headers: { "content-type": "application/json" },
	});
	expect(JSON.parse(response.body)).toMatchObject(expected.body);
}

function createContext(): AppServerContext {
	return {
		sessionId: "session_app_server",
		projectRoot: "/tmp/nimblings-project",
		db: {
			session: {
				session_id: "session_app_server",
				project_root: "/tmp/nimblings-project",
				db_path: resolveSessionDbRef({ project_root: "/tmp/nimblings-project", session_id: "session_app_server" }).db_path,
			},
		},
	} as AppServerContext;
}

function commandBody(payload: Record<string, unknown> = {}): {
	client_command_id: string;
	payload: Record<string, unknown>;
} {
	return {
		client_command_id: "client_command_1",
		payload,
	};
}

function createRecordingFacades(
	calls: Array<{ route: string; params: unknown; body: unknown }>,
): AppServerTeammateShellMutationRouteFacades {
	return {
		postTeammateCreateRoute: recordRoute(calls, "teammate_create"),
		patchTeammateUpdateRoute: recordRoute(calls, "teammate_update"),
		deleteTeammateRoute: recordRoute(calls, "teammate_delete"),
		postTeammatesRefreshRoute: recordRoute(calls, "teammates_refresh"),
		postShellProcessStopRoute: recordRoute(calls, "shell_process_stop", 202),
		postShellProcessConfirmEndedRoute: recordRoute(calls, "shell_process_confirm_ended", 202),
		postAgentSpawnStopRoute: recordRoute(calls, "agent_spawn_stop", 202),
		postToolCallMoveToBackgroundRoute: recordRoute(calls, "tool_call_move_to_background", 202),
	};
}

function createThrowingFacades(): AppServerTeammateShellMutationRouteFacades {
	const route = () => {
		throw new Error("unexpected facade dispatch");
	};
	return {
		postTeammateCreateRoute: route,
		patchTeammateUpdateRoute: route,
		deleteTeammateRoute: route,
		postTeammatesRefreshRoute: route,
		postShellProcessStopRoute: route,
		postShellProcessConfirmEndedRoute: route,
		postAgentSpawnStopRoute: route,
		postToolCallMoveToBackgroundRoute: route,
	};
}

function recordRoute(
	calls: Array<{ route: string; params: unknown; body: unknown }>,
	route: string,
	httpStatus = 200,
): (
	ignoredContext: AppServerContext,
	params: unknown,
	body: unknown,
) => {
	http_status: number;
	body: unknown;
} {
	return (ignoredContext, params, body) => {
		calls.push({ route, params, body });
		return {
			http_status: httpStatus,
			body: { status: "ok", route, params, body },
		};
	};
}
