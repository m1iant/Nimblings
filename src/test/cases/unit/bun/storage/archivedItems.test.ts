import { readdirSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import type { AppServerContext } from "../../../../../server";
import { createAppServerHttpMutationRouter } from "../../../../../server/http/mutationRouter";
import { createAppServerHttpReadRouter } from "../../../../../server/http/readRouter";
import { createFlowRun, createGraphWithSnapshot, readArchivedItems, setArchivedItem } from "../../../../../storage";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { addTeammate, addTurn, CAPTAIN_HANDLE, openIdleWorld, queueChatMessage, spawnNotifyChild } from "../../../../support/fixtures/storage/teammateIdleFixture";

const empty = { version: 1, nimblings: [], conversations: [], graphs: [] };

it("publishes one complete per-session record and refuses unsafe files", async () => {
	const { db } = await openIdleWorld();
	const path = db.session.db_path;
	expect(readArchivedItems(path)).toEqual(empty);
	setArchivedItem(path, "nimbling", "n", true);
	setArchivedItem(path, "nimbling", "n", true);
	setArchivedItem(path, "graph", "g", true);
	setArchivedItem(path, "conversation", "c", true);
	expect(setArchivedItem(path, "nimbling", "n", false)).toEqual({ ...empty, graphs: ["g"], conversations: ["c"] });
	expect(readArchivedItems(path)).toEqual({ ...empty, graphs: ["g"], conversations: ["c"] });
	expect(readdirSync(dirname(path)).filter(name => name.endsWith(".tmp"))).toEqual([]);
	symlinkSync(path + ".archived-items.json", path + ".other.archived-items.json");
	expect(() => setArchivedItem(path + ".other", "graph", "g", false)).toThrow(/Unsafe/);
	writeFileSync(path + ".archived-items.json", "{}");
	expect(() => setArchivedItem(path, "graph", "g", false)).toThrow(/Invalid/);
	expect(readFileSync(path + ".archived-items.json", "utf8")).toBe("{}");
});

it("guards Captain, active conversations, queued input, spawned children and active Graphs before publishing", async () => {
	const world = await openIdleWorld();
	const { db } = world;
	const context = { db, sessionId: db.session.session_id } as AppServerContext;
	const path = "/sessions/" + context.sessionId + "/archived-items";
	const post = (kind: string, id: string, archived: unknown = true) => createAppServerHttpMutationRouter(context).handle({
		method: "POST", path, body: JSON.stringify({ kind, id, archived }),
	});
	const get = async () => JSON.parse((await createAppServerHttpReadRouter(context).handle({ method: "GET", path })).body);
	const teammate = addTeammate(world, "reader");
	addTurn(world, teammate, "busy");
	const queued = addTeammate(world, "writer");
	queueChatMessage(world, queued, "pending");
	const child = spawnNotifyChild(world, CAPTAIN_HANDLE, addTurn(world, CAPTAIN_HANDLE, "parent"), "work");
	const graph = createGraphFixtureBuilder().start("s").end("e").edge("edge", "s", "e").build();
	createGraphWithSnapshot(db, { graph_id: "g", graph_snapshot_id: "v", graph_json: graphSnapshotDocument(graph), created_at: world.tick() });
	createFlowRun(db, { flow_run_id: "f", graph_snapshot_id: "v", created_at: world.tick() });
	for (const [kind, id] of [
		["conversation", "conversation_captain"], ["conversation", teammate.conversationId], ["conversation", queued.conversationId],
		["nimbling", child.agentSpawnId], ["nimbling", "conversation_nimbling_work"], ["graph", "g"],
	] as const) {
		const response = await post(kind, id);
		expect(response.statusCode, id).toBe(409);
		expect(JSON.parse(response.body)).toMatchObject({ status: "item_in_use" });
	}
	for (const result of [await post("other", "x"), await post("graph", " "), await post("graph", "x", "false")])
		expect(result.statusCode).toBe(400);
	expect(await get()).toEqual(empty);
	expect((await post("graph", "missing")).statusCode).toBe(404);
	expect((await post("nimbling", teammate.conversationId)).statusCode).toBe(404);
	expect((await post("conversation", "conversation_nimbling_work")).statusCode).toBe(404);
	expect((await post("conversation", "g")).statusCode).toBe(404);
	const idle = addTeammate(world, "idle");
	expect((await post("conversation", idle.conversationId)).statusCode).toBe(200);
	expect(await get()).toEqual({ ...empty, conversations: [idle.conversationId] });
	addTurn(world, idle, "resumed");
	expect((await post("conversation", idle.conversationId, false)).statusCode).toBe(200);
	expect(await get()).toEqual(empty);
});
