import { describe, expect, it } from "vitest";

import { isNamedAgentTurnSync, namedAgentTurnSql } from "../../../../../storage/conversations/namedAgentTurn";
import { spawnAgentChild } from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { addTeammate, addTurn, openIdleWorld, CAPTAIN_HANDLE, spawnChild, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";

// S9 step 1: one definition of "a Turn of a named Agent outside any Graph node" (Captain's Turns and a Teammate's direct chat Turns).
// A Teammate's Turn for a Graph node, or made by an agent.spawn call, is not one. Clock: 2030-01-01.

const CLOCK = "2030-01-01T00:00:00.000Z";

describe("the Turn of a named Agent", () => {
	it("is Captain's Turn and a Teammate's direct chat Turn, and nothing a Graph node or a spawn made", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_chat");
			const chatTurn = addTurn(world, ada, "ada_chat");
			// A task handed to the Teammate by a spawn is a Turn of the spawn, not a chat Turn.
			const cara = addTeammate(world, "cara");
			const parentTurn = addTurn(world, cara, "cara_parent");
			const spawned = spawnChild(world, cara, parentTurn, "task", "background");
			const nimblingTurn = spawned.childTurnId;
			// The same for a Teammate that a spawn hands a task to: its Turn is the spawn's child Turn.
			const bob = addTeammate(world, "bob");
			const spawnToolId = startTool(world, parentTurn, "spawn_bob", "tool:agent.spawn", { task: "for bob", mode: "background" });
			const toBob = spawnAgentChild(world.db, { agent_spawn_id: spawnToolId, child_actor_id: bob.actorId, input: { task: "for bob" }, child_turn_id: "turn_bob_task", child_input_item_id: "item_bob_task", mode: "background", created_at: world.tick() });
			if (toBob.kind !== "spawned") throw new Error(`spawn rejected: ${toBob.code}`);
			expect(isNamedAgentTurnSync(world.db, captainTurn)).toBe(true);
			expect(isNamedAgentTurnSync(world.db, chatTurn)).toBe(true);
			expect(isNamedAgentTurnSync(world.db, nimblingTurn)).toBe(false);
			expect(isNamedAgentTurnSync(world.db, toBob.child_turn_id)).toBe(false);
			expect(isNamedAgentTurnSync(world.db, "turn_missing")).toBe(false);
			// The SQL fragment selects the same Turns as the one-Turn question.
			const selected = world.db.sqlite.prepare(`SELECT turn_row.turn_id FROM turns turn_row JOIN actors actor ON actor.actor_id = turn_row.actor_id WHERE ${namedAgentTurnSql("turn_row", "actor")} ORDER BY turn_row.turn_id`).all() as Array<{ turn_id: string }>;
			expect(selected.map((row) => row.turn_id)).toEqual([chatTurn, parentTurn, captainTurn].sort());
		} finally { world.db.close(); }
	});

	it("rejects a Turn whose Actor differs from its Conversation owner", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const bob = addTeammate(world, "bob");
			expect(() => world.db.transaction((tx) => {
				const item = appendAcceptedItemInTx(tx, {
					item_id: "item_mismatched_owner", conversation_id: ada.conversationId,
					item_kind: "user_input", text_body: "Speak in Ada's Conversation", created_at: world.tick(),
				});
				createTurnInTx(tx, {
					turn_id: "turn_mismatched_owner", conversation_id: ada.conversationId, input_item_id: item.item_id,
					actor_id: bob.actorId, execution_teammate_id: bob.teammateId, created_at: world.tick(),
				});
			})).toThrow("Turn Actor must match its Conversation owner and Teammate lane");
			expect(world.db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_id=?").get("turn_mismatched_owner")).toBeNull();
		} finally { world.db.close(); }
	});

	it("is not a Teammate's Turn that belongs to a Graph node, or has a parent Turn", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			// The fragment is applied to rows built in the query: a node-bound Turn, one with a parent Turn, and a free one.
			const rows = world.db.sqlite.prepare(`
				SELECT t.turn_id FROM (
				  SELECT facts.*, ? AS conversation_id, ? AS actor_id FROM (
				  SELECT 'node_bound' AS turn_id, 'node_run_1' AS node_run_id, NULL AS parent_turn_id
				  UNION ALL SELECT 'has_parent', NULL, 'turn_parent'
				  UNION ALL SELECT 'free', NULL, NULL
				) facts
				) t JOIN actors actor ON actor.actor_id = ?
				WHERE ${namedAgentTurnSql("t", "actor")}
			`).all(ada.conversationId, ada.actorId, ada.actorId) as Array<{ turn_id: string }>;
			expect(rows).toEqual([{ turn_id: "free" }]);
		} finally { world.db.close(); }
	});
});
