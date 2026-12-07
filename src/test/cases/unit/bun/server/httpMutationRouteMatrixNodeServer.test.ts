import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	CURRENT_HTTP_MUTATION_ROUTE_VARIANTS,
	type HttpMutationRouteCall,
	createRecordingMutationFacades,
	httpMutationBody,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

describe("server Node HTTP mutation route matrix", () => {
	it("dispatches every current mutation route matrix path through the real listener", async () => {
		const calls: HttpMutationRouteCall[] = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			mutationFacades: createRecordingMutationFacades(calls),
		});

		try {
			for (const route of CURRENT_HTTP_MUTATION_ROUTE_VARIANTS) {
				const response = await fetchJson(`${listener.url}${route.path}`, {
					method: route.method,
					body: httpMutationBody(route),
				});

				expect(response).toMatchObject({
					statusCode: 200,
					body: {
						status: "ok",
						route: route.expectedRoute,
						params: route.expectedParams as Record<string, unknown>,
					},
				});
			}
		} finally {
			await listener.close();
		}

		expect(calls).toEqual(
			CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.map((route) => ({
				route: route.expectedRoute,
				params: route.expectedParams,
				body: JSON.parse(httpMutationBody(route)),
			})),
		);
	});
});

function createContext(): AppServerContext {
	return {
		sessionId: "session_app_server",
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
