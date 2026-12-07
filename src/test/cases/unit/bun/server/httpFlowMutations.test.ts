import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { type AppServerContext } from "../../../../../server";
import { type AppServerFlowRunMutationRouteFacades } from "../../../../../server/http/flowMutations";

describe("server HTTP flow mutation adapter", () => {
	it("dispatches flow, input, and recovery POST routes to framework-free facades", async () => {
		const calls: RecordedCall[] = [];
		const routerContext = createContext();
		const routerInput = {
			facades: createRecordingFacades(calls),
		};
		const body = commandBody({
			requested_by: { actor_id: "actor_http" },
			answer: { approved: true },
			flow_run_id: "flow_run_recovery",
			recovery_id: "recovery_1",
		});

		for (const path of [
			"/sessions/session_app_server/flow-runs/flow_run_1/pause",
			"/sessions/session_app_server/flow-runs/flow_run_1/resume",
			"/sessions/session_app_server/flow-runs/flow_run_1/cancel",
			"/sessions/session_app_server/input-requests/input_request_1/answer",
			"/sessions/session_app_server/recoveries/cancel",
		]) {
			expectJsonResponse(await handleAppServerHttpMutationRequest(routerContext, { method: "POST", path, body }, { facades: { flow: routerInput.facades } }), {
				statusCode: 200,
				body: { status: "ok" },
			});
		}

		const parsedBody = JSON.parse(body);
		expect(calls).toEqual([
			{
				route: "flow_pause",
				params: {
					sessionId: "session_app_server",
					flowRunId: "flow_run_1",
				},
				body: parsedBody,
			},
			{
				route: "flow_resume",
				params: {
					sessionId: "session_app_server",
					flowRunId: "flow_run_1",
				},
				body: parsedBody,
			},
			{
				route: "flow_cancel",
				params: {
					sessionId: "session_app_server",
					flowRunId: "flow_run_1",
				},
				body: parsedBody,
			},
			{
				route: "input_answer",
				params: {
					sessionId: "session_app_server",
					inputRequestId: "input_request_1",
				},
				body: parsedBody,
			},
			{
				route: "recovery_cancel",
				params: { sessionId: "session_app_server" },
				body: parsedBody,
			},
		]);
	});

	it("dispatches Restart variable overrides and exact Conversation pause to their new facades", async () => {
		const calls: RecordedCall[] = [];
		const routerContext = createContext();
		const routerInput = { facades: createRecordingFacades(calls) };
		for (const [path, payload, route, params] of [
			["/sessions/session_app_server/flow-runs/flow_run_1/restart", { initial_variables: { seed: "new" } }, "flow_restart", { sessionId: "session_app_server", flowRunId: "flow_run_1" }],
			["/sessions/session_app_server/conversations/conversation_1/pause", { expected_turn_id: "turn_1" }, "conversation_pause", { sessionId: "session_app_server", conversationId: "conversation_1" }],
		] as const) {
			const body = commandBody(payload);
			expectJsonResponse(await handleAppServerHttpMutationRequest(routerContext, { method: "POST", path, body }, { facades: { flow: routerInput.facades } }), { statusCode: 200, body: { status: "ok" } });
			expect(calls.at(-1)).toEqual({ route, params, body: JSON.parse(body) });
		}
	});

	it("returns parseJsonCommandBody invalid responses before facade dispatch", async () => {
		const routerContext = createContext();
		const routerInput = {
			facades: createThrowingFacades(),
		};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/flow-runs/flow_run_1/pause",
				body: "{not json",
			}, { facades: { flow: routerInput.facades } }),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "malformed_json",
					message: "Request body must be valid JSON.",
				},
			},
		);
	});

	it("returns JSON 405 for matched mutation paths with unsupported methods", async () => {
		const routerContext = createContext();
		const routerInput = {
			facades: createThrowingFacades(),
		};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "GET",
				path: "/sessions/session_app_server/input-requests/input_request_1/answer",
				body: "{not json",
			}, { facades: { flow: routerInput.facades } }),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					method: "GET",
					allowed_methods: ["POST"],
					path: "/sessions/session_app_server/input-requests/input_request_1/answer",
				},
			},
		);
	});

	it("returns JSON 404 for unknown flow mutation routes", async () => {
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(
				createContext(),
				{
					method: "POST",
					path: "/sessions/session_app_server/flow-runs/flow_run_1/timeline",
					body: commandBody({}),
				},
				{ facades: { flow: createThrowingFacades() } },
			),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					method: "POST",
					path: "/sessions/session_app_server/flow-runs/flow_run_1/timeline",
				},
			},
		);
	});

	it("decodes URL-encoded route segments before passing params", async () => {
		const calls: RecordedCall[] = [];
		const routerContext = createContext();
		const routerInput = {
			facades: createRecordingFacades(calls),
		};

		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/flow-runs/flow%2Frun%3A1/pause",
			body: commandBody({ requested_by: { actor_id: "actor_http" } }),
		}, { facades: { flow: routerInput.facades } });

		expect(calls).toEqual([
			{
				route: "flow_pause",
				params: {
					sessionId: "session_app_server",
					flowRunId: "flow/run:1",
				},
				body: {
					client_command_id: "client_command_http",
					payload: { requested_by: { actor_id: "actor_http" } },
				},
			},
		]);
	});
});

type RecordedCall = {
	route: string;
	params: unknown;
	body: unknown;
};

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
	} as AppServerContext;
}

function commandBody(payload: Record<string, unknown>): string {
	return JSON.stringify({
		client_command_id: "client_command_http",
		payload,
	});
}

function createRecordingFacades(
	calls: RecordedCall[],
): AppServerFlowRunMutationRouteFacades {
	return {
		postFlowRunPauseRoute: recordRoute(calls, "flow_pause"),
		postFlowRunRestartRoute: recordRoute(calls, "flow_restart"),
		postConversationPauseRoute: recordRoute(calls, "conversation_pause"),
		postFlowRunResumeRoute: recordRoute(calls, "flow_resume"),
		postFlowRunCancelRoute: recordRoute(calls, "flow_cancel"),
		postInputRequestAnswerRoute: recordRoute(calls, "input_answer"),
		postRecoveryRestartRoute: recordRoute(calls, "recovery_restart"),
		postRecoveryCancelRoute: recordRoute(calls, "recovery_cancel"),
	};
}

function createThrowingFacades(): AppServerFlowRunMutationRouteFacades {
	const route = () => {
		throw new Error("unexpected facade dispatch");
	};
	return {
		postFlowRunPauseRoute: route,
		postFlowRunRestartRoute: route,
		postConversationPauseRoute: route,
		postFlowRunResumeRoute: route,
		postFlowRunCancelRoute: route,
		postInputRequestAnswerRoute: route,
		postRecoveryRestartRoute: route,
		postRecoveryCancelRoute: route,
	};
}

function recordRoute(calls: RecordedCall[], route: string) {
	return (ignoredContext: AppServerContext, params: unknown, body: unknown) => {
		calls.push({ route, params, body });
		return {
			http_status: 200,
			body: { status: "ok", route, params, body },
		};
	};
}
