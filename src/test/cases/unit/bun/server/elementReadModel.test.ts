import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	ensureCaptainSessionFacts,
	getElementPageRoute,
	getElementTreeRoute,
	readElementPage,
	readElementTree,
} from "../../../../../server";
import {
	closeConversation,
	createActorConversation,
	createFlowRun,
	ensureCaptainActorConversation,
	transitionActorLifecycle,
} from "../../../../../storage";
import {
	createTeammateAppServerContext,
	createInMemoryTeammateRegistry,
	fakeTeammateDefinition,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Agent parent navigation and flat Teammate definitions", () => {
	it("retains real Actor ancestry and readable Conversation targets after reopening", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			title: "Captain",
		});
		const fake = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, {
				id: "reviewer",
				name: "Reviewer",
				description: "Review",
				prompt: "Review the work.",
			}),
			fakeTeammateDefinition(db.session.project_root, {
				id: "designer",
				name: "Designer",
				description: "Design",
				prompt: "Design the result.",
			}),
		]);
		const app = () =>
			createTeammateAppServerContext(db, fake.registry);
		const beforeSpawn = await readElementTree(app(), { navigationOnly: true });
		expect(
			beforeSpawn.nodes
				.filter((node) => node.kind === "teammate")
				.map((node) => node.label),
		).toEqual(["Designer", "Reviewer"]);
		expect(
			flatten(beforeSpawn.nodes).some((node) => node.kind === "actor"),
		).toBe(false);

		const child = createActorConversation(db, {
			actor_id: "actor_child",
			actor_kind: "ordinary",
			parent_actor_id: "actor_captain",
			conversation_id: "conversation_child",
			title: "Research hardware models",
		});
		createActorConversation(db, {
			actor_id: "actor_grandchild",
			actor_kind: "ordinary",
			parent_actor_id: child.actor_id,
			conversation_id: "conversation_grandchild",
			title: "Check sources",
		});
		createActorConversation(db, {
			actor_id: "actor_review",
			actor_kind: "teammate",
			teammate_id: "reviewer",
			parent_actor_id: "actor_captain",
			conversation_id: "conversation_review",
			title: "Review hardware summary",
		});
		closeConversation(db, child.conversation_id);
		transitionActorLifecycle(db, {
			actor_id: child.actor_id,
			lifecycle: "closed",
		});

		const navigation = await readElementTree(app(), { navigationOnly: true });
		expect(navigation.nodes.find((node) => node.kind === "teammate" && node.label === "Reviewer")?.status).toBe("idle");
		const root = navigation.nodes.find((node) => node.kind === "captain_agent");
		const childNode = root?.children?.find(
			(node) => node.element_id === "actor:actor_child",
		);
		expect(childNode).toMatchObject({
			parent_element_id: "captain",
			kind: "actor",
			label: "Research hardware models",
			status: "closed",
			page_ref: {
				element_id: "conversation:conversation_child",
				page_kind: "conversation",
				target_ref: {
					kind: "conversation",
					conversation_id: "conversation_child",
				},
			},
			children: [
				expect.objectContaining({
					element_id: "actor:actor_grandchild",
					parent_element_id: "actor:actor_child",
					label: "Check sources",
					page_ref: expect.objectContaining({ page_kind: "conversation" }),
				}),
			],
		});
		const reviewer = navigation.nodes.find((node) => node.element_id === "teammate:reviewer");
		expect(reviewer?.page_ref?.target_ref).toMatchObject({ kind: "teammate", teammate_id: "reviewer" });
		expect(root?.children?.filter((node) => node.element_id === "actor:actor_review")).toMatchObject([{ page_ref: { target_ref: { kind: "conversation", conversation_id: "conversation_review" } } }]);
		await expect(readElementPage(app(), "conversation:conversation_review")).resolves.toMatchObject({ page_kind: "conversation", body: { conversation_id: "conversation_review" } });

		expect(
			navigation.nodes
				.filter((node) => node.kind === "teammate")
				.map((node) => node.element_id),
		).toEqual(["teammate:designer", "teammate:reviewer"]);
		expect(
			navigation.nodes
				.filter((node) => node.kind === "teammate")
				.every((node) => !node.parent_element_id),
		).toBe(true);
		expect(
			flatten(navigation.nodes).some(
				(node) =>
					node.kind === "conversation" || node.kind === "conversation_turn",
			),
		).toBe(false);
		await expect(
			readElementPage(app(), childNode?.page_ref?.element_id ?? "missing"),
		).resolves.toMatchObject({
			page_kind: "conversation",
			body: { conversation_id: "conversation_child" },
		});
		db = await reopenTempSessionDb(db);
		await expect(
			readElementTree(app(), { navigationOnly: true }),
		).resolves.toEqual(navigation);
	});
});

describe("server Fresh Element Graph/Flow read model", () => {
	it("builds one stable Graph tree row with Snapshot and Flow history nested inside it", async () => {
		let db = await openTempSessionDb();
		await ensureCaptainSessionFacts(
			db,
			"Element root",
			() => "2026-09-03T02:00:00.000Z",
		);
		const snapshotId = "snapshot_element_graph";
		await persistGraphVersion(db, snapshotId);
		const graphId = testGraphIdForVersion(snapshotId);
		createFlowRun(db, {
			flow_run_id: "flow_element_graph",
			graph_snapshot_id: snapshotId,
			created_at: "2026-09-03T02:00:01.000Z",
		});

		const before = await readElementTree(context(db));
		const beforeNodes = flatten(before.nodes);
		expect(beforeNodes.filter((node) => node.kind === "graph")).toEqual([
			expect.objectContaining({
				element_id: `graph:${graphId}`,
				label: `Fixture ${snapshotId}`,
			}),
		]);
		expect(beforeNodes.filter((node) => node.kind === "flow_run")).toEqual([
			expect.objectContaining({
				element_id: "flow-run:flow_element_graph",
				parent_element_id: `graph:${graphId}`,
				status: "queued",
			}),
		]);
		expect(beforeNodes.find((node) => node.kind === "flow_run")).not.toHaveProperty("badge");
		expect(beforeNodes.some((node) => node.kind === "graph_preview")).toBe(
			false,
		);
		expect(beforeNodes.some((node) => node.kind === "operation")).toBe(false);
		expect(JSON.stringify(before)).not.toContain("latest_preview_id");

		db = await reopenTempSessionDb(db);
		const after = await readElementTree(context(db));
		expect(after).toEqual(before);
		expect(
			db.sqlite
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('graph_previews','graph_versions','projection_health') ORDER BY name",
				)
				.all(),
		).toEqual([]);
	});

	it("keeps navigation-only output on the stable Captain/Graph/Flow identities", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(
			db,
			"Navigation root",
			() => "2026-09-03T02:10:00.000Z",
		);
		const snapshotId = "snapshot_element_navigation";
		await persistGraphVersion(db, snapshotId);
		createFlowRun(db, {
			flow_run_id: "flow_element_navigation",
			graph_snapshot_id: snapshotId,
			created_at: "2026-09-03T02:10:01.000Z",
		});

		const tree = await readElementTree(context(db), { navigationOnly: true });
		expect(flatten(tree.nodes).map((node) => node.kind)).toEqual([
			"captain_agent",
			"graph",
			"flow_run",
		]);
		expect(flatten(tree.nodes).find((node) => node.kind === "flow_run")).not.toHaveProperty("badge");
	});

	it("wraps the selected Snapshot and exact Flow page without durable Preview nodes", async () => {
		const db = await openTempSessionDb();
		const snapshotId = "snapshot_element_pages";
		await persistGraphVersion(db, snapshotId);
		const graphId = testGraphIdForVersion(snapshotId);
		createFlowRun(db, {
			flow_run_id: "flow_element_pages",
			graph_snapshot_id: snapshotId,
			created_at: "2026-09-03T02:20:00.000Z",
		});
		const app = context(db);

		await expect(
			readElementPage(app, `graph:${graphId}`),
		).resolves.toMatchObject({
			status: "ok",
			page_kind: "graph",
			body: {
				status: "ok",
				graph_id: graphId,
				graph_version_id: snapshotId,
			},
		});
		await expect(
			readElementPage(app, "flow-run:flow_element_pages"),
		).resolves.toMatchObject({
			status: "ok",
			page_kind: "flow_run",
			body: {
				status: "ok",
				flow_run_id: "flow_element_pages",
				graph_id: graphId,
				graph_version_id: snapshotId,
			},
		});
		await expect(
			readElementPage(app, "graph-preview:retired"),
		).resolves.toBeNull();
	});

	it("rejects a wrong Session before touching the read model", async () => {
		const db = await openTempSessionDb();
		const app = context(db);
		await expect(
			getElementTreeRoute(app, { sessionId: "session_other" }),
		).resolves.toEqual({
			http_status: 404,
			body: { status: "not_found", session_id: "session_other" },
		});
		await expect(
			getElementPageRoute(app, {
				sessionId: "session_other",
				elementId: "graph:any",
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				element_id: "graph:any",
			},
		});
	});
});

function context(db: AppServerContext["db"]): AppServerContext {
	return {
		sessionId: db.session.session_id,
		db,
		projectRoot: db.session.project_root,
	} as AppServerContext;
}

function flatten<T extends { children?: T[] }>(nodes: T[]): T[] {
	return nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
}
