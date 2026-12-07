import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import {
	createAppServerHttpMutationRouter,
	getAppServerHttpMutationAllowedMethods,
} from "../../../../../server/http/mutationRouter";
import {
	CURRENT_HTTP_MUTATION_ROUTE_VARIANTS,
	type HttpMutationRouteCall,
	createRecordingMutationFacades,
	httpMutationBody,
	httpCommandBody,
	routePathSegments,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

describe("server HTTP mutation router", () => {
	it("recognizes every current mutation route matrix path with its mutation methods", () => {
		for (const route of CURRENT_HTTP_MUTATION_ROUTE_VARIANTS) {
			expect(
				getAppServerHttpMutationAllowedMethods(routePathSegments(route.path)),
			).toEqual(route.allowedMethods.filter((method) => method !== "GET"));
		}
	});

	it("dispatches mutation paths to the domain-specific HTTP adapters", async () => {
		const calls: HttpMutationRouteCall[] = [];
		const router = createAppServerHttpMutationRouter(createContext(), {
			facades: createRecordingMutationFacades(calls),
		});

		for (const route of CURRENT_HTTP_MUTATION_ROUTE_VARIANTS) {
			await router.handle({
				method: route.method,
				path: route.path,
				body: httpMutationBody(route),
			});
		}

		expect(calls).toEqual(
			CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.map((route) => ({
				route: route.expectedRoute,
				params: route.expectedParams,
				body: JSON.parse(httpMutationBody(route)),
			})),
		);
	});

	it("preserves route-family 405 behavior and returns 404 for unknown routes", async () => {
		const router = createAppServerHttpMutationRouter(createContext());

		expectJsonResponse(
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/teammates/teammate_1",
				body: "{not parsed",
			}),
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
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/nope",
				body: httpCommandBody({}),
			}),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					path: "/sessions/session_app_server/nope",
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
	} as AppServerContext;
}
