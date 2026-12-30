import { resolveSessionDbRef } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	CURRENT_HTTP_MUTATION_ROUTE_VARIANTS,
	createThrowingMutationFacades,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

const WRONG_SESSION_BODY_SECRET = "HTTP_MUTATION_WRONG_SESSION_BODY_SECRET";
const QUERY_SEPARATOR = String.fromCharCode(63);
const PATH_SEPARATOR = String.fromCharCode(47);

describe("server Node HTTP mutation wrong-session boundary", () => {
	it("returns not-found for every current mutation route before JSON validation or facade dispatch", async () => {
		const calls: string[] = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			maxBodyBytes: 8,
			mutationFacades: createThrowingMutationFacades(calls),
		});

		try {
			for (const route of CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.filter(
				(route) => route.expectedRoute !== "session_create",
			)) {
				const response = await requestRaw(
					route.method,
					`${listener.url}${wrongSessionPath(route.path)}`,
					`{not json ${WRONG_SESSION_BODY_SECRET} ${route.expectedRoute}`.repeat(
						4,
					),
				);

				expect(response).toMatchObject({
					statusCode: 404,
					body: {
						status: "not_found",
						session_id: "session_other",
					},
				});
				expectWrongSessionBodyRedacted(JSON.stringify(response.body));
			}
		} finally {
			await listener.close();
		}

		expect(calls).toEqual([]);
	});

	it("handles host-level Session create without leaking malformed body details", async () => {
		const calls: string[] = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			maxBodyBytes: 1024,
			mutationFacades: createThrowingMutationFacades(calls),
		});

		try {
			const response = await requestRaw(
				"POST",
				`${listener.url}/sessions`,
				`{not json ${WRONG_SESSION_BODY_SECRET}`.repeat(4),
			);

			expect(response).toMatchObject({
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "malformed_json",
				},
			});
			const serialized = JSON.stringify(response.body);
			expect(serialized).not.toContain(WRONG_SESSION_BODY_SECRET);
			expect(serialized).not.toContain("/tmp/nimblings-project");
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

function wrongSessionPath(path: string): string {
	const [pathname, query] = path.split(QUERY_SEPARATOR);
	const segments = (pathname ?? path).split(PATH_SEPARATOR).filter(Boolean);
	if (segments[0] !== "sessions" || !segments[1]) {
		throw new Error(`Expected session-scoped mutation route: ${path}`);
	}
	segments[1] = "session_other";
	return `${PATH_SEPARATOR}${segments.join(PATH_SEPARATOR)}${
		query ? `${QUERY_SEPARATOR}${query}` : ""
	}`;
}

async function requestRaw(
	method: string,
	url: string,
	body: string,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url, { method, body });
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function expectWrongSessionBodyRedacted(serialized: string): void {
	for (const forbidden of [
		WRONG_SESSION_BODY_SECRET,
		"malformed_json",
		"invalid_command_envelope",
		"payload_json",
		"raw_body",
		"/tmp/nimblings-project",
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
