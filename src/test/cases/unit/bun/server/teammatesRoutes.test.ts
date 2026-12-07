

import { describe, expect, it } from "vitest";

import {
	deleteTeammateRoute,
	patchTeammateUpdateRoute,
	postTeammateCreateRoute,
	postTeammatesRefreshRoute,
	readTeammate,
} from "../../../../../server";
import {
	createTeammateAppServerContext,
	createInMemoryTeammateRegistry,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: Teammate routes", () => {
	it("maps Teammate mutation route envelopes to CommandResultDTO responses", async () => {
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry();
		const context = createTeammateAppServerContext(db, fake.registry);
		const requestedBy = {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: "turn_setup",
		};

		await expect(
			postTeammateCreateRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_teammate_route_create",
					payload: {
						id: "developer",
						name: "Developer",
						description: "Use for implementation.",
						prompt: "Write production code.",
						requested_by: requestedBy,
						model: "inherit",
						reasoning_effort: "high",
						max_turns: 12,
						tags: ["coding"],
						ui: { color: "blue" },
						default_ability_request: {
							tools: { allow: "*", deny: [] },
						},
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_id: "client_command_teammate_route_create",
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
		await expect(
			patchTeammateUpdateRoute(
				context,
				{ sessionId: "session_app_server", teammateId: "developer" },
				{
					client_command_id: "client_command_teammate_route_update",
					payload: {
						name: "Senior Developer",
						prompt: "Write reviewed production code.",
						requested_by: requestedBy,
						reasoning_effort: "xhigh",
						max_turns: 20,
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_id: "client_command_teammate_route_update",
				command_type: "teammate.update",
			},
		});
		const updated = await readTeammate(context, { teammateId: "developer" });
		expect(updated).toMatchObject({
			status: "ok",
			teammate: {
				name: "Senior Developer",
				reasoning_effort: "xhigh",
				max_turns: 20,
			},
		});
		await expect(
			postTeammatesRefreshRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_teammate_route_refresh",
					payload: {
						mode: "read_only_diagnostics",
						requested_by: requestedBy,
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "teammate.refresh",
			},
		});
		await expect(
			deleteTeammateRoute(
				context,
				{ sessionId: "session_app_server", teammateId: "developer" },
				{
					client_command_id: "client_command_teammate_route_delete",
					payload: { requested_by: requestedBy },
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "teammate.delete",
			},
		});

		expect(fake.calls.filter((call) => call.method !== "get")).toMatchObject([
			{
				method: "create",
				teammateId: "developer",
				context: {
					clientCommandId: "client_command_teammate_route_create",
					requestedBy: { actorId: "actor_captain" },
				},
			},
			{
				method: "update",
				teammateId: "developer",
				context: {
					clientCommandId: "client_command_teammate_route_update",
					requestedBy: { conversationId: "conversation_captain" },
				},
			},
			{
				method: "refresh",
				refreshMode: "read_only_diagnostics",
				context: {
					clientCommandId: "client_command_teammate_route_refresh",
					requestedBy: { turnId: "turn_setup" },
				},
			},
			{
				method: "delete",
				teammateId: "developer",
				context: {
					clientCommandId: "client_command_teammate_route_delete",
					requestedBy: { actorId: "actor_captain" },
				},
			},
		]);
	});

	it("guards Teammate mutation route sessions and validates envelopes before registry calls", async () => {
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry();
		const context = createTeammateAppServerContext(db, fake.registry);
		const requestedBy = { actor_id: "actor_captain" };

		await expect(
			postTeammateCreateRoute(
				context,
				{ sessionId: "session_other" },
				{
					client_command_id: "client_command_teammate_wrong_session",
					payload: {
						id: "developer",
						name: "Developer",
						description: "Use for implementation.",
						prompt: "Implement.",
					},
				},
			),
		).resolves.toEqual({
			http_status: 404,
			body: { status: "not_found", session_id: "session_other" },
		});
		await expect(
			postTeammateCreateRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_teammate_invalid_create",
					payload: {
						id: "developer",
						description: "Use for implementation.",
						prompt: "Implement.",
						requested_by: requestedBy,
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_name",
				teammate_id: "developer",
			},
		});
		await expect(
			patchTeammateUpdateRoute(
				context,
				{ sessionId: "session_app_server", teammateId: "developer" },
				{
					client_command_id: "client_command_teammate_invalid_update",
					payload: { id: "renamed_developer" },
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_teammate_id_patch",
				teammate_id: "developer",
			},
		});
		await expect(
			postTeammatesRefreshRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_teammate_invalid_refresh",
					payload: { mode: "external", requested_by: requestedBy },
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_refresh_mode",
			},
		});
		await expect(
			deleteTeammateRoute(
				context,
				{ sessionId: "session_app_server", teammateId: "developer" },
				{
					client_command_id: "client_command_teammate_invalid_delete",
					payload: "not_an_object",
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_payload",
				teammate_id: "developer",
			},
		});
		await expect(
			deleteTeammateRoute(
				context,
				{ sessionId: "session_app_server", teammateId: "developer" },
				{
					client_command_id: "client_command_teammate_extra_delete",
					payload: {
						requested_by: requestedBy,
						force: true,
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_payload",
				teammate_id: "developer",
			},
		});
		await expect(
			postTeammateCreateRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_teammate_invalid_actor",
					payload: {
						id: "developer",
						name: "Developer",
						description: "Use for implementation.",
						prompt: "Implement.",
						requested_by: { actor_id: "not stable id" },
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_actor_id",
				teammate_id: "developer",
			},
		});

		expect(fake.calls).toEqual([]);
	});
});
