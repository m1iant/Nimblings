import { describe, expect, it, vi } from "vitest";

import { deliverTeammateAgentSpawnNotices } from "../../../../../execution";
import * as commandQueueState from "../../../../../storage/commands/commandQueueState";
import { mergeStopReceivers, submitSessionStop } from "../../../../../storage/sessions/sessionStopFactOwner";
import { addTeammate, addTurn, endChild, finishTurn, openIdleWorld, CAPTAIN_HANDLE, spawnNotifyChild } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { one, all, STOP_CLOCK } from "../../../../support/fixtures/storage/sessionStopFixture";

// Clock: 2030-01-01 (the fixture clock).

describe("the Conversations a Stop writes as receivers include every Conversation whose notice it folds", () => {
	it("a notice that is in a queue when the transaction reads the queues again, though the plan did not see it, still makes its Conversation a receiver", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		addTurn(world, CAPTAIN_HANDLE, "captain_busy");
		const bea = addTeammate(world, "bea");
		const beaTurn = addTurn(world, bea, "bea_work");
		const nimbling = spawnNotifyChild(world, bea, beaTurn, "bea_nimbling");
		finishTurn(world, beaTurn, bea.conversationId);
		endChild(world, nimbling.childTurnId);
		expect(deliverTeammateAgentSpawnNotices(world.db, world.tick())).toEqual([bea.conversationId]);
		// The plan misses the notice; the read after the stops sees it. Intercept the behavioral read, never its SQL spelling.
		const readQueue = commandQueueState.readCommandQueueStateSync;
		const beaScope = `conversation:${bea.conversationId}`;
		let hiddenReads = 0;
		let laterNoticeReads = 0;
		const queueRead = vi.spyOn(commandQueueState, "readCommandQueueStateSync").mockImplementation((source, scope) => {
			const state = readQueue(source, scope);
			if (scope !== beaScope) return state;
			if (hiddenReads === 0) {
				expect(state.ordered_command_ids).toHaveLength(1);
				hiddenReads += 1;
				return { ...state, ordered_command_ids: [], pending_count: 0, head_command_id: undefined, automatic_head_command_id: undefined };
			}
			if (state.ordered_command_ids.length > 0) laterNoticeReads += 1;
			return state;
		});
		try {
			const result = submitSessionStop(world.db, { kind: "stop", client_command_id: "stop_late_notice", requested_by: { kind: "user" }, now: world.tick() });
			expect(hiddenReads, "the plan must actually miss Bea's queued notice").toBe(1);
			expect(laterNoticeReads, "a later queue read must actually see the notice").toBeGreaterThan(0);
			if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
			expect(result.action.scope.folded_notice_commands.map((entry) => entry.conversation_id)).toEqual([bea.conversationId]);
			expect(result.action.scope.receivers).toContain(bea.conversationId);
			expect(all(world, "SELECT conversation_id FROM session_stop_action_receivers ORDER BY conversation_id").map((row) => row.conversation_id)).toContain(bea.conversationId);
			expect(one(world, "SELECT COUNT(*) AS n FROM session_stop_action_receivers WHERE conversation_id=?", bea.conversationId)).toEqual({ n: 1 });
		} finally {
			queueRead.mockRestore();
		}
	});

	it("merges the plan's receivers and the folded Conversations, each once, sorted", () => {
		expect(mergeStopReceivers(["conversation_b", "conversation_captain"], [{ conversation_id: "conversation_a" }, { conversation_id: "conversation_b" }])).toEqual(["conversation_a", "conversation_b", "conversation_captain"]);
	});
});
