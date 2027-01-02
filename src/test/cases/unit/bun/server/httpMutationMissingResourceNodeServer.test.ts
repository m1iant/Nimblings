import { resolveSessionDbRef } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	CURRENT_HTTP_MUTATION_ROUTE_VARIANTS,
	type HttpMutationRouteCall,
	createMissingMutationFacades,
	httpMutationBody,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

describe("server Node HTTP mutation missing-resource boundary", () => {
	it("returns not-found for every current mutation route through the real listener without echoing command bodies", async () => {
		const calls: HttpMutationRouteCall[] = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			mutationFacades: createMissingMutationFacades(calls),
		});
		const requests = CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.map((route) => ({
			route,
			body: httpMutationBody(
				route,
				["set_archived_item", "conversation_model_selection", "input_delivery_cancel", "model_retry_wake"].includes(
					route.expectedRoute,
				)
					? route.payload
					: {
							...route.payload,
							secret_marker: "HTTP_MUTATION_MISSING_RESOURCE_BODY_SECRET",
						},
			),
		}));

		try {
			for (const { route, body } of requests) {
				const response = await fetchJson(`${listener.url}${route.path}`, {
					method: route.method,
					body,
				});

				expect(response).toMatchObject({
					statusCode: 404,
					body: {
						status: "not_found",
						route: route.expectedRoute,
						params: route.expectedParams as Record<string, unknown>,
					},
				});
				expectMissingMutationRedacted(JSON.stringify(response.body));
			}
		} finally {
			await listener.close();
		}

		expect(calls).toEqual(
			requests.map(({ route, body }) => ({
				route: route.expectedRoute,
				params: route.expectedParams,
				body: JSON.parse(body),
			})),
		);
	});
	it("rejects extra fields in archive, configuration, delivery and retry hint bodies before dispatch", async () => {
		const calls: HttpMutationRouteCall[] = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			mutationFacades: createMissingMutationFacades(calls),
		});
		try {
			for (const route of CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.filter((route) =>
				["set_archived_item", "conversation_model_selection", "input_delivery_cancel", "model_retry_wake"].includes(
					route.expectedRoute,
				),
			)) {
				const response = await fetchJson(`${listener.url}${route.path}`, {
					method: route.method,
					body: httpMutationBody(route, {
						...route.payload,
						secret_marker: "HTTP_MUTATION_MISSING_RESOURCE_BODY_SECRET",
					}),
				});
				expect(response).toMatchObject({
					statusCode: 400,
					body: {
						status: "invalid_request",
						code:
							route.expectedRoute === "set_archived_item" ? "archive_change_invalid" : route.expectedRoute === "conversation_model_selection" ? "model_selection_invalid" : route.expectedRoute === "input_delivery_cancel"
								? "input_delivery_request_invalid"
								: "model_retry_request_invalid",
					},
				});
				expectMissingMutationRedacted(JSON.stringify(response.body));
			}
		} finally {
			await listener.close();
		}
		expect(calls).toEqual([]);
	});
});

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

async function fetchJson(
	url: string,
	init: RequestInit,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url, init);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function expectMissingMutationRedacted(serialized: string): void {
	for (const forbidden of [
		"HTTP_MUTATION_MISSING_RESOURCE_BODY_SECRET",
		"secret_marker",
		"client_command_http",
		"payload",
		"project_root",
		"db_path",
		"/tmp/nimblings-project",
		"sessions/session_app_server.sqlite",
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
