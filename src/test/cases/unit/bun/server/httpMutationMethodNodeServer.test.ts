import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	CURRENT_HTTP_MUTATION_ROUTE_VARIANTS,
	createThrowingMutationFacades,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

describe("server Node HTTP mutation method boundary", () => {
	it("returns method-not-allowed responses before mutation facade dispatch", async () => {
		const db = await openTempSessionDb();
		const calls: string[] = [];
		const listener = await listenAppServerNodeHttpServer(
			{
				sessionId: "session_app_server",
				projectRoot: db.session.project_root,
				db,
			} as AppServerContext,
			{
				mutationFacades: createThrowingMutationFacades(calls),
			},
		);

		try {
			for (const route of CURRENT_HTTP_MUTATION_ROUTE_VARIANTS) {
				const response = await requestUnsupportedMethod(
					`${listener.url}${route.path}`,
				);

				expect(response).toMatchObject({
					statusCode: 405,
					body: {
						status: "method_not_allowed",
						code: "method_not_allowed",
						method: "PUT",
						path: route.path,
						allowed_methods: route.allowedMethods,
					},
				});
				expectRedacted(JSON.stringify(response.body), db);
			}

			expect(calls).toEqual([]);
		} finally {
			await listener.close();
		}
	});

	it("returns method-not-allowed before reading oversized unsupported-method bodies", async () => {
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
				mutationFacades: createThrowingMutationFacades(calls),
			},
		);

		try {
			const response = await requestUnsupportedMethod(
				`${listener.url}/sessions/session_app_server/captain-turns`,
				"HTTP_MUTATION_METHOD_OVERSIZED_SECRET".repeat(20),
			);

			expect(response).toMatchObject({
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					method: "PUT",
					path: "/sessions/session_app_server/captain-turns",
					allowed_methods: ["POST"],
				},
			});
			expectRedacted(JSON.stringify(response.body), db);
			expect(calls).toEqual([]);
		} finally {
			await listener.close();
		}
	});
});

async function requestUnsupportedMethod(
	url: string,
	body = JSON.stringify({
		client_command_id: "client_http_method_not_allowed",
		payload: {
			secret: "HTTP_MUTATION_METHOD_SECRET",
		},
	}),
): Promise<{ statusCode: number; body: unknown }> {
	const response = await fetch(url, {
		method: "PUT",
		body,
	});
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function expectRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"HTTP_MUTATION_METHOD_SECRET",
		"HTTP_MUTATION_METHOD_OVERSIZED_SECRET",
		"client_http_method_not_allowed",
		"payload_json",
		"raw_body",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
