import { resolveSessionDbRef } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	CURRENT_HTTP_READ_ROUTE_VARIANTS,
	type HttpReadRouteCall,
	createRecordingReadFacades,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

describe("server Node HTTP read route matrix", () => {
	it("dispatches every current read route matrix path through the real listener", async () => {
		const calls: HttpReadRouteCall[] = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			readFacades: createRecordingReadFacades(calls),
		});

		try {
			for (const route of CURRENT_HTTP_READ_ROUTE_VARIANTS) {
				const response = await fetchJson(`${listener.url}${route.path}`);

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
			CURRENT_HTTP_READ_ROUTE_VARIANTS.map((route) => ({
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
