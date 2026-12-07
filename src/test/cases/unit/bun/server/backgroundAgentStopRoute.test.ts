import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	postAgentSpawnStopRoute,
} from "../../../../../server";
import { readTeammateIdleReports } from "../../../../../server/settings/teammateIdle";
import { createCaptainStopCapabilities } from "../../../../../server/captain/captainStop";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	addTeammate,
	addTurn,
	endChild,
	openIdleWorld,
	spawnChild,
	spawnNotifyChild,
	startAsyncShell,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// The user stops a background Nimbling from the page. Same rules as Captain's agent.stop
// (notify only, never a Flow's or a wait spawn), recorded as the user's stop, the owner still gets its notice.

const CLOCK = "2030-01-01T00:00:00.000Z";

type Harness = { world: IdleWorld; context: AppServerContext; aborted: string[][] };

async function harness(): Promise<Harness> {
	const world = await openIdleWorld(CLOCK);
	const aborted: string[][] = [];
	const context = {
		sessionId: world.db.session.session_id,
		db: world.db,
		now: () => world.tick(),
		agentRuntime: { abortFencedTurns: (ids: readonly string[]) => { aborted.push([...ids]); return ids.length; } },
	} as unknown as AppServerContext;
	return { world, context, aborted };
}

function body(id: string) {
	return { client_command_id: id, payload: { requested_by: { actor_id: "actor_user" } } };
}

function stopRoute(h: Harness, agentSpawnId: string, id: string) {
	return postAgentSpawnStopRoute(h.context, { sessionId: h.context.sessionId, agentSpawnId }, body(id));
}

const turnStatus = (world: IdleWorld, turnId: string) =>
	(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string }).status;
const terminalEvents = (world: IdleWorld, turnId: string) =>
	(world.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id=?").all(turnId) as Array<{ payload_json: string }>)
		.map((row) => JSON.parse(row.payload_json));

function nodeOwnedNimbling(world: IdleWorld, tag: string) {
	// Its own Teammate: one Teammate runs one Turn at a time, and the test's other Turns belong to "tester".
	const tester = addTeammate(world, `worker_${tag}`);
	const graph = createGraphFixtureBuilder()
		.start("start")
		.shellNode("shell_node", { command: "echo node" })
		.end("end")
		.edge("edge_start", "start", "shell_node")
		.edge("edge_end", "shell_node", "end")
		.build();
	createGraphWithSnapshot(world.db, { graph_id: `graph_${tag}`, graph_snapshot_id: `snapshot_${tag}`, graph_json: graphSnapshotDocument(graph) });
	createFlowRun(world.db, { flow_run_id: `flow_${tag}`, graph_snapshot_id: `snapshot_${tag}`, created_at: world.tick() });
	markFlowRunRunning(world.db, `flow_${tag}`, world.tick());
	createNodeRun(world.db, { node_run_id: `node_run_${tag}`, flow_run_id: `flow_${tag}`, graph_node_id: "shell_node", status: "ready", created_at: world.tick() });
	startNodeRun(world.db, `node_run_${tag}`, world.tick());
	const turn = `turn_in_node_${tag}`;
	world.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, { item_id: `item_in_node_${tag}`, conversation_id: tester.conversationId, item_kind: "user_input", text_body: "Node work.", created_at: world.tick() });
		createTurnInTx(tx, { turn_id: turn, conversation_id: tester.conversationId, input_item_id: item.item_id, actor_id: tester.actorId, execution_teammate_id: tester.teammateId, node_run_id: `node_run_${tag}`, created_at: world.tick() });
	});
	startTurn(world.db, turn, world.tick());
	return spawnNotifyChild(world, tester, turn, `innode_${tag}`);
}

describe("POST /sessions/:id/agent-spawns/:agentSpawnId/stop", () => {
	it("stops a Teammate's notify Nimbling as the user, aborts its calls, keeps the owner and owes it the notice", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "owner");
		const nimbling = spawnNotifyChild(h.world, tester, turn, "mini");
		const other = spawnNotifyChild(h.world, tester, turn, "other");

		const first = await stopRoute(h, nimbling.agentSpawnId, "cmd_user_stop_1");
		expect(first.http_status).toBe(200);
		expect(first.body).toMatchObject({ status: "completed", command_type: "agent_spawn.stop" });
		expect(turnStatus(h.world, nimbling.childTurnId)).toBe("cancelled");
		expect(turnStatus(h.world, other.childTurnId)).not.toBe("cancelled");
		expect(turnStatus(h.world, turn)).not.toBe("cancelled");
		expect(h.aborted.flat()).toContain(nimbling.childTurnId);
		expect(terminalEvents(h.world, nimbling.childTurnId)).toEqual([{ status: "cancelled", stopped_by: { kind: "user" } }]);

		const listed = (await readSessionProcesses(h.context, 50));
		if (listed.status !== "ok") throw new Error("expected ok");
		const agent = listed.agents.find((entry) => entry.agent_spawn_id === nimbling.agentSpawnId);
		expect(agent).toMatchObject({ state: "cancelled", can_stop: false, stopped_by: { kind: "user", label: "User" }, owner: { kind: "teammate", teammate_id: "tester" } });
		// The notice still goes to the Teammate that started it, by the ordinary spawn notice.
		const report = readTeammateIdleReports(h.context, ["tester"])[0];
		expect(report?.reasons.filter((reason) => reason.kind === "notice_owed").map((reason) => reason.object_id)).toEqual([nimbling.agentSpawnId]);

		// A repeat tells the page nothing changed and writes nothing.
		const again = await stopRoute(h, nimbling.agentSpawnId, "cmd_user_stop_2");
		expect(again.body).toMatchObject({ status: "already_applied" });
		expect(terminalEvents(h.world, nimbling.childTurnId)).toHaveLength(1);
	});

	it("is idempotent against Captain's own stop, whichever comes first, and keeps the first one's name", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "race");
		const byCaptain = spawnNotifyChild(h.world, tester, turn, "bycaptain");
		const byUser = spawnNotifyChild(h.world, tester, turn, "byuser");
		const captainTurnId = "turn_captain_race";
		h.world.db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, { item_id: "item_captain_race", conversation_id: "conversation_captain", item_kind: "user_input", text_body: "Stop.", created_at: h.world.tick() });
			createTurnInTx(tx, { turn_id: captainTurnId, conversation_id: "conversation_captain", input_item_id: item.item_id, actor_id: "actor_captain", created_at: h.world.tick() });
		});
		startTurn(h.world.db, captainTurnId, h.world.tick());
		const caps = createCaptainStopCapabilities({
			db: () => h.world.db,
			abortFencedTurns: () => {},
			shellProcessController: () => undefined,
			now: () => h.world.tick(),
		});
		const asCaptain = { provenance: { turn_id: captainTurnId } } as never;

		expect(await caps.stop({ agent_spawn_id: byCaptain.agentSpawnId }, asCaptain)).toMatchObject({ status: "stopped" });
		expect((await stopRoute(h, byCaptain.agentSpawnId, "cmd_after_captain")).body).toMatchObject({ status: "already_applied" });
		expect(terminalEvents(h.world, byCaptain.childTurnId)).toEqual([{ status: "cancelled", stopped_by: { kind: "captain" } }]);

		expect((await stopRoute(h, byUser.agentSpawnId, "cmd_before_captain")).body).toMatchObject({ status: "completed" });
		expect(await caps.stop({ agent_spawn_id: byUser.agentSpawnId }, asCaptain)).toMatchObject({ status: "already_terminal", child_status: "cancelled" });
		expect(terminalEvents(h.world, byUser.childTurnId)).toEqual([{ status: "cancelled", stopped_by: { kind: "user" } }]);
	});

	it("lets two simultaneous stops through as one stop and one already_applied", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "twice");
		const nimbling = spawnNotifyChild(h.world, tester, turn, "twice");

		const results = await Promise.all([stopRoute(h, nimbling.agentSpawnId, "cmd_a"), stopRoute(h, nimbling.agentSpawnId, "cmd_b")]);
		expect(results.map((result) => (result.body as { status: string }).status).sort()).toEqual(["already_applied", "completed"]);
		expect(terminalEvents(h.world, nimbling.childTurnId)).toHaveLength(1);
	});

	it("says already_applied for a Nimbling that ended by itself, and does not rewrite how it ended", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "done");
		const nimbling = spawnNotifyChild(h.world, tester, turn, "done");
		endChild(h.world, nimbling.childTurnId);

		expect((await stopRoute(h, nimbling.agentSpawnId, "cmd_done")).body).toMatchObject({ status: "already_applied" });
		expect(turnStatus(h.world, nimbling.childTurnId)).toBe("completed");
	});

	it("refuses a wait spawn and a spawn made inside a graph node, and stops neither", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "refuse");
		const waiting = spawnChild(h.world, tester, turn, "wait", "foreground");
		const inNode = nodeOwnedNimbling(h.world, "a");

		const waitResult = await stopRoute(h, waiting.agentSpawnId, "cmd_wait");
		expect(waitResult.http_status).toBe(200);
		expect(waitResult.body).toMatchObject({ status: "failed", error: { code: "agent_stop_requires_background" } });
		expect((await stopRoute(h, inNode.agentSpawnId, "cmd_node")).body).toMatchObject({ status: "failed", error: { code: "agent_stop_forbidden" } });
		expect(turnStatus(h.world, waiting.childTurnId)).not.toBe("cancelled");
		expect(turnStatus(h.world, inNode.childTurnId)).not.toBe("cancelled");
		expect(h.aborted).toEqual([]);
	});

	it("answers 404 for an id that is no spawn (a shell call, a made-up id) and for another Session, 400 for a bad body", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "missing");
		const shell = startAsyncShell(h.world, turn, "missing");

		for (const id of ["agent_spawn_missing", shell.toolInvocationId, shell.processRef]) {
			const result = await stopRoute(h, id, `cmd_${id}`);
			expect(result.http_status).toBe(404);
			expect(result.body).toMatchObject({ status: "not_found", agent_spawn_id: id });
		}
		const other = await postAgentSpawnStopRoute(h.context, { sessionId: "session_other", agentSpawnId: "x" }, body("cmd_other"));
		expect(other.http_status).toBe(404);
		const nimbling = spawnNotifyChild(h.world, tester, turn, "badbody");
		const bad = await postAgentSpawnStopRoute(h.context, { sessionId: h.context.sessionId, agentSpawnId: nimbling.agentSpawnId }, { payload: {} });
		expect(bad.http_status).toBe(400);
		expect(turnStatus(h.world, nimbling.childTurnId)).not.toBe("cancelled");
	});

	it("shows can_stop only for a running notify Nimbling the user may stop", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "flags");
		const running = spawnNotifyChild(h.world, tester, turn, "running");
		const finished = spawnNotifyChild(h.world, tester, turn, "finished");
		endChild(h.world, finished.childTurnId);
		const inNode = nodeOwnedNimbling(h.world, "b");
		spawnChild(h.world, tester, turn, "waiter", "foreground");

		const listed = await readSessionProcesses(h.context, 50);
		if (listed.status !== "ok") throw new Error("expected ok");
		const byId = new Map(listed.agents.map((agent) => [agent.agent_spawn_id, agent]));
		expect(byId.size).toBe(3);
		expect(byId.get(running.agentSpawnId)?.can_stop).toBe(true);
		expect(byId.get(finished.agentSpawnId)?.can_stop).toBe(false);
		expect(byId.get(inNode.agentSpawnId)?.can_stop).toBe(false);
	});
});
