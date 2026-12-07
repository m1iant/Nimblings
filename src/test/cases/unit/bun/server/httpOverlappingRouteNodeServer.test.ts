import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	type AppServerHttpMutationRouteFacades,
	type AppServerReadRouteFacades,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const OVERLAP_BODY_SECRET = "HTTP_OVERLAP_BODY_SECRET";
const OVERLAP_OVERSIZED_SECRET = "HTTP_OVERLAP_OVERSIZED_SECRET";

describe("server Node HTTP overlapping read and mutation routes", () => {
	it("dispatches GET teammate detail and POST teammate refresh separately", async () => {
		const db = await openTempSessionDb();
		const readCalls: Array<{ route: string; teammateId: string }> = [];
		const mutationCalls: Array<{ route: string; commandId: string }> = [];
		const listener = await listenAppServerNodeHttpServer(
			{
				sessionId: "session_app_server",
				projectRoot: db.session.project_root,
				db,
			} as AppServerContext,
			{
				readFacades: {
					getTeammateDetailRoute: (ignoredContext, params) => {
						readCalls.push({
							route: "teammate_detail",
							teammateId: params.teammateId,
						});
						return {
							http_status: 200,
							body: {
								status: "ok",
								session_id: params.sessionId,
								teammate: {
									teammate_id: params.teammateId,
									name: "Refresh",
								},
							},
						};
					},
				} satisfies Partial<AppServerReadRouteFacades>,
				mutationFacades: {
					teammateShell: {
						postTeammatesRefreshRoute: (ignoredContext, ignoredParams, body) => {
							mutationCalls.push({
								route: "teammates_refresh",
								commandId: body.client_command_id,
							});
							return {
								http_status: 200,
								body: {
									status: "completed",
									command_id: body.client_command_id,
									command_type: "teammate.refresh",
									read_model_hint: {
										kind: "teammate_list",
										session_id: "session_app_server",
									},
								},
							};
						},
					},
				} satisfies AppServerHttpMutationRouteFacades,
			},
		);

		try {
			const detail = await requestJson(
				"GET",
				`${listener.url}/sessions/session_app_server/teammates/refresh`,
			);
			const refreshed = await requestJson(
				"POST",
				`${listener.url}/sessions/session_app_server/teammates/refresh`,
				commandBody("client_http_overlap_refresh", {
					mode: "read_only_diagnostics",
					secret: OVERLAP_BODY_SECRET,
				}),
			);

			expect(detail).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					session_id: "session_app_server",
					teammate: { teammate_id: "refresh" },
				},
			});
			expect(refreshed).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: "client_http_overlap_refresh",
					command_type: "teammate.refresh",
					read_model_hint: {
						kind: "teammate_list",
						session_id: "session_app_server",
					},
				},
			});
			expect(readCalls).toEqual([
				{ route: "teammate_detail", teammateId: "refresh" },
			]);
			expect(mutationCalls).toEqual([
				{
					route: "teammates_refresh",
					commandId: "client_http_overlap_refresh",
				},
			]);
			expectRedacted(JSON.stringify(detail.body), db);
			expectRedacted(JSON.stringify(refreshed.body), db);
		} finally {
			await listener.close();
		}
	});

	it("rejects unsupported overlapping-route methods before reading bodies", async () => {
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
				readFacades: {
					getTeammateDetailRoute: failFacade(calls, "teammate_detail"),
				},
				mutationFacades: {
					teammateShell: {
						postTeammatesRefreshRoute: failFacade(calls, "teammates_refresh"),
					},
				},
			},
		);

		try {
			const response = await requestJson(
				"PUT",
				`${listener.url}/sessions/session_app_server/teammates/refresh`,
				OVERLAP_OVERSIZED_SECRET.repeat(20),
			);
			const listResponse = await requestJson(
				"PUT",
				`${listener.url}/sessions/session_app_server/teammates`,
				OVERLAP_OVERSIZED_SECRET.repeat(20),
			);
			const detailResponse = await requestJson(
				"PUT",
				`${listener.url}/sessions/session_app_server/teammates/developer`,
				OVERLAP_OVERSIZED_SECRET.repeat(20),
			);

			expect(response).toMatchObject({
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					method: "PUT",
					path: "/sessions/session_app_server/teammates/refresh",
					allowed_methods: ["GET", "POST"],
				},
			});
			expect(listResponse).toMatchObject({
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					method: "PUT",
					path: "/sessions/session_app_server/teammates",
					allowed_methods: ["GET", "POST"],
				},
			});
			expect(detailResponse).toMatchObject({
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					method: "PUT",
					path: "/sessions/session_app_server/teammates/developer",
					allowed_methods: ["GET", "PATCH", "DELETE"],
				},
			});
			expect(calls).toEqual([]);
			expectRedacted(JSON.stringify(response.body), db);
			expectRedacted(JSON.stringify(listResponse.body), db);
			expectRedacted(JSON.stringify(detailResponse.body), db);
		} finally {
			await listener.close();
		}
	});
});

function failFacade(
	calls: string[],
	route: string,
): (...ignoredArgs: unknown[]) => never {
	return () => {
		calls.push(route);
		throw new Error(`Unexpected route dispatch: ${route}`);
	};
}

function commandBody(
	clientCommandId: string,
	payload: Record<string, unknown>,
): string {
	return JSON.stringify({
		client_command_id: clientCommandId,
		payload,
	});
}

async function requestJson(
	method: string,
	url: string,
	body?: string,
): Promise<{ statusCode: number; body: unknown }> {
	const response = await fetch(url, {
		method,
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
		OVERLAP_BODY_SECRET,
		OVERLAP_OVERSIZED_SECRET,
		"payload_json",
		"raw_body",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
