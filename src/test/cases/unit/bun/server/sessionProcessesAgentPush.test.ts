import { describe, expect, it } from "vitest";

import { createInMemoryServerPushBus } from "../../../../../server";
import { publishConversationTargetUpdated } from "../../../../../server/live/publish";
import { changedProcessOperations } from "../../../../../server/live/publish";
import { cancelAgentSpawnNotifyChild } from "../../../../../storage";
import { addTeammate, addTurn, endChild, openIdleWorld, spawnChild, spawnNotifyChild } from "../../../../support/fixtures/storage/teammateIdleFixture";

// Trial A: the Processes list showed a background Agent as Running with Stop until reload. The page re-reads the list only on a
// session_processes hint, and only shell changes produced one. A background Agent's child Turn ending (finished or stopped) must too.

async function setup() {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const bus = createInMemoryServerPushBus();
	const subscription = bus.subscribe({ sessionId: world.db.session.session_id });
	const context = { sessionId: world.db.session.session_id, db: world.db, serverPushBus: bus };
	const tester = addTeammate(world, "tester");
	const turn = addTurn(world, tester, "caller");
	const hints = async () => {
		publishConversationTargetUpdated(context as never, { conversationId: "conversation_captain", serverMessageId: `push_${Math.random()}` });
		const seen: string[] = [];
		while (subscription.pendingCount > 0) {
			const push = (await subscription.next()).value;
			if (push?.kind !== "target_updated") continue;
			for (const hint of push.read_model_hints) seen.push(hint.kind === "operation_detail" ? `operation_detail:${hint.operation_id}` : hint.kind);
		}
		return seen;
	};
	return { world, tester, turn, hints };
}

describe("a background Agent's end reaches open Processes pages", () => {
	it("announces a started round, then its natural completion, once each", async () => {
		const { world, tester, turn, hints } = await setup();
		await hints();
		const spawn = spawnNotifyChild(world, tester, turn, "m1");
		expect(await hints()).toEqual(expect.arrayContaining(["session_processes", `operation_detail:${spawn.agentSpawnId}`]));
		expect(await hints()).not.toContain("session_processes");
		endChild(world, spawn.childTurnId);
		expect(await hints()).toEqual(expect.arrayContaining(["session_processes", `operation_detail:${spawn.agentSpawnId}`]));
		expect(await hints()).not.toContain("session_processes");
	});

	it("announces a round stopped with agent.stop, which writes the child Turn's cancelled end", async () => {
		const { world, tester, turn, hints } = await setup();
		const spawn = spawnNotifyChild(world, tester, turn, "m2");
		await hints();
		expect(changedProcessOperations({ db: world.db })).toEqual([]);
		cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: spawn.agentSpawnId, stopped_by: { kind: "captain" }, terminal_at: world.tick() });
		expect(await hints()).toEqual(expect.arrayContaining(["session_processes", `operation_detail:${spawn.agentSpawnId}`]));
		expect(changedProcessOperations({ db: world.db })).toEqual([]);
	});

	it("does not announce a foreground (wait) spawn", async () => {
		const { world, tester, turn, hints } = await setup();
		await hints();
		const wait = spawnChild(world, tester, turn, "w1", "foreground");
		endChild(world, wait.childTurnId);
		expect(await hints()).not.toContain("session_processes");
	});
});
