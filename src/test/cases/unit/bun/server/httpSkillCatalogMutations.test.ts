import { handleAppServerHttpMutationRequest, createAppServerHttpMutationRouter } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { type AppServerContext } from "../../../../../server";
import { type AppServerSkillCatalogMutationRouteFacades } from "../../../../../server/http/skillCatalogMutations";

describe("server HTTP Skill catalog mutation adapter", () => {
	it("dispatches Skill catalog refresh to the framework-free facade", async () => {
		const calls: Array<{ route: string; params: unknown; body: unknown }> = [];
		const routerContext = createContext();
		const routerInput = {
				facades: createRecordingFacades(calls),
			};
		const body = commandBody({
			reason: "config_reload",
			allow_while_active_flow_runs: true,
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_skill_refresh",
				turn_id: "turn_skill_refresh",
			},
		});

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/skill-catalog/refresh",
				body: JSON.stringify(body),
			}, { facades: { skillCatalog: routerInput.facades } }),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "skill_catalog_refresh",
					params: { sessionId: "session_app_server" },
					body,
				},
			},
		);
		expect(calls).toEqual([
			{
				route: "skill_catalog_refresh",
				params: { sessionId: "session_app_server" },
				body,
			},
		]);
	});

	it("returns Skill catalog invalid JSON responses before facade dispatch", async () => {
		const routerContext = createContext();
		const routerInput = {
				facades: createThrowingFacades(),
			};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/skill-catalog/refresh",
				body: "{not json",
			}, { facades: { skillCatalog: routerInput.facades } }),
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
				path: "/sessions/session_app_server/skill-catalog/refresh",
				body: JSON.stringify({ client_command_id: "client_command_skill" }),
			}, { facades: { skillCatalog: routerInput.facades } }),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "invalid_command_envelope",
				},
			},
		);
	});

	it("returns JSON 405 and 404 for unmatched Skill catalog mutation methods", async () => {
		const routerContext = createContext();
		const routerInput = {
				facades: createThrowingFacades(),
			};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "GET",
				path: "/sessions/session_app_server/skill-catalog/refresh",
				body: "{not parsed",
			}, { facades: { skillCatalog: routerInput.facades } }),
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
			await handleAppServerHttpMutationRequest(
				createContext(),
				{
					method: "POST",
					path: "/sessions/session_app_server/skill-catalog",
					body: JSON.stringify(commandBody()),
				},
				{ facades: { skillCatalog: createThrowingFacades() } },
			),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					path: "/sessions/session_app_server/skill-catalog",
				},
			},
		);
	});

	it("dispatches Skill catalog refresh through the top-level mutation router", async () => {
		const calls: Array<{ route: string; params: unknown; body: unknown }> = [];
		const router = createAppServerHttpMutationRouter(createContext(), {
			facades: {
				skillCatalog: createRecordingFacades(calls),
			},
		});
		const body = commandBody({ reason: "refresh" });

		expectJsonResponse(
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/skill-catalog/refresh",
				body: JSON.stringify(body),
			}),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "skill_catalog_refresh",
				},
			},
		);
		expect(calls).toEqual([
			{
				route: "skill_catalog_refresh",
				params: { sessionId: "session_app_server" },
				body,
			},
		]);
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
	} as AppServerContext;
}

function commandBody(payload: Record<string, unknown> = {}) {
	return {
		client_command_id: "client_command_skill_http",
		payload,
	};
}

function createRecordingFacades(
	calls: Array<{ route: string; params: unknown; body: unknown }>,
): AppServerSkillCatalogMutationRouteFacades {
	return {
		postSkillCatalogRefreshRoute: (ignoredContext, params, body) => {
			calls.push({ route: "skill_catalog_refresh", params, body });
			return {
				http_status: 200,
				body: {
					status: "ok",
					route: "skill_catalog_refresh",
					params,
					body,
				},
			};
		},
	};
}

function createThrowingFacades(): AppServerSkillCatalogMutationRouteFacades {
	return {
		postSkillCatalogRefreshRoute: () => {
			throw new Error("unexpected facade dispatch");
		},
	};
}
