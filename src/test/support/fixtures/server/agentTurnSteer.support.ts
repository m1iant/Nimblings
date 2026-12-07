import { expect } from "vitest";
import { postTurnSteerRoute, postQueueGuideRoute } from "../../../../server/conversations/steerCommandHandlers";
import { getQueuePageRoute } from "../../../../server/conversations/queuePages";
import { readTurnSteersSync } from "../../../../storage/conversations/turnSteerState";
import { teammateDefinition } from "../execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest, type KeepWorldOptions } from "./asyncKeepWorld.support";

export const STEER_TEAMMATE = "reviewer";
export const steerTeammate = (maxTurns = 20) => ({ ...teammateDefinition(STEER_TEAMMATE, "Review the task."), maxTurns });
export const teammateOwner = (world: AsyncKeepWorld) => world.teammates.get(STEER_TEAMMATE)!;
export function teammateQueue(world: AsyncKeepWorld, conversationId = teammateOwner(world).conversationId) {
	const result = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${conversationId}` });
	if (result.body.status !== "ok") throw new Error(JSON.stringify(result));
	return result.body;
}
export function guideTeammate(world: AsyncKeepWorld, call: KeepRequest, text: string, clientId = world.ids.next("guide")) {
	const response = postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: call.request.provenance.conversation_id! }, {
		client_command_id: clientId, payload: { expected_turn_id: call.turnId!, message_text: text,
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
	expect(response.body.status, JSON.stringify(response)).toBe("accepted");
	const row = readTurnSteersSync(world.db, call.turnId!).find(row => row.steer_command_id === (response.body as { command_id?: string }).command_id);
	if (!row) throw new Error("No accepted Guide");
	return row;
}
export function guideQueuedTeammate(world: AsyncKeepWorld, commandId: string, turnId: string) {
	const command = world.db.sqlite.prepare("SELECT input_item_id FROM commands WHERE command_id=?").get(commandId) as { input_item_id: string };
	return postQueueGuideRoute(world.context, { sessionId: world.context.sessionId }, {
		client_command_id: world.ids.next("queue-guide"), payload: { queue_scope: `conversation:${teammateOwner(world).conversationId}`,
			target_command_id: commandId, expected_input_item_id: command.input_item_id, expected_turn_id: turnId,
			expected_snapshot_event_seq: teammateQueue(world).snapshot_event_seq,
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}
export async function withRunningSteerTeammate(
	tag: string,
	run: (world: AsyncKeepWorld, first: KeepRequest, release: () => void) => Promise<void>,
	options: Partial<KeepWorldOptions> = {},
) {
	await withAsyncKeepWorld({ tag, teammates: [steerTeammate()], script: call => ({ text: `ANSWER-${call.turnRequest}` }), ...options }, async world => {
		const held = world.model.holdRequest(call => call.actorId === teammateOwner(world).actorId);
		try {
			await world.sendTeammate(STEER_TEAMMATE, "ORIGINAL TEAMMATE TASK");
			const first = await held.entered;
			await run(world, first, held.release);
		} finally { held.release(); }
	});
}
