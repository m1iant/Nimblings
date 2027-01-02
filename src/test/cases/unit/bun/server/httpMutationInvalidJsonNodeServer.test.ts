import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	CURRENT_HTTP_MUTATION_ROUTE_VARIANTS,
	CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR,
	createThrowingMutationFacades,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

describe("server Node HTTP mutation invalid body boundary", () => {
	it("returns malformed JSON responses before mutation facade dispatch", async () => {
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
				const response = await requestJson(
					route.method,
					`${listener.url}${route.path}`,
					"{not json HTTP_MUTATION_INVALID_JSON_SECRET",
				);

				expect(response).toMatchObject({
					statusCode: 400,
					body:
						CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR[
							route.expectedRoute as keyof typeof CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR
						] === "existing_command_cleanup_retry"
							? {
									status: "invalid_request",
									error: { code: "cleanup_retry_request_invalid" },
								}
							: { status: "invalid_request", code: "malformed_json" },
				});
				expectRedacted(JSON.stringify(response.body), db);
			}

			expect(calls).toEqual([]);
		} finally {
			await listener.close();
		}
	});

	it("returns invalid command envelope responses before mutation facade dispatch", async () => {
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
			for (const route of CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.filter(
				(entry) =>
					CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR[
						entry.expectedRoute as keyof typeof CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR
					] !== "existing_command_cleanup_retry",
			)) {
				const response = await requestJson(
					route.method,
					`${listener.url}${route.path}`,
					JSON.stringify({
						client_command_id: "client_http_invalid_envelope",
						payload: "HTTP_MUTATION_INVALID_ENVELOPE_SECRET",
					}),
				);

				expect(response).toMatchObject({
					statusCode: 400,
					body: {
						status: "invalid_request",
						code: route.expectedRoute === "set_archived_item" ? "archive_change_invalid" : route.expectedRoute === "conversation_model_selection" ? "model_selection_invalid" : route.expectedRoute === "input_delivery_cancel" ? "input_delivery_request_invalid" : route.expectedRoute === "model_retry_wake" ? "model_retry_request_invalid" : "invalid_command_envelope",
					},
				});
				expectRedacted(JSON.stringify(response.body), db);
			}

			expect(calls).toEqual([]);
		} finally {
			await listener.close();
		}
	});

	it("returns payload-too-large responses before mutation facade dispatch", async () => {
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
			for (const route of CURRENT_HTTP_MUTATION_ROUTE_VARIANTS) {
				const response = await requestJson(
					route.method,
					`${listener.url}${route.path}`,
					JSON.stringify({
						client_command_id: "client_http_payload_too_large",
						payload: {
							secret: "HTTP_MUTATION_PAYLOAD_TOO_LARGE_SECRET",
						},
					}),
				);

				expect(response).toMatchObject({
					statusCode: 413,
					body: {
						status: "invalid_request",
						code: "payload_too_large",
					},
				});
				expectRedacted(JSON.stringify(response.body), db);
			}

			expect(calls).toEqual([]);
		} finally {
			await listener.close();
		}
	});
});

async function requestJson(
	method: string,
	url: string,
	body: string,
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
		"HTTP_MUTATION_INVALID_JSON_SECRET",
		"HTTP_MUTATION_INVALID_ENVELOPE_SECRET",
		"HTTP_MUTATION_PAYLOAD_TOO_LARGE_SECRET",
		"{not json",
		"payload_json",
		"raw_body",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
