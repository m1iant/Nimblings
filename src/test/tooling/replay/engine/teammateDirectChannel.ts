import type { SessionDbHandle } from "../../../../storage";
import type { LoadedScenarioInput } from "./scenarioInput";
import type { TeammateDirectScenarioChannel } from "./scenarioAsyncContracts";
import { resolveScenarioToolInvocation } from "./modelCallChannelResolver";

export type ScenarioConversationOwner = Readonly<{ teammate_id?: string; actor_id?: string; conversation_id?: string }>;

export function readTeammateDirectOwner(db: SessionDbHandle, scenario: LoadedScenarioInput, channel: TeammateDirectScenarioChannel): ScenarioConversationOwner {
	const invocation = resolveScenarioToolInvocation(db, scenario, channel.created_by);
	const result = invocation.result_json as { ok?: boolean; structured?: { teammate_id?: string } } | undefined;
	if (invocation.tool_id !== "tool:teammate.create" || invocation.operation_status !== "finished" || invocation.outcome !== "success" || result?.ok !== true || result.structured?.teammate_id !== channel.expected_teammate_id) {
		throw new Error("Direct Teammate channel requires its successful Captain teammate.create result.");
	}
	const owners = db.sqlite.prepare(`SELECT actor.actor_id, conversation.conversation_id FROM actors actor
		JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id
		WHERE actor.actor_kind='teammate' AND actor.teammate_id=? AND actor.lifecycle='active'`)
		.all(channel.expected_teammate_id) as { actor_id: string; conversation_id: string }[];
	if (owners.length > 1) throw new Error("Direct Teammate owner is ambiguous.");
	return { teammate_id: channel.expected_teammate_id, ...owners[0] };
}

export function teammateDirectTurns(db: SessionDbHandle, owner: ScenarioConversationOwner): readonly { turn_id: string; status: string }[] {
	if (!owner.conversation_id || !owner.actor_id) return [];
	return db.sqlite.prepare(`SELECT turn.turn_id, turn.status FROM turns turn
		WHERE turn.conversation_id=? AND turn.actor_id=? AND turn.node_run_id IS NULL
		AND NOT EXISTS(SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=turn.turn_id)
		ORDER BY turn.turn_ordinal, turn.turn_id`).all(owner.conversation_id, owner.actor_id) as { turn_id: string; status: string }[];
}
