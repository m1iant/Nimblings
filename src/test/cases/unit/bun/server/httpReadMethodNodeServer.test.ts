import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	CURRENT_HTTP_READ_ROUTE_VARIANTS,
	createThrowingReadFacades,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

const READ_METHOD_BODY_SECRET = "HTTP_READ_METHOD_BODY_SECRET";

describe("server Node HTTP read method boundary", () => {
	it("returns method-not-allowed for read-only routes before reading bodies", async () => {
		const db = await openTempSessionDb();
		const calls: string[] = [];
		const listener = await listenAppServerNodeHttpServer(
			{
				sessionId: "session_app_server",
				projectRoot: db.session.project_root,
				db,
			} as AppServerContext,
			{
				maxBodyBytes: 8,
				readFacades: createThrowingReadFacades(calls),
			},
		);

		try {
			for (const route of CURRENT_HTTP_READ_ROUTE_VARIANTS) {
				const response = await requestUnsupportedMethod(
					`${listener.url}${route.path}`,
				);

				expect(response).toMatchObject({
					statusCode: 405,
					body: {
						status: "method_not_allowed",
						code: "method_not_allowed",
						method: "PUT",
						path: route.path.split("?")[0],
						allowed_methods: route.allowedMethods,
					},
				});
				expectReadMethodBoundaryRedacted(JSON.stringify(response.body), db);
			}

			expect(calls).toEqual([]);
		} finally {
			await listener.close();
		}
	});
});

async function requestUnsupportedMethod(
	url: string,
): Promise<{ statusCode: number; body: unknown }> {
	const response = await fetch(url, {
		method: "PUT",
		body: READ_METHOD_BODY_SECRET.repeat(20),
	});
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function expectReadMethodBoundaryRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		READ_METHOD_BODY_SECRET,
		"payload_json",
		"raw_body",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
