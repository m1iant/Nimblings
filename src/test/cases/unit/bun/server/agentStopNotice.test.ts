import { beforeEach, describe, expect, it } from "vitest";

import { stopNotifySpawn, createCaptainStopCapabilities } from "../../../../../server/captain/captainStop";
import { stopSpawnTargetAllowed as spawnStoppableFromPage } from "../../../../../storage";
import { deliverAgentSpawnNoticesForTurn } from "../../../../../execution";
import {
	addTeammate,
	addTurn,
	openIdleWorld,
	CAPTAIN_HANDLE,
	spawnNotifyChild,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// Somebody other than the starter may stop a background Nimbling. The notice still
// goes to the starter, and says who stopped it (from the stopped_by fact of the child's terminal event); the stopper is not told it
// will receive one. Clock: 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";
const asTurn = (turnId: string) => ({ provenance: { turn_id: turnId } }) as never;
beforeEach(() => undefined);

function capabilities(world: IdleWorld) {
	return createCaptainStopCapabilities({ db: () => world.db, abortFencedTurns: () => undefined, shellProcessController: () => undefined, now: () => world.tick() });
}
const noticeText = (world: IdleWorld, callerTurn: string): string[] => {
	const before = new Set((world.db.sqlite.prepare("SELECT delivery_id FROM agent_spawn_deliveries").all() as Array<{ delivery_id: number }>).map((row) => row.delivery_id));
	deliverAgentSpawnNoticesForTurn(world.db, callerTurn, world.tick());
	return (world.db.sqlite.prepare("SELECT delivery_id, item.text_body AS text FROM agent_spawn_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id").all() as Array<{ delivery_id: number; text: string }>)
		.filter((row) => !before.has(row.delivery_id)).map((row) => row.text);
};
async function setup() {
	const world = await openIdleWorld(START);
	const tester = addTeammate(world, "tester");
	const other = addTeammate(world, "other");
	return { world, tester, other, captainTurn: addTurn(world, CAPTAIN_HANDLE, "captain"), testerTurn: addTurn(world, tester, "tester"), otherTurn: addTurn(world, other, "other") };
}
const stopAs = async (world: IdleWorld, turn: string, spawnId: string) => capabilities(world).stop({ agent_spawn_id: spawnId }, asTurn(turn));
type Who = TeammateHandle;
void spawnStoppableFromPage; void stopNotifySpawn; void (undefined as unknown as Who);

describe("the notice of a spawn somebody else stopped", () => {
	it("A is Captain and B a Teammate: Captain's notice says Teammate tester stopped it, once; the stopper's result does not promise it a notice", async () => {
		const env = await setup();
		const nimbling = spawnNotifyChild(env.world, CAPTAIN_HANDLE, env.captainTurn, "a_captain");
		const result = await stopAs(env.world, env.testerTurn, nimbling.agentSpawnId);
		expect(result).toMatchObject({ status: "stopped" });
		const texts = noticeText(env.world, env.captainTurn);
		expect(texts).toHaveLength(1);
		expect(texts[0]).toContain("was stopped before it finished by Teammate tester");
		// Delivered once: a second pass writes nothing, and the stopper's Turn gets nothing.
		expect(noticeText(env.world, env.captainTurn)).toEqual([]);
		expect(noticeText(env.world, env.testerTurn)).toEqual([]);
	});

	it("A is a Teammate and B another Teammate: A's notice names B", async () => {
		const env = await setup();
		const nimbling = spawnNotifyChild(env.world, env.tester, env.testerTurn, "a_char");
		expect(await stopAs(env.world, env.otherTurn, nimbling.agentSpawnId)).toMatchObject({ status: "stopped" });
		const texts = noticeText(env.world, env.testerTurn);
		expect(texts).toHaveLength(1);
		expect(texts[0]).toContain("by Teammate other");
		expect(noticeText(env.world, env.otherTurn)).toEqual([]);
	});

	it("A is a Teammate and B is Captain: the notice says Captain", async () => {
		const env = await setup();
		const nimbling = spawnNotifyChild(env.world, env.tester, env.testerTurn, "teammate_stopped_by_captain");
		await stopAs(env.world, env.captainTurn, nimbling.agentSpawnId);
		expect(noticeText(env.world, env.testerTurn)[0]).toContain("was stopped before it finished by Captain");
	});

	it("stopping its own spawn says 'by you' for Captain and for a Teammate", async () => {
		const env = await setup();
		const captainOwn = spawnNotifyChild(env.world, CAPTAIN_HANDLE, env.captainTurn, "self_captain");
		const charOwn = spawnNotifyChild(env.world, env.tester, env.testerTurn, "self_char");
		await stopAs(env.world, env.captainTurn, captainOwn.agentSpawnId);
		await stopAs(env.world, env.testerTurn, charOwn.agentSpawnId);
		expect(noticeText(env.world, env.captainTurn)[0]).toContain("was stopped before it finished by you");
		expect(noticeText(env.world, env.testerTurn)[0]).toContain("was stopped before it finished by you");
	});

	it("a stop of an already ended spawn writes nothing new: the answer says ended, and the notice is not repeated", async () => {
		const env = await setup();
		const nimbling = spawnNotifyChild(env.world, CAPTAIN_HANDLE, env.captainTurn, "again");
		await stopAs(env.world, env.testerTurn, nimbling.agentSpawnId);
		expect(await stopAs(env.world, env.otherTurn, nimbling.agentSpawnId)).toMatchObject({ status: "already_terminal", child_status: "cancelled" });
		const terminals = env.world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='turn.terminal' AND subject_id=?").get(nimbling.childTurnId);
		expect(terminals).toEqual({ n: 1 });
		expect(noticeText(env.world, env.captainTurn)).toHaveLength(1);
		expect(noticeText(env.world, env.captainTurn)).toEqual([]);
	});

	it("a stop by the user from the page says so", async () => {
		const env = await setup();
		const nimbling = spawnNotifyChild(env.world, CAPTAIN_HANDLE, env.captainTurn, "by_user");
		const result = await stopNotifySpawn({ db: () => env.world.db, abortFencedTurns: () => undefined, shellProcessController: () => undefined, now: () => env.world.tick() }, nimbling.agentSpawnId, { kind: "user" }, (spawn) => spawnStoppableFromPage(spawn));
		expect(result).toMatchObject({ status: "stopped" });
		expect(noticeText(env.world, env.captainTurn)[0]).toContain("was stopped before it finished by the user");
	});
});
