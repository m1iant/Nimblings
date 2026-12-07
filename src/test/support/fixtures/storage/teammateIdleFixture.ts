import { ensureCaptainActorConversation } from "../../../../storage";
import { openTempSessionDb } from "../../storage/tempSessionDbHooks";
import type { IdleWorld } from "./teammateIdleFacts";

export * from "./teammateIdleFacts";

/** `startIso` is the clock's zero; tests that must not depend on the real clock pass a far-future one (2030). */
export async function openIdleWorld(startIso = "2026-11-09T00:00:00.000Z"): Promise<IdleWorld> {
	const db = await openTempSessionDb();
	let second = 0;
	const world: IdleWorld = {
		db,
		tick: () => {
			second += 1;
			return new Date(Date.parse(startIso) + second * 1000).toISOString();
		},
	};
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: world.tick() });
	return world;
}
