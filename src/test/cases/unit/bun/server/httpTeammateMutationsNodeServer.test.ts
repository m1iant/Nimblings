import { describe, expect, it } from "vitest";

import { listenAppServerNodeHttpServer } from "../../../../../server";
import {
	createTeammateAppServerContext,
	createInMemoryTeammateRegistry,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const PROMPT_SECRET = "HTTP_TEAMMATE_PROMPT_SECRET";
const UPDATED_PROMPT_SECRET = "HTTP_TEAMMATE_UPDATED_PROMPT_SECRET";
const CONFLICT_PROMPT_SECRET = "HTTP_TEAMMATE_CONFLICT_PROMPT_SECRET";
const WRONG_SESSION_SECRET = "HTTP_TEAMMATE_WRONG_SESSION_SECRET";

describe("server Node HTTP Teammate mutation routes", () => {
	it("mutates Teammates through the real listener without echoing prompts or local paths", async () => {
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry();
		const context = createTeammateAppServerContext(db, fake.registry);
		const listener = await listenAppServerNodeHttpServer(context);
		const requestedBy = {
			actor_id: "actor_captain",
			conversation_id: "conversation_teammate_http",
			turn_id: "turn_teammate_http",
		};

		try {
			const wrongSession = await requestJson(
				"POST",
				`${listener.url}/sessions/session_other/teammates`,
				commandBody("client_http_teammate_wrong_session", {
					id: "developer",
					name: "Developer",
					description: "Use for implementation.",
					prompt: `Implement carefully. ${PROMPT_SECRET}`,
					requested_by: WRONG_SESSION_SECRET,
				}),
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});
			expect(fake.calls).toEqual([]);

			const createPayload = {
				id: "developer",
				name: "Developer",
				description: "Use for implementation.",
				prompt: `Implement carefully. ${PROMPT_SECRET}`,
				model: "inherit",
				reasoning_effort: "high",
				max_turns: 12,
				tags: ["coding"],
				ui: { color: "blue" },
				default_ability_request: {
					tools: { allow: "*", deny: [] },
				},
				requested_by: requestedBy,
			};
			const created = await requestJson(
				"POST",
				`${listener.url}/sessions/session_app_server/teammates`,
				commandBody("client_http_teammate_create", createPayload),
			);
			const createRetry = await requestJson(
				"POST",
				`${listener.url}/sessions/session_app_server/teammates`,
				commandBody("client_http_teammate_create", createPayload),
			);
			const createConflict = await requestJson(
				"POST",
				`${listener.url}/sessions/session_app_server/teammates`,
				commandBody("client_http_teammate_create", {
					...createPayload,
					prompt: `Do not overwrite. ${CONFLICT_PROMPT_SECRET}`,
				}),
			);
			const updatePayload = {
				name: "Senior Developer",
				prompt: `Write reviewed production code. ${UPDATED_PROMPT_SECRET}`,
				reasoning_effort: "xhigh",
				max_turns: 20,
				requested_by: requestedBy,
			};
			const updated = await requestJson(
				"PATCH",
				`${listener.url}/sessions/session_app_server/teammates/developer`,
				commandBody("client_http_teammate_update", updatePayload),
			);
			const updateRetry = await requestJson(
				"PATCH",
				`${listener.url}/sessions/session_app_server/teammates/developer`,
				commandBody("client_http_teammate_update", updatePayload),
			);
			const updateConflict = await requestJson(
				"PATCH",
				`${listener.url}/sessions/session_app_server/teammates/developer`,
				commandBody("client_http_teammate_update", {
					...updatePayload,
					prompt: `Conflicting update. ${CONFLICT_PROMPT_SECRET}`,
				}),
			);
			const refreshPayload = {
				mode: "read_only_diagnostics",
				requested_by: requestedBy,
			};
			const refreshed = await requestJson(
				"POST",
				`${listener.url}/sessions/session_app_server/teammates/refresh`,
				commandBody("client_http_teammate_refresh", refreshPayload),
			);
			const refreshRetry = await requestJson(
				"POST",
				`${listener.url}/sessions/session_app_server/teammates/refresh`,
				commandBody("client_http_teammate_refresh", refreshPayload),
			);
			const refreshConflict = await requestJson(
				"POST",
				`${listener.url}/sessions/session_app_server/teammates/refresh`,
				commandBody("client_http_teammate_refresh", {
					mode: "mutating",
					requested_by: requestedBy,
				}),
			);
			const deletePayload = {
				requested_by: requestedBy,
			};
			const deleted = await requestJson(
				"DELETE",
				`${listener.url}/sessions/session_app_server/teammates/developer`,
				commandBody("client_http_teammate_delete", deletePayload),
			);
			const deleteRetry = await requestJson(
				"DELETE",
				`${listener.url}/sessions/session_app_server/teammates/developer`,
				commandBody("client_http_teammate_delete", deletePayload),
			);
			const deleteConflict = await requestJson(
				"DELETE",
				`${listener.url}/sessions/session_app_server/teammates/developer`,
				commandBody("client_http_teammate_delete", {
					requested_by: {
						...requestedBy,
						conversation_id: "conversation_teammate_http_delete_conflict",
					},
				}),
			);

			expect(created).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: "client_http_teammate_create",
					command_type: "teammate.create",
					result_ref: {
						kind: "teammate",
						session_id: "session_app_server",
						teammate_id: "developer",
					},
					read_model_hint: {
						kind: "teammate_list",
						session_id: "session_app_server",
					},
				},
			});
			expect(createRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "teammate.create",
				},
			});
			expect(createConflict).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "teammate.create",
				},
			});
			expect(updated).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: "client_http_teammate_update",
					command_type: "teammate.update",
					result_ref: {
						kind: "teammate",
						teammate_id: "developer",
					},
				},
			});
			expect(updateRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "teammate.update",
				},
			});
			expect(updateConflict).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "teammate.update",
				},
			});
			expect(refreshed).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: "client_http_teammate_refresh",
					command_type: "teammate.refresh",
					read_model_hint: {
						kind: "teammate_list",
						session_id: "session_app_server",
					},
				},
			});
			expect(refreshRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "teammate.refresh",
				},
			});
			expect(refreshConflict).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "teammate.refresh",
				},
			});
			expect(deleted).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: "client_http_teammate_delete",
					command_type: "teammate.delete",
					result_ref: {
						kind: "teammate",
						teammate_id: "developer",
					},
				},
			});
			expect(deleteRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "teammate.delete",
				},
			});
			expect(deleteConflict).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_type: "teammate.delete",
				},
			});

			expect(
				fake.calls
					.filter((call) => call.method !== "get")
					.map((call) => call.method),
			).toEqual([
				"create",
				"create",
				"create",
				"update",
				"update",
				"update",
				"refresh",
				"refresh",
				"refresh",
				"delete",
				"delete",
				"delete",
			]);

			for (const body of [
				wrongSession.body,
				created.body,
				createRetry.body,
				createConflict.body,
				updated.body,
				updateRetry.body,
				updateConflict.body,
				refreshed.body,
				refreshRetry.body,
				refreshConflict.body,
				deleted.body,
				deleteRetry.body,
				deleteConflict.body,
			]) {
				const serialized = JSON.stringify(body);
				expect(serialized).not.toContain(PROMPT_SECRET);
				expect(serialized).not.toContain(UPDATED_PROMPT_SECRET);
				expect(serialized).not.toContain(CONFLICT_PROMPT_SECRET);
				expect(serialized).not.toContain(WRONG_SESSION_SECRET);
				expect(serialized).not.toContain("invalid_requested_by");
				expect(serialized).not.toContain("prompt");
				expect(serialized).not.toContain("payload_json");
				expect(serialized).not.toContain("diagnostics_json");
				expect(serialized).not.toContain(db.session.project_root);
				expect(serialized).not.toContain(db.session.db_path);
			}
		} finally {
			await listener.close();
		}
	});
});

function commandBody(
	clientCommandId: string,
	payload: Record<string, unknown>,
): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload,
	};
}

async function requestJson(
	method: string,
	url: string,
	body: Record<string, unknown>,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url, {
		method,
		body: JSON.stringify(body),
	});
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}
