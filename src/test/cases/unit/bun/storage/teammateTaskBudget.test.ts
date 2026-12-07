import { describe, expect, it } from "vitest";

import { readTeammateNoticeTurnBudgetSync, startTurn } from "../../../../../storage";
import { spawnAgentChild } from "../../../../../storage/agents/agentSpawnFactOwner";
import { readLastRealInputSync, realInputTurnSql } from "../../../../../storage/conversations/conversationInputBudget";
import {
	addTeammate,
	addTurn,
	finishTool,
	finishTurn,
	openIdleWorld,
	CAPTAIN_HANDLE,
	startTool,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// A task is automatic only when the Turn that hands it over is itself automatic: a notice Turn, or a task another Teammate handed
// over. An automatic task is not a person's or Captain's input: it does not start a new budget segment and counts toward the
// Teammate's 24 automatic Turns. A task handed over by a Turn that a person or Captain started is a real input that counts for
// nothing, as before. Clock: 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";

let counter = 0;
/** `parentTurnId` hands a task (a background spawn) to `target`'s Teammate conversation; returns the task Turn. */
function handTask(world: IdleWorld, parentTurnId: string, target: TeammateHandle): string {
	counter += 1;
	const tag = `task_${counter}`;
	const spawnToolId = startTool(world, parentTurnId, tag, "tool:agent.spawn", { task: tag, mode: "background" });
	const spawned = spawnAgentChild(world.db, {
		agent_spawn_id: spawnToolId,
		child_actor_id: target.actorId,
		input: { task: tag },
		child_turn_id: `turn_${tag}`,
		child_input_item_id: `item_${tag}`,
		mode: "background",
		created_at: world.tick(),
	});
	if (spawned.kind !== "spawned") throw new Error(`spawn rejected: ${spawned.code}`);
	finishTool(world, spawnToolId, { agent_spawn_id: spawnToolId });
	return spawned.child_turn_id;
}

const isReal = (world: IdleWorld, turnId: string) =>
	(world.db.sqlite.prepare(`SELECT ${realInputTurnSql("turn")} AS real FROM turns turn WHERE turn.turn_id=?`).get(turnId) as { real: number }).real === 1;

function endTurn(world: IdleWorld, turnId: string, conversationId: string) {
	startTurn(world.db, turnId, world.tick());
	finishTurn(world, turnId, conversationId);
}

describe("tasks between Teammates and the notice-Turn budget", () => {
	it("keeps a task from Captain, and a task from a Turn a person started, a real input that counts for nothing", async () => {
		const world = await openIdleWorld(START);
		const planner = addTeammate(world, "planner");
		const reviewer = addTeammate(world, "reviewer");
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_budget");
		const plannerTurn = addTurn(world, planner, "planner_budget");
		const fromCaptain = handTask(world, captainTurn, reviewer);
		expect(isReal(world, fromCaptain)).toBe(true);
		endTurn(world, fromCaptain, reviewer.conversationId);
		const fromPerson = handTask(world, plannerTurn, reviewer);
		expect(isReal(world, fromPerson)).toBe(true);
		expect(readLastRealInputSync(world.db, reviewer.conversationId)?.turn_id).toBe(fromPerson);
		expect(readTeammateNoticeTurnBudgetSync(world.db, reviewer.conversationId).used).toBe(0);
	});

	it("counts the tasks an automatic Turn hands over, up to 24, and a task from Captain (or a person's message) starts a new count", async () => {
		const world = await openIdleWorld(START);
		const author = addTeammate(world, "author");
		const planner = addTeammate(world, "planner");
		const reviewer = addTeammate(world, "reviewer");
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_reset");
		const authorTurn = addTurn(world, author, "author_reset");
		// The author's Turn (a person's input) hands a task to the planner: a real input. That task Turn is itself a Teammate's task,
		// so what it hands on is automatic.
		const plannerTask = handTask(world, authorTurn, planner);
		expect(isReal(world, plannerTask)).toBe(true);
		startTurn(world.db, plannerTask, world.tick());
		const first = handTask(world, captainTurn, reviewer);
		endTurn(world, first, reviewer.conversationId);
		for (let index = 0; index < 24; index += 1) {
			const task = handTask(world, plannerTask, reviewer);
			expect(isReal(world, task)).toBe(false);
			endTurn(world, task, reviewer.conversationId);
		}
		expect(readTeammateNoticeTurnBudgetSync(world.db, reviewer.conversationId)).toMatchObject({ used: 24, reached: true });
		const again = handTask(world, captainTurn, reviewer);
		expect(readTeammateNoticeTurnBudgetSync(world.db, reviewer.conversationId)).toMatchObject({ used: 0, reached: false });
		expect(isReal(world, again)).toBe(true);
	});
});
