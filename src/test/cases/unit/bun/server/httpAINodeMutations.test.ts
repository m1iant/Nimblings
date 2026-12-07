import { handleAppServerHttpMutationRequest, createAppServerHttpMutationRouter } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { type AINodeInteractionService, type AppServerContext, postAINodeContinueRoute, postAINodeMessageRoute } from "../../../../../server";
import { type AppServerAINodeMutationRouteFacades } from "../../../../../server/http/aiNodeMutations";
import { commandResultDTOSchema } from "../../../../../core";

describe("server HTTP AINode mutation adapter", () => {
	it("dispatches AINode POST routes to the injected service", async () => {
		const calls: RecordedServiceCall[] = [];
		const routerContext = createContext(createService(calls));

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/ai-nodes/node_run_1/messages",
				body: commandBody({
					requested_by: { actor_id: "actor_http" },
					message_text: "Use the saved notes.",
				}),
			}),
			{
				statusCode: 200,
				body: {
					status: "completed",
					command_id: "client_command_http",
					command_type: "ai_node.message",
				},
			},
		);

		expect(calls).toEqual([
			{
				method: "submitMessage",
				input: {
					sessionId: "session_app_server",
					projectRoot: "/project",
					commandId: "client_command_http",
					clientCommandId: "client_command_http",
					nodeRunId: "node_run_1",
					messageText: "Use the saved notes.",
					inputContent: undefined,
					requestedBy: {
						actorId: "actor_http",
						conversationId: undefined,
						turnId: undefined,
					},
				},
			},
		]);
	});

	it("returns JSON 400 for malformed envelopes and invalid AINode payloads", async () => {
		const routerContext = createContext(createThrowingService());
		const path = "/sessions/session_app_server/ai-nodes/node_run_1/messages";

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, { method: "POST", path, body: "{not json" }),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "malformed_json",
					message: "Request body must be valid JSON.",
				},
			},
		);
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path,
				body: commandBody({
					requested_by: { actor_id: "actor_http" },
					message_text: "hello",
					mode: "fast",
				}),
			}),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "unsupported_ai_node_message_field",
					node_run_id: "node_run_1",
				},
			},
		);
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path,
				body: commandBody({
					requested_by: { actor_id: "actor_http" },
					message_text: "hello",
					expected_active_turn_id: "turn_active",
				}),
			}),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "unsupported_ai_node_message_field",
					node_run_id: "node_run_1",
				},
			},
		);
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path,
					body: commandBody({
						requested_by: { actor_id: "actor_http" },
						message_text: "   ",
				}),
			}),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "invalid_message_text",
					node_run_id: "node_run_1",
				},
			},
		);
	});

	it("returns JSON 405 for matched AINode mutation paths with unsupported methods", async () => {
		const routerContext = createContext(createThrowingService());

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "GET",
				path: "/sessions/session_app_server/ai-nodes/node_run_1/messages",
				body: "{not parsed",
			}),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					method: "GET",
					allowed_methods: ["POST"],
					path: "/sessions/session_app_server/ai-nodes/node_run_1/messages",
				},
			},
		);
	});

	it("returns JSON 404 for unknown AINode mutation routes and wrong sessions", async () => {
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(
				createContext(createThrowingService()),
				{
					method: "POST",
					path: "/sessions/session_app_server/ai-nodes/node_run_1/history",
					body: commandBody({}),
				},
			),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					path: "/sessions/session_app_server/ai-nodes/node_run_1/history",
				},
			},
		);
		// AINode-local Stop is retired: its route no longer exists (Flow Stop ends the node).
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(
				createContext(createThrowingService()),
				{
					method: "POST",
					path: "/sessions/session_app_server/ai-nodes/node_run_1/stop",
					body: commandBody({}),
				},
			),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					path: "/sessions/session_app_server/ai-nodes/node_run_1/stop",
				},
			},
		);

		const response = await postAINodeContinueRoute(
			createContext(createThrowingService()),
			{ sessionId: "other_session", nodeRunId: "node_run_1" },
			commandObject({ requested_by: { actor_id: "actor_http" } }),
		);
		expect(response).toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "other_session",
				node_run_id: "node_run_1",
			},
		});
	});

	it("returns a schema-valid failed DTO when the AINode service is missing", async () => {
		const response = await postAINodeMessageRoute(
			createContext(),
			{ sessionId: "session_app_server", nodeRunId: "node_run_1" },
				commandObject({
					requested_by: { actor_id: "actor_http" },
					message_text: "hello",
				}),
		);

		expect(response.http_status).toBe(200);
		expect(response.body).toMatchObject({
			status: "failed",
			command_id: "client_command_http",
			command_type: "ai_node.message",
			error: { code: "ai_node_interaction_service_missing" },
		});
		expect(() => commandResultDTOSchema.parse(response.body)).not.toThrow();
	});

	it("dispatches AINode routes through the top-level mutation router", async () => {
		const calls: RecordedRouteCall[] = [];
		const router = createAppServerHttpMutationRouter(createContext(), {
			facades: {
				aiNode: createRecordingFacades(calls),
			},
		});

		expectJsonResponse(
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/ai-nodes/node_run_1/messages",
					body: commandBody({
						requested_by: { actor_id: "actor_http" },
						message_text: "hello",
					}),
			}),
			{ statusCode: 200, body: { status: "ok", route: "message" } },
		);
		expectJsonResponse(
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/ai-nodes/node_run_1/continue",
				body: commandBody({
					requested_by: { actor_id: "actor_http" },
				}),
			}),
			{ statusCode: 200, body: { status: "ok", route: "continue" } },
		);

		expect(calls).toEqual([
			{
				route: "message",
				params: {
					sessionId: "session_app_server",
					nodeRunId: "node_run_1",
				},
					body: commandObject({
						requested_by: { actor_id: "actor_http" },
						message_text: "hello",
					}),
			},
			{
				route: "continue",
				params: {
					sessionId: "session_app_server",
					nodeRunId: "node_run_1",
				},
				body: commandObject({
					requested_by: { actor_id: "actor_http" },
				}),
			},
		]);
	});
});

type RecordedServiceCall = {
	method: "submitMessage" | "continueAfterTurn";
	input: unknown;
};

type RecordedRouteCall = {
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

function createContext(service?: AINodeInteractionService): AppServerContext {
	return {
		sessionId: "session_app_server",
		projectRoot: "/project",
		aiNodeInteractionService: service,
	} as AppServerContext;
}

function commandBody(payload: Record<string, unknown>): string {
	return JSON.stringify(commandObject(payload));
}

function commandObject(payload: Record<string, unknown>) {
	return {
		client_command_id: "client_command_http",
		payload,
	};
}

function createService(
	calls: RecordedServiceCall[],
): AINodeInteractionService {
	return {
		submitMessage(input) {
			calls.push({ method: "submitMessage", input });
			return commandResultDTOSchema.parse({
				status: "completed",
				command_id: input.commandId,
				command_type: "ai_node.message",
				read_model_hint: {
					kind: "session_page",
					session_id: input.sessionId,
				},
			});
		},
		continueAfterTurn(input) {
			calls.push({ method: "continueAfterTurn", input });
			return commandResultDTOSchema.parse({
				status: "completed",
				command_id: input.commandId,
				command_type: "ai_node.continue",
				read_model_hint: {
					kind: "session_page",
					session_id: input.sessionId,
				},
			});
		},
	};
}

function createThrowingService(): AINodeInteractionService {
	return {
		submitMessage() {
			throw new Error("unexpected AINode message service call");
		},
		continueAfterTurn() {
			throw new Error("unexpected AINode continue service call");
		},
	};
}

function createRecordingFacades(
	calls: RecordedRouteCall[],
): AppServerAINodeMutationRouteFacades {
	return {
		postAINodeMessageRoute: recordRoute(calls, "message"),
		postAINodeContinueRoute: recordRoute(calls, "continue"),
	};
}

function recordRoute(calls: RecordedRouteCall[], route: string) {
	return (ignoredContext: AppServerContext, params: unknown, body: unknown) => {
		calls.push({ route, params, body });
		return {
			http_status: 200,
			body: { status: "ok", route },
		};
	};
}
