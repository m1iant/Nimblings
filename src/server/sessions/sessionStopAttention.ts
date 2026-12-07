import { listSessionStopActionsSync, type SessionStopActionDto, type SessionStopKind } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { hostFacts, withKillCleanupState } from "./sessionStopCommands";

/**
 * What a Session-wide Stop or Kill still asks of the person: a Kill that is running
 * or has something unresolved, a queue a Stop or Kill still holds, a summary that was sent three times and never read. It is read from
 * every stored action, not from the newest ten the Session page lists as history, so an old unresolved Kill or an old held queue does
 * not vanish behind newer actions.
 */
export type SessionStopAttentionDTO = {
	/** Every Kill whose cleanup is running or has an unresolved step, newest first. */
	kills: SessionStopActionDto[];
	/** Each queue a Stop or Kill still holds, once. */
	held_queue_scopes: string[];
	/** Summaries whose three carriers were never read, with the conversation they were meant for. */
	exhausted_summaries: Array<{ stop_action_id: string; kind: SessionStopKind; conversation_id: string }>;
};

/** `actions` are newest first, as the storage lists them. */
export function sessionStopAttention(actions: readonly SessionStopActionDto[]): SessionStopAttentionDTO {
	const kills = actions.filter((action) => action.kind === "kill" && (action.phase === "recorded" || action.resolution.unresolved > 0));
	const heldQueueScopes: string[] = [];
	for (const action of actions)
		for (const queue of action.held_queues)
			if (queue.hold_in_effect && queue.queue_held_now && !heldQueueScopes.includes(queue.queue_scope)) heldQueueScopes.push(queue.queue_scope);
	const exhaustedSummaries = actions.flatMap((action) =>
		action.receivers.filter((receiver) => receiver.summary === "exhausted").map((receiver) => ({ stop_action_id: action.stop_action_id, kind: action.kind, conversation_id: receiver.conversation_id })),
	);
	return { kills, held_queue_scopes: heldQueueScopes, exhausted_summaries: exhaustedSummaries };
}

export function readSessionStopAttention(context: AppServerContext): SessionStopAttentionDTO {
	return sessionStopAttention(withKillCleanupState(context, listSessionStopActionsSync(context.db, hostFacts(context))));
}
