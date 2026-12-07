import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { CURRENT_HTTP_READ_ROUTE_VARIANTS } from "../../../../support/fixtures/server/httpRouteMatrixSupport";

const QUERY_SEPARATOR = String.fromCharCode(63);
const PATH_SEPARATOR = String.fromCharCode(47);

describe("server Node HTTP read wrong-session boundary", () => {
	it("returns not-found for every current session read route before service reads", async () => {
		const db = await openTempSessionDb();
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext);

		try {
			for (const route of CURRENT_SESSION_SCOPED_READ_ROUTE_PATHS) {
				const response = await fetchJson(
					`${listener.url}${wrongSessionPath(route)}`,
				);

				expect(response).toMatchObject({
					statusCode: 404,
					body: {
						status: "not_found",
						session_id: "session_other",
					},
				});
				expectWrongSessionReadRedacted(JSON.stringify(response.body), db);
			}
		} finally {
			await listener.close();
		}
	});
});

const CURRENT_SESSION_SCOPED_READ_ROUTE_PATHS = [
	...CURRENT_HTTP_READ_ROUTE_VARIANTS.map((route) => route.path).filter(
		(path) => routePathSegments(path).at(1) === "session_app_server",
	),
	"/sessions/session_app_server/commands/by-client/client_1",
	"/sessions/session_app_server/commands/by-client/client_1?conversation_id=one&conversation_id=two&extra=invalid",
];

function wrongSessionPath(path: string): string {
	const queryStart = path.indexOf(QUERY_SEPARATOR);
	const pathname = queryStart >= 0 ? path.slice(0, queryStart) : path;
	const query = queryStart >= 0 ? path.slice(queryStart + 1) : undefined;
	const segments = rawRoutePathSegments(pathname);
	if (segments[0] !== "sessions" || !segments[1]) {
		throw new Error(`Expected session-scoped read route: ${path}`);
	}
	segments[1] = "session_other";
	return `${PATH_SEPARATOR}${segments.join(PATH_SEPARATOR)}${
		query ? `${QUERY_SEPARATOR}${query}` : ""
	}`;
}

function routePathSegments(path: string): string[] {
	return path
		.slice(path.startsWith(PATH_SEPARATOR) ? 1 : 0)
		.split(PATH_SEPARATOR)
		.filter(Boolean)
		.map((segment) => decodeURIComponent(segment));
}

function rawRoutePathSegments(path: string): string[] {
	return path
		.slice(path.startsWith(PATH_SEPARATOR) ? 1 : 0)
		.split(PATH_SEPARATOR)
		.filter(Boolean);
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

function expectWrongSessionReadRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"error_json",
		"project_root",
		"db_path",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
