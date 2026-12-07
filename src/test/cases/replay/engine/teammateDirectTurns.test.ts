import { describe, expect, it } from "vitest";
import { spawnAgentChild, startTurn } from "../../../../storage";
import { openIdleWorld, addTeammate, addTurn, finishTurn, startTool, finishTool, CAPTAIN_HANDLE } from "../../../support/fixtures/storage/teammateIdleFixture";
import { addNodeTurn } from "../../../support/fixtures/storage/nodeTurnFixture";
import { teammateDirectTurns } from "../../../tooling/replay/engine/teammateDirectChannel";

describe("direct Teammate ordinal isolation", () => {
	it("keeps parent lineage on direct chat, excluding the same Actor's spawned and graph Turns", async () => {
		const world = await openIdleWorld();
		const teammate = addTeammate(world, "editor");
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "parent");
		const invocation = startTool(world, captainTurn, "assignment", "tool:agent.spawn", { prompt: "Check books", target: { kind: "teammate", teammate_id: "editor" } });
		const spawned = spawnAgentChild(world.db, { agent_spawn_id: invocation, child_actor_id: teammate.actorId, child_turn_id: "spawned-editor", child_input_item_id: "spawned-input", input: { task: "Check books" }, created_at: world.tick() });
		if (spawned.kind !== "spawned") throw new Error(JSON.stringify(spawned));
		startTurn(world.db, spawned.child_turn_id, world.tick());
		finishTurn(world, spawned.child_turn_id, teammate.conversationId); finishTool(world, invocation); finishTurn(world, captainTurn, CAPTAIN_HANDLE.conversationId);
		const first = addTurn(world, teammate, "direct-first", { parentTurnId: captainTurn });
		finishTurn(world, first, teammate.conversationId);
		addNodeTurn(world, "editor");
		const second = addTurn(world, teammate, "direct-second", { parentTurnId: captainTurn, start: false });
		expect(teammateDirectTurns(world.db, { actor_id: teammate.actorId, conversation_id: teammate.conversationId }).map(t => t.turn_id)).toEqual([first, second]);
	});
});
