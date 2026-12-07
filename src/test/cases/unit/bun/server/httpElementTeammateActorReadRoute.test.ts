import { describe, expect, it } from "vitest";

import { listenAppServerNodeHttpServer } from "../../../../../server";
import { createActorConversation } from "../../../../../storage";
import {
	createTeammateAppServerContext,
	createInMemoryTeammateRegistry,
	fakeTeammateDefinition,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP Teammate and Actor Element read routes", () => {
	it("serves Teammate and Actor ElementPages from normalized runtime facts", async () => {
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
		appendTeammateActorFixture(db);
		const listener = await listenAppServerNodeHttpServer(context);
		const teammateElementId = "teammate:developer";
		const actorElementId = "actor:actor_developer";

		try {
			const wrongSessionTeammate = await fetchJson(
				`${listener.url}/sessions/session_other/elements/${encodeURIComponent(
					teammateElementId,
				)}`,
			);
			const wrongSessionActor = await fetchJson(
				`${listener.url}/sessions/session_other/elements/${encodeURIComponent(
					actorElementId,
				)}`,
			);
			expect(wrongSessionTeammate).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					element_id: teammateElementId,
				},
			});
			expect(wrongSessionActor).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					element_id: actorElementId,
				},
			});
			expect(fake.calls).toEqual([]);
			expectTeammateActorElementRedacted(
				JSON.stringify(wrongSessionTeammate.body),
				db,
			);
			expectTeammateActorElementRedacted(
				JSON.stringify(wrongSessionActor.body),
				db,
			);

			const tree = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/tree`,
			);
			expect(tree.statusCode).toBe(200);
			const treeBody = tree.body as ElementTreeHttpBody;
			expect(flattenElements(treeBody.nodes)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						element_id: teammateElementId,
						kind: "teammate",
						page_ref: expect.objectContaining({
							page_kind: "teammate",
						}),
					}),
				]),
			);
			expectTeammateActorElementRedacted(JSON.stringify(tree.body), db);

			const teammatePage = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					teammateElementId,
				)}`,
			);
			expect(teammatePage.statusCode).toBe(200);
			expect(teammatePage.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: teammateElementId,
				page_kind: "teammate",
				body: {
					status: "ok",
					teammate: {
						teammate_id: "developer",
						runtime_actor: {
							actor_id: "actor_developer",
							actor_kind: "teammate",
							primary_conversation_id: "conversation_developer",
							lifecycle: "active",
						},
						participation: {
							actor_count: 1,
							conversation_count: 1,
							open_conversation_count: 1,
							turn_count: 0,
							active_turn_count: 0,
						},
					},
				},
			});
			expectTeammateActorElementRedacted(
				JSON.stringify(teammatePage.body),
				db,
			);

			const actorPage = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					actorElementId,
				)}`,
			);
			expect(actorPage.statusCode).toBe(200);
			expect(actorPage.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: actorElementId,
				page_kind: "actor",
				body: {
					kind: "actor",
					actor: {
						actor_id: "actor_developer",
						actor_kind: "teammate",
						teammate_id: "developer",
						primary_conversation_id: "conversation_developer",
						lifecycle: "active",
						profile: {
							display_name: "Developer",
							identity: "teammate",
							teammate_status: "current",
						},
					},
				},
			});
			expectTeammateActorElementRedacted(JSON.stringify(actorPage.body), db);
		} finally {
			await listener.close();
		}
	});
});

function appendTeammateActorFixture(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	createActorConversation(db, {
		actor_id: "actor_developer",
		actor_kind: "teammate",
		teammate_id: "developer",
		conversation_id: "conversation_developer",
		title: "Developer",
		created_at: "2026-05-24T01:00:00.000Z",
	});
}

function expectTeammateActorElementRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"mailbox",
		"delivery_status",
		"target_context_json",
		"content_text",
		"source_path",
		"absolute_path",
		"project_root",
		"db_path",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

function flattenElements(
	nodes: ElementTreeNodeHttpBody[],
): ElementTreeNodeHttpBody[] {
	return nodes.flatMap((node) => [
		node,
		...flattenElements(node.children ?? []),
	]);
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

type ElementTreeHttpBody = {
	nodes: ElementTreeNodeHttpBody[];
};

type ElementTreeNodeHttpBody = {
	element_id: string;
	kind: string;
	page_ref?: unknown;
	children?: ElementTreeNodeHttpBody[];
};
