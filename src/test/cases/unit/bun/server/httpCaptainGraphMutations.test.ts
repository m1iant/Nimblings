import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { type AppServerContext } from "../../../../../server";
import { type AppServerCaptainGraphMutationRouteFacades } from "../../../../../server/http/captainGraphMutations";
import { type JsonCommandBody, type RouteFacadeResponse } from "../../../../../server/http/types";

describe("server HTTP captain/graph mutation adapter", () => {
	it("does not recognize or dispatch the retired Captain Turn Stop URL", async () => {
		const calls: RecordedCall[] = [];
		const routerContext = createContext();
		const routerInput = { facades: createRecordingFacades(calls) };
		expectJsonResponse(await handleAppServerHttpMutationRequest(routerContext, { method: "POST", path: "/sessions/session_app_server/captain-turns/turn_1/stop",
			body: JSON.stringify(commandBody("retired_stop", { conversation_id: "conversation_captain" })) }, { facades: { captainGraph: routerInput.facades } }),
			{ statusCode: 404, body: { status: "not_found" } });
		expect(calls).toEqual([]);
	});
	it("dispatches POST mutation paths to framework-free facades with params and command envelopes", async () => {
		const calls: RecordedCall[] = [];
		const routerContext = createContext();
		const routerInput = {
			facades: createRecordingFacades(calls),
		};

		const captainBody = commandBody("client_captain", {
			message_text: "Build the first graph.",
		});
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/captain-turns",
				body: JSON.stringify(captainBody),
			}, { facades: { captainGraph: routerInput.facades } }),
			{
				statusCode: 202,
				body: {
					status: "accepted",
					route: "captain_user_message",
					params: { sessionId: "session_app_server" },
					client_command_id: "client_captain",
				},
			},
		);
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/graph/runs",
			body: JSON.stringify(
				commandBody("client_run_latest", {
					conversation_id: "conversation_captain",
					requested_by: { actor_id: "actor_1" },
				}),
			),
		}, { facades: { captainGraph: routerInput.facades } });

		const controlBody = commandBody("client_pause_captain", {
			conversation_id: "conversation_captain",
		});
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/captain-turns/turn%3A1/pause",
			body: JSON.stringify(controlBody),
		}, { facades: { captainGraph: routerInput.facades } });
		const resumeBody = commandBody("client_resume_captain", {
			conversation_id: "conversation_captain",
		});
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/captain-turns/turn%3A1/resume",
			body: JSON.stringify(resumeBody),
		}, { facades: { captainGraph: routerInput.facades } });

		const confirmBody = commandBody("client_confirm", {
			preview_id: "preview_1",
			confirmed: true,
			preview_hash: "hash_1",
		});
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/graph-previews/confirm",
			body: JSON.stringify(confirmBody),
		}, { facades: { captainGraph: routerInput.facades } });
		const restoreBody = commandBody("client_restore", {
			preview_id: "preview_1",
			preview_hash: "hash_1",
			source: "webui_graph_preview_restore",
		});
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/graph-previews/restore",
			body: JSON.stringify(restoreBody),
		}, { facades: { captainGraph: routerInput.facades } });
		const promptBody = commandBody("client_prompt_update", {
			graph_id: "graph_1",
			base_snapshot_id: "snapshot_1",
			graph_node_id: "ai_1",
			initial_prompt: "Revised task",
			requested_by: { actor_id: "actor_1" },
		});
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/graph-previews/ai-node",
			body: JSON.stringify(promptBody),
		}, { facades: { captainGraph: routerInput.facades } });

		const runBody = commandBody("client_run", {
			requested_by: { actor_id: "actor_1" },
		});
		await handleAppServerHttpMutationRequest(routerContext, {
			method: "POST",
			path: "/sessions/session_app_server/graph-versions/graph%3Av1/runs",
			body: JSON.stringify(runBody),
		}, { facades: { captainGraph: routerInput.facades } });

		expect(calls).toEqual([
			{
				route: "captain_user_message",
				contextSessionId: "session_app_server",
				params: { sessionId: "session_app_server" },
				body: captainBody,
			},
			{
				route: "graph_run",
				contextSessionId: "session_app_server",
				params: { sessionId: "session_app_server" },
				body: commandBody("client_run_latest", {
					conversation_id: "conversation_captain",
					requested_by: { actor_id: "actor_1" },
				}),
			},
			{
				route: "captain_turn_pause",
				contextSessionId: "session_app_server",
				params: { sessionId: "session_app_server", turnId: "turn:1" },
				body: controlBody,
			},
			{
				route: "captain_turn_resume",
				contextSessionId: "session_app_server",
				params: { sessionId: "session_app_server", turnId: "turn:1" },
				body: resumeBody,
			},
			{
				route: "graph_preview_confirm",
				contextSessionId: "session_app_server",
				params: { sessionId: "session_app_server" },
				body: confirmBody,
			},
			{
				route: "graph_preview_restore",
				contextSessionId: "session_app_server",
				params: { sessionId: "session_app_server" },
				body: restoreBody,
			},
			{
				route: "graph_ai_node_update",
				contextSessionId: "session_app_server",
				params: { sessionId: "session_app_server" },
				body: promptBody,
			},
			{
				route: "graph_version_run",
				contextSessionId: "session_app_server",
				params: {
					sessionId: "session_app_server",
					graphVersionId: "graph:v1",
				},
				body: runBody,
			},
		]);
	});

	it("returns the JSON parser response for invalid command bodies", async () => {
		const routerContext = createContext();
		const routerInput = {
			facades: createThrowingFacades(),
		};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/captain-turns",
				body: "{not json",
			}, { facades: { captainGraph: routerInput.facades } }),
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

	it("returns JSON 404 for the removed conversation-scoped Preview route", async () => {
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(
				createContext(),
				{
					method: "POST",
					path: "/sessions/session_app_server/graph-previews",
					body: JSON.stringify(commandBody("client_removed", {})),
				},
				{ facades: { captainGraph: createThrowingFacades() } },
			),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					method: "POST",
					path: "/sessions/session_app_server/graph-previews",
				},
			},
		);
	});

	it("does not expose the retired Captain Turn stop route", async () => {
		const routerContext = createContext();
		const routerInput = { facades: createThrowingFacades() };
		const response = await handleAppServerHttpMutationRequest(routerContext, { method: "POST", path: "/sessions/session_app_server/captain-turns/turn_1/stop", body: JSON.stringify(commandBody("retired_stop", {})) }, { facades: { captainGraph: routerInput.facades } });
		expect(response.statusCode).toBe(404);
	});

	it("returns JSON 404 for unknown mutation routes", async () => {
		const routerContext = createContext();
		const routerInput = {
			facades: createThrowingFacades(),
		};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/graph-previews/preview_1",
				body: JSON.stringify(commandBody("client_unknown", {})),
			}, { facades: { captainGraph: routerInput.facades } }),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					method: "POST",
					path: "/sessions/session_app_server/graph-previews/preview_1",
				},
			},
		);
	});
});

type RecordedCall = {
	route: string;
	contextSessionId: string;
	params: unknown;
	body: JsonCommandBody;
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

function commandBody(
	clientCommandId: string,
	payload: Record<string, unknown>,
): JsonCommandBody {
	return {
		client_command_id: clientCommandId,
		payload,
	};
}

function createRecordingFacades(
	calls: RecordedCall[],
): AppServerCaptainGraphMutationRouteFacades {
	return {
		postCaptainUserMessageRoute: recordRoute(calls, "captain_user_message"),
		postCaptainTurnControlRoute: (context, params, body, action) =>
			recordRoute(calls, `captain_turn_${action}`)(context, params, body),
		postGraphPreviewConfirmRoute: recordRoute(calls, "graph_preview_confirm"),
		postGraphPreviewRestoreRoute: recordRoute(calls, "graph_preview_restore"),
		postGraphAINodeUpdateRoute: recordRoute(calls, "graph_ai_node_update"),
		postFlowRunRoute: recordRoute(calls, "graph_run"),
		postGraphVersionRunRoute: recordRoute(calls, "graph_version_run"),
	};
}

function createThrowingFacades(): AppServerCaptainGraphMutationRouteFacades {
	const route = () => {
		throw new Error("unexpected facade dispatch");
	};
	return {
		postCaptainUserMessageRoute: route,
		postCaptainTurnControlRoute: route,
		postGraphPreviewConfirmRoute: route,
		postGraphPreviewRestoreRoute: route,
		postGraphAINodeUpdateRoute: route,
		postFlowRunRoute: route,
		postGraphVersionRunRoute: route,
	};
}

function recordRoute(
	calls: RecordedCall[],
	route: string,
): (
	context: AppServerContext,
	params: unknown,
	body: JsonCommandBody,
) => RouteFacadeResponse<unknown> {
	return (context, params, body) => {
		calls.push({
			route,
			contextSessionId: context.sessionId,
			params,
			body,
		});
		return {
			http_status: 202,
			body: {
				status: "accepted",
				route,
				params,
				client_command_id: body.client_command_id,
			},
		};
	};
}
