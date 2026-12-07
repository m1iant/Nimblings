import { describe, expect, it } from "vitest";

import {
	createTeammateCommand,
	deleteTeammateCommand,
	getTeammateDetailRoute,
	getTeammateListRoute,
	listTeammates,
	readTeammate,
	refreshTeammatesCommand,
	updateTeammateCommand,
} from "../../../../../server";
import {
	createTeammateAppServerContext,
	createInMemoryTeammateRegistry,
	fakeTeammateDefinition,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: Teammate registry", () => {
	it("reads Teammate list/detail through the injected registry", async () => {
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, {
				id: "developer",
				name: "Developer",
				description: "Use for implementation.",
				prompt: "Write production code.",
			}),
		]);
		const context = createTeammateAppServerContext(db, fake.registry);

		await expect(listTeammates(context)).resolves.toMatchObject({
			status: "ok",
			session_id: "session_app_server",
			teammates: [
				{
					teammate_id: "developer",
					name: "Developer",
					definition_hash: "hash_developer_1",
				},
			],
		});
		await expect(
			getTeammateListRoute(context, { sessionId: "session_app_server" }),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				session_id: "session_app_server",
				teammates: [
					{
						teammate_id: "developer",
						name: "Developer",
					},
				],
			},
		});
		await expect(
			getTeammateListRoute(context, { sessionId: "session_other" }),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
			},
		});
		await expect(
			readTeammate(context, { teammateId: "developer" }),
		).resolves.toMatchObject({
			status: "ok",
			teammate: {
				teammate_id: "developer",
				prompt: "Write production code.",
			},
		});
		await expect(
			getTeammateDetailRoute(context, {
				sessionId: "session_app_server",
				teammateId: "developer",
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				session_id: "session_app_server",
				teammate: {
					teammate_id: "developer",
					prompt: "Write production code.",
				},
			},
		});
		await expect(
			readTeammate(context, { teammateId: "missing" }),
		).resolves.toMatchObject({
			status: "not_found",
			teammate_id: "missing",
		});
		await expect(
			getTeammateDetailRoute(context, {
				sessionId: "session_app_server",
				teammateId: "missing",
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_app_server",
				teammate_id: "missing",
			},
		});
		await expect(
			getTeammateDetailRoute(context, {
				sessionId: "session_other",
				teammateId: "developer",
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				teammate_id: "developer",
			},
		});
		expect(fake.calls.map((call) => call.method)).toEqual([
			"list",
			"list",
			"get",
			"get",
			"get",
			"get",
		]);
		const serializedList = JSON.stringify(await listTeammates(context));
		expect(serializedList).not.toContain("project_root");
		expect(serializedList).not.toContain("source_path");
		expect(serializedList).not.toContain(db.session.project_root);
		const serializedDetail = JSON.stringify(
			await readTeammate(context, { teammateId: "developer" }),
		);
		expect(serializedDetail).not.toContain("project_root");
		expect(serializedDetail).not.toContain("source_path");
		expect(serializedDetail).not.toContain(db.session.project_root);
	});

	it("does not hide Teammate registry read failures behind route not_found", async () => {
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry();
		fake.registry.list = async () => {
			throw new Error("list exploded");
		};
		fake.registry.get = async () => {
			throw new Error("get exploded");
		};
		const context = createTeammateAppServerContext(db, fake.registry);

		await expect(
			getTeammateListRoute(context, { sessionId: "session_app_server" }),
		).rejects.toThrow("list exploded");
		await expect(
			getTeammateDetailRoute(context, {
				sessionId: "session_app_server",
				teammateId: "developer",
			}),
		).rejects.toThrow("get exploded");
	});

	it("sends Teammate create/update/delete/refresh commands through the injected registry", async () => {
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry();
		const context = createTeammateAppServerContext(db, fake.registry);

		await expect(
			createTeammateCommand(context, {
				clientCommandId: "client_command_teammate_create",
				id: "developer",
				name: "Developer",
				description: "Use for implementation.",
				prompt: "Write production code.",
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_id: "client_command_teammate_create",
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
		});
		await expect(
			updateTeammateCommand(context, {
				clientCommandId: "client_command_teammate_update",
				teammateId: "developer",
				patch: {
					name: "Senior Developer",
					prompt: "Write reviewed production code.",
				},
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "teammate.update",
			result_ref: {
				kind: "teammate",
				session_id: "session_app_server",
				teammate_id: "developer",
			},
			read_model_hint: {
				kind: "teammate_detail",
				session_id: "session_app_server",
				teammate_id: "developer",
			},
		});
		await expect(
			refreshTeammatesCommand(context, {
				clientCommandId: "client_command_teammate_refresh",
				mode: "mutating",
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "teammate.refresh",
			read_model_hint: {
				kind: "teammate_list",
				session_id: "session_app_server",
			},
		});
		await expect(
			deleteTeammateCommand(context, {
				clientCommandId: "client_command_teammate_delete",
				teammateId: "developer",
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "teammate.delete",
			result_ref: {
				kind: "teammate",
				session_id: "session_app_server",
				teammate_id: "developer",
			},
			read_model_hint: {
				kind: "teammate_list",
				session_id: "session_app_server",
			},
		});

		expect(fake.calls).toMatchObject([
			{
				method: "create",
				projectRoot: db.session.project_root,
				teammateId: "developer",
				context: {
					sessionId: "session_app_server",
					clientCommandId: "client_command_teammate_create",
				},
			},
			{
				method: "update",
				teammateId: "developer",
				context: { clientCommandId: "client_command_teammate_update" },
			},
			{
				method: "refresh",
				refreshMode: "mutating",
				context: { clientCommandId: "client_command_teammate_refresh" },
			},
			{
				method: "delete",
				teammateId: "developer",
				context: { clientCommandId: "client_command_teammate_delete" },
			},
		]);
	});

});
