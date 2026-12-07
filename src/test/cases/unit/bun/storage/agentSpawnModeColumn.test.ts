import { describe, expect, it } from "vitest";

import { agentSpawnBackgroundSql } from "../../../../../core/contracts/backgroundMode";
import { addTeammate, addTurn, openIdleWorld, spawnChild } from "../../../../support/fixtures/storage/teammateIdleFixture";

// agent_spawns keeps how the caller gets the result in a column named mode: foreground (the spawn call ends with the child's
// result) or background (the call ends at admission, the result comes later as a runtime notice). Same words as the tool input.

describe("agent_spawns.mode", () => {
	it("is the column, with foreground and background as its only values, and completion_mode is gone", async () => {
		const world = await openIdleWorld();
		const columns = world.db.sqlite.prepare("SELECT name FROM pragma_table_info('agent_spawns') ORDER BY cid").all() as Array<{ name: string }>;
		expect(columns.map((column) => column.name)).toEqual(["agent_spawn_id", "child_turn_id", "mode"]);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "t");
		const bg = spawnChild(world, tester, turn, "bg", "background");
		const fg = spawnChild(world, tester, turn, "fg", "foreground");
		const rows = world.db.sqlite.prepare("SELECT agent_spawn_id, mode FROM agent_spawns ORDER BY mode").all();
		expect(rows).toEqual([{ agent_spawn_id: bg.agentSpawnId, mode: "background" }, { agent_spawn_id: fg.agentSpawnId, mode: "foreground" }]);
		for (const old of ["wait", "notify"]) {
			expect(() => world.db.sqlite.prepare("INSERT INTO agent_spawns (agent_spawn_id, child_turn_id, mode) VALUES ('x', 'y', ?)").run(old), old)
				.toThrow(/CHECK constraint failed|mode/);
		}
	});

	it("agentSpawnBackgroundSql selects exactly the background spawns", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "t");
		const bg = spawnChild(world, tester, turn, "bg", "background");
		spawnChild(world, tester, turn, "fg", "foreground");
		const found = world.db.sqlite.prepare(`SELECT spawn.agent_spawn_id AS id FROM agent_spawns spawn WHERE ${agentSpawnBackgroundSql("spawn")}`).all();
		expect(found).toEqual([{ id: bg.agentSpawnId }]);
	});
});
