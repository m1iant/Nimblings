import { describe, expect, it } from "vitest";

import { keepRequestText, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

// The Agent runtime's drain of ready Turns applies a Teammate's queue head, runs the batch, and goes round again. A stop of the
// runtime that begins while a batch runs must end the drain there: the next queued message is not applied and no Turn starts
// (async-behavior-table.md K27; the startup pull of a restarted host goes through this drain). External results: the queued
// command, the Teammate's Turns, the requests the model received.

describe("a stop that begins while the Agent runtime drains a Teammate's queue", () => {
	it("K27: the message queued behind the running Turn stays queued, no Turn starts for it and the model is not asked", async () => {
		await withAsyncKeepWorld({
			tag: "teammate-drain-stop",
			teammates: [teammateDefinition("worker", "You work.")],
			script: () => ({ text: "done" }),
		}, async (world) => {
			const conversationId = world.teammates.get("worker")!.conversationId;
			const first = world.model.holdRequest((call) => keepRequestText(call).includes("FIRST message"));
			await world.sendTeammate("worker", "FIRST message", "drain_first");
			await first.entered;
			await world.sendTeammate("worker", "SECOND message", "drain_second");
			const second = () => world.db.sqlite.prepare("SELECT status, applied_turn_id FROM commands WHERE client_command_id='drain_second'").get() as { status: string; applied_turn_id: string | null };
			expect(second()).toMatchObject({ status: "queued" });

			// The stop begins while the first Turn's batch is still running; then the batch is let go.
			const stopping = world.context.agentRuntime!.stop({ timeoutMs: 5_000 });
			first.release();
			await expect(stopping).resolves.toEqual({ status: "stopped", remainingTurnIds: [] });
			// Host close can leave this direct Turn pending for recovery; its drain must have exited before we inspect the queue.
			await world.context.agentRuntime!.waitForIdle();

			expect(second()).toEqual({ status: "queued", applied_turn_id: null });
			expect((await world.turns(conversationId))).toHaveLength(1);
			expect(world.model.requests.some((call) => keepRequestText(call).includes("SECOND message"))).toBe(false);
		});
	});
});
