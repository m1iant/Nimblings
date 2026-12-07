import { describe, expect, it } from "vitest";

import {
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	createTeammateAppServerContext,
	createInMemoryTeammateRegistry,
	fakeTeammateDefinition,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP Session and Teammate read routes", () => {
	it("serves Session and Teammate read models without local path leakage", async () => {
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, {
				id: "developer",
				name: "Developer",
				description: "Use for HTTP route path-redaction evidence.",
				prompt: "Write production code for the current task.",
				tags: ["coding"],
			}),
		]);
		const context = createTeammateAppServerContext(db, fake.registry);
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other`,
			);
			const wrongSessionTeammates = await fetchJson(
				`${listener.url}/sessions/session_other/teammates`,
			);
			const wrongSessionTeammate = await fetchJson(
				`${listener.url}/sessions/session_other/teammates/developer`,
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});
			expect(wrongSessionTeammates).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});
			expect(wrongSessionTeammate).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					teammate_id: "developer",
				},
			});
			for (const body of [
				wrongSession.body,
				wrongSessionTeammates.body,
				wrongSessionTeammate.body,
			]) {
				expectSessionTeammateReadRedacted(JSON.stringify(body), db);
			}
			expect(fake.calls).toEqual([]);

			const sessions = await fetchJson(`${listener.url}/sessions`);
			const session = await fetchJson(
				`${listener.url}/sessions/session_app_server`,
			);
			const teammates = await fetchJson(
				`${listener.url}/sessions/session_app_server/teammates`,
			);
			const teammate = await fetchJson(
				`${listener.url}/sessions/session_app_server/teammates/developer`,
			);
			const missingTeammate = await fetchJson(
				`${listener.url}/sessions/session_app_server/teammates/missing`,
			);

			expect(sessions.statusCode).toBe(200);
			expect(sessions.body).toMatchObject({
				status: "ok",
				sessions: [{ session_id: "session_app_server" }],
			});
			expect(session.statusCode).toBe(200);
			expect(session.body).toMatchObject({
				status: "ok",
				kind: "session",
				session_id: "session_app_server",
				session_status: "open",
			});
			expect(teammates.statusCode).toBe(200);
			expect(teammates.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				teammates: [
					{
						teammate_id: "developer",
						project_relative_path: ".nimblings/teammates/developer.md",
					},
				],
			});
			expect(teammate.statusCode).toBe(200);
			expect(teammate.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				teammate: {
					teammate_id: "developer",
					project_relative_path: ".nimblings/teammates/developer.md",
				},
			});
			expect(missingTeammate).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					teammate_id: "missing",
				},
			});
			expect(fake.calls).toEqual([
				// Session resolves background-work owner names; Teammates lists the registry separately.
				{ method: "list", projectRoot: db.session.project_root },
				{ method: "list", projectRoot: db.session.project_root },
				{
					method: "get",
					projectRoot: db.session.project_root,
					teammateId: "developer",
				},
				{
					method: "get",
					projectRoot: db.session.project_root,
					teammateId: "missing",
				},
			]);

			for (const body of [
				sessions.body,
				session.body,
				teammates.body,
				teammate.body,
				missingTeammate.body,
			]) {
				expectSessionTeammateReadRedacted(JSON.stringify(body), db);
			}
		} finally {
			await listener.close();
		}
	});
});

function expectSessionTeammateReadRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"project_root",
		"db_path",
		"source_path",
		"absolute_path",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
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
