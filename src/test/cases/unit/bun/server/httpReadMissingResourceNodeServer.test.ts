import { resolveSessionDbRef } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	CURRENT_RESOURCE_SCOPED_HTTP_READ_ROUTE_VARIANTS,
	type HttpReadRouteCall,
	createMissingReadFacades,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

describe("server Node HTTP read missing-resource boundary", () => {
	it("returns not-found for every current resource read route through the real listener", async () => {
		const calls: HttpReadRouteCall[] = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			readFacades: createMissingReadFacades(calls),
		});

		try {
			for (const route of CURRENT_RESOURCE_SCOPED_HTTP_READ_ROUTE_VARIANTS) {
				const response = await fetchJson(`${listener.url}${route.path}`);

				expect(response).toMatchObject({
					statusCode: 404,
					body: {
						status: "not_found",
						route: route.expectedRoute,
						params: route.expectedParams as Record<string, unknown>,
					},
				});
				expectMissingResourceReadRedacted(JSON.stringify(response.body));
			}
		} finally {
			await listener.close();
		}

		expect(calls).toEqual(
			CURRENT_RESOURCE_SCOPED_HTTP_READ_ROUTE_VARIANTS.map((route) => ({
				route: route.expectedRoute,
				params: route.expectedParams,
			})),
		);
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

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function expectMissingResourceReadRedacted(serialized: string): void {
	for (const forbidden of [
		"project_root",
		"db_path",
		"/tmp/nimblings-project",
		"sessions/session_app_server.sqlite",
		"payload_json",
		"diagnostics_json",
		"content_refs_json",
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
