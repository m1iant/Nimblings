import { describe, expect, it } from "vitest";

import { createCaptainStopCapabilities } from "../../../../../server/captain/captainStop";
import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
} from "../../../../../storage";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { AGENT_STOP_TOOL_DESCRIPTION } from "../../../../../prompts";
import {
	addTeammate,
	addTurn,
	openIdleWorld,
	spawnChild,
	spawnNotifyChild,
	startAsyncShell,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// Captain may stop the background Nimbling a Teammate started. Nothing else widens:
// a wait spawn, a spawn made inside a graph node, and another's shell stay out of reach.

function createCaptainTurn(world: IdleWorld, tag: string): string {
	const turnId = `turn_captain_${tag}`;
	world.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_captain_${tag}`,
			conversation_id: "conversation_captain",
			item_kind: "user_input",
			text_body: `Stop it ${tag}.`,
			created_at: world.tick(),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: "conversation_captain",
			input_item_id: item.item_id,
			actor_id: "actor_captain",
			created_at: world.tick(),
		});
	});
	startTurn(world.db, turnId, world.tick());
	return turnId;
}

function capabilities(world: IdleWorld, aborted: string[][] = []) {
	return createCaptainStopCapabilities({
		db: () => world.db,
		abortFencedTurns: (ids) => { aborted.push([...ids]); },
		shellProcessController: () => undefined,
		now: () => world.tick(),
	});
}

const asCaptain = (turnId: string) => ({ provenance: { turn_id: turnId } }) as never;

describe("agent.stop from Captain over a Teammate's background Nimbling", () => {
	it("stops a notify Nimbling a Teammate started, records Captain as the one who stopped it, and leaves the Teammate's other work alone", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "owner");
		const nimbling = spawnNotifyChild(world, tester, turn, "mini");
		const other = spawnNotifyChild(world, tester, turn, "other");
		const captainTurn = createCaptainTurn(world, "ask");
		const aborted: string[][] = [];

		const outcome = await capabilities(world, aborted).stop({ agent_spawn_id: nimbling.agentSpawnId }, asCaptain(captainTurn));
		expect(outcome).toMatchObject({ status: "stopped", agent_spawn_id: nimbling.agentSpawnId, child_turn_id: nimbling.childTurnId, child_status: "cancelled" });
		expect(aborted.flat()).toContain(nimbling.childTurnId);
		const status = (turnId: string) => (world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string }).status;
		expect(status(nimbling.childTurnId)).toBe("cancelled");
		expect(status(other.childTurnId)).not.toBe("cancelled");
		expect(status(turn)).not.toBe("cancelled");
		const event = world.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id=?").get(nimbling.childTurnId) as { payload_json: string };
		expect(JSON.parse(event.payload_json)).toEqual({ status: "cancelled", stopped_by: { kind: "captain" } });

		// A second ask is told it already ended, and nothing is written twice.
		const again = await capabilities(world).stop({ agent_spawn_id: nimbling.agentSpawnId }, asCaptain(captainTurn));
		expect(again).toMatchObject({ status: "already_terminal", child_status: "cancelled" });
	});

	it("still refuses a wait spawn and an id that is not a spawn (a shell process)", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "refuse");
		const shell = startAsyncShell(world, turn, "refuse");
		const nimbling = spawnNotifyChild(world, tester, turn, "notme");
		const waiting = spawnChild(world, tester, turn, "wait", "foreground");
		const captainTurn = createCaptainTurn(world, "refuse");
		const caps = capabilities(world);

		expect(await caps.stop({ agent_spawn_id: waiting.agentSpawnId }, asCaptain(captainTurn))).toMatchObject({ status: "refused", code: "agent_stop_requires_background" });
		expect(await caps.stop({ agent_spawn_id: shell.processRef }, asCaptain(captainTurn))).toMatchObject({ status: "refused", code: "agent_spawn_not_found" });
		expect(await caps.stop({ agent_spawn_id: shell.toolInvocationId }, asCaptain(captainTurn))).toMatchObject({ status: "refused", code: "agent_spawn_not_found" });
		// The tool is every named Agent's outside a graph: Captain's Turn and a Teammate's own Turn both pass.
		expect(caps.callerIsNamedAgent(asCaptain(turn))).toBe(true);
		expect(caps.callerIsNamedAgent(asCaptain(captainTurn))).toBe(true);
		expect(nimbling.agentSpawnId).toBeTruthy();
		const live = world.db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(shell.processRef) as { operation_status: string };
		expect(live.operation_status).toBe("running");
		expect((world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(nimbling.childTurnId) as { status: string }).status).not.toBe("cancelled");
	});

	it("refuses a spawn the Teammate made inside a graph node: that Nimbling belongs to the Flow", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const tester = addTeammate(world, "tester");
		const graph = createGraphFixtureBuilder()
			.start("start")
			.shellNode("shell_node", { command: "echo node" })
			.end("end")
			.edge("edge_start", "start", "shell_node")
			.edge("edge_end", "shell_node", "end")
			.build();
		createGraphWithSnapshot(world.db, { graph_id: "graph_stop", graph_snapshot_id: "snapshot_stop", graph_json: graphSnapshotDocument(graph) });
		createFlowRun(world.db, { flow_run_id: "flow_stop", graph_snapshot_id: "snapshot_stop", created_at: world.tick() });
		markFlowRunRunning(world.db, "flow_stop", world.tick());
		createNodeRun(world.db, { node_run_id: "node_run_stop", flow_run_id: "flow_stop", graph_node_id: "shell_node", status: "ready", created_at: world.tick() });
		startNodeRun(world.db, "node_run_stop", world.tick());
		const turn = "turn_in_node";
		world.db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, { item_id: "item_in_node", conversation_id: tester.conversationId, item_kind: "user_input", text_body: "Node work.", created_at: world.tick() });
			createTurnInTx(tx, { turn_id: turn, conversation_id: tester.conversationId, input_item_id: item.item_id, actor_id: tester.actorId, execution_teammate_id: "tester", node_run_id: "node_run_stop", created_at: world.tick() });
		});
		startTurn(world.db, turn, world.tick());
		const nimbling = spawnNotifyChild(world, tester, turn, "innode");
		const captainTurn = createCaptainTurn(world, "node");
		expect(await capabilities(world).stop({ agent_spawn_id: nimbling.agentSpawnId }, asCaptain(captainTurn))).toMatchObject({ status: "refused", code: "agent_stop_forbidden" });
		expect((world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(nimbling.childTurnId) as { status: string }).status).not.toBe("cancelled");
	});

	it("tells every named Agent in the tool description what it may stop, and to leave other people's work unless the user asks or it is necessary", () => {
		expect(AGENT_STOP_TOOL_DESCRIPTION).toContain("another Captain or Teammate started");
		expect(AGENT_STOP_TOOL_DESCRIPTION).toContain("started in the foreground");
		expect(AGENT_STOP_TOOL_DESCRIPTION).toContain("inside a graph node");
		expect(AGENT_STOP_TOOL_DESCRIPTION).toContain("only when the user asks you to, or when it is really necessary");
		expect(AGENT_STOP_TOOL_DESCRIPTION).toContain("shell.stop");
		expect(AGENT_STOP_TOOL_DESCRIPTION).not.toContain("Captain only");
	});
});
