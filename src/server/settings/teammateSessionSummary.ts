import type {
	ActorRow,
	ConversationRow,
	ConversationTurnRow,
	SessionDbHandle,
} from "../../storage";
import {
	listActorsSync,
	listConversationTurnsSync,
	listConversationsSync,
} from "../../storage";
import type {
	TeammateDetailDTO,
	TeammateParticipationTurnDTO,
	TeammateRuntimeActorDTO,
} from "./teammateRouteContracts";

const ACTIVE_TURN_STATUSES = new Set<ConversationTurnRow["status"]>([
	"queued",
	"running",
	"pausing",
	"waiting_input",
	"waiting_agent",
	"waiting_tool",
	"paused",
]);

type TeammateRuntimeSummary = Pick<
	TeammateDetailDTO,
	"runtime_actor" | "participation"
>;

export async function readTeammateSessionSummary(
	db: SessionDbHandle,
	teammateId: string,
): Promise<TeammateRuntimeSummary> {
	return db.transaction((tx) => {
		const actors = listActorsSync(tx, {
			actor_kind: "teammate",
			teammate_id: teammateId,
		});
		if (actors.length === 0) return emptyTeammateRuntimeSummary();

		const actorIds = new Set(actors.map((actor) => actor.actor_id));
		const conversations = listConversationsSync(tx).filter(
			(conversation) =>
				conversation.owner_actor_id !== undefined &&
				actorIds.has(conversation.owner_actor_id),
		);
		const turns = listConversationTurnsSync(tx).filter(
			(turn) => turn.actor_id !== undefined && actorIds.has(turn.actor_id),
		);
		const selectedActor = selectCurrentTeammateActor(actors, turns);
		const conversationByActorId = new Map(
			conversations.flatMap((conversation) =>
				conversation.owner_actor_id
					? [[conversation.owner_actor_id, conversation] as const]
					: [],
			),
		);
		const activeTurn = latestTurn(
			turns.filter(
				(turn) =>
					turn.actor_id === selectedActor.actor_id &&
					isActiveTurnStatus(turn.status),
			),
		);

		return {
			runtime_actor: teammateRuntimeActorToDTO(
				selectedActor,
				conversationByActorId.get(selectedActor.actor_id),
				activeTurn,
			),
			participation: buildParticipationSummary(actors, conversations, turns),
		};
	});
}

function emptyTeammateRuntimeSummary(): TeammateRuntimeSummary {
	return {
		participation: {
			actor_count: 0,
			conversation_count: 0,
			open_conversation_count: 0,
			turn_count: 0,
			active_turn_count: 0,
		},
	};
}

function selectCurrentTeammateActor(
	actors: readonly ActorRow[],
	turns: readonly ConversationTurnRow[] = [],
): ActorRow {
	if (actors.length === 0) {
		throw new Error("Teammate runtime selection requires at least one Actor.");
	}
	const activeTurnByActorId = new Map<string, ConversationTurnRow>();
	const latestTurnByActorId = new Map<string, ConversationTurnRow>();
	for (const turn of turns) {
		if (!turn.actor_id) continue;
		const latest = latestTurnByActorId.get(turn.actor_id);
		if (!latest || compareTurnsNewestFirst(turn, latest) < 0) {
			latestTurnByActorId.set(turn.actor_id, turn);
		}
		if (!isActiveTurnStatus(turn.status)) continue;
		const current = activeTurnByActorId.get(turn.actor_id);
		if (!current || compareTurnsNewestFirst(turn, current) < 0) {
			activeTurnByActorId.set(turn.actor_id, turn);
		}
	}
	return [...actors].sort((left, right) => {
		const leftActive = activeTurnByActorId.get(left.actor_id);
		const rightActive = activeTurnByActorId.get(right.actor_id);
		if (leftActive && rightActive) {
			const turnOrder = compareTurnsNewestFirst(leftActive, rightActive);
			if (turnOrder !== 0) return turnOrder;
		} else if (leftActive) return -1;
		else if (rightActive) return 1;

		// Reused spawned Actors retain their creation time, so actual Turn
		// participation selects the latest conversation after execution settles.
		const leftLatest = latestTurnByActorId.get(left.actor_id);
		const rightLatest = latestTurnByActorId.get(right.actor_id);
		if (leftLatest && rightLatest) {
			const turnOrder = compareTurnsNewestFirst(leftLatest, rightLatest);
			if (turnOrder !== 0) return turnOrder;
		} else if (leftLatest) return -1;
		else if (rightLatest) return 1;

		return (
			actorLifecycleRank(left.lifecycle) -
				actorLifecycleRank(right.lifecycle) ||
			right.updated_at.localeCompare(left.updated_at) ||
			right.created_at.localeCompare(left.created_at) ||
			left.actor_id.localeCompare(right.actor_id)
		);
	})[0] as ActorRow;
}

function teammateRuntimeActorToDTO(
	actor: ActorRow,
	conversation: ConversationRow | undefined,
	activeTurn: ConversationTurnRow | undefined,
): TeammateRuntimeActorDTO {
	return {
		actor_id: actor.actor_id,
		actor_kind: "teammate",
		...(conversation
			? { primary_conversation_id: conversation.conversation_id }
			: {}),
		lifecycle: actor.lifecycle,
		...(activeTurn
			? {
					active_turn_id: activeTurn.turn_id,
					...(activeTurn.node_run_id
						? { active_node_run_id: activeTurn.node_run_id }
						: {}),
				}
			: {}),
		created_at: actor.created_at,
		updated_at: actor.updated_at,
	};
}

function buildParticipationSummary(
	actors: readonly ActorRow[],
	conversations: readonly ConversationRow[],
	turns: readonly ConversationTurnRow[],
): TeammateDetailDTO["participation"] {
	const lastTurn = latestTurn(turns);
	return {
		actor_count: actors.length,
		conversation_count: conversations.length,
		open_conversation_count: conversations.filter(
			(conversation) => !conversation.closed_at,
		).length,
		turn_count: turns.length,
		active_turn_count: turns.filter((turn) => isActiveTurnStatus(turn.status))
			.length,
		...(lastTurn
			? { last_turn: teammateParticipationTurnToDTO(lastTurn) }
			: {}),
	};
}

function isActiveTurnStatus(status: ConversationTurnRow["status"]): boolean {
	return ACTIVE_TURN_STATUSES.has(status);
}

function latestTurn(
	turns: readonly ConversationTurnRow[],
): ConversationTurnRow | undefined {
	return [...turns].sort(compareTurnsNewestFirst)[0];
}

function compareTurnsNewestFirst(
	left: ConversationTurnRow,
	right: ConversationTurnRow,
): number {
	return (
		right.created_at.localeCompare(left.created_at) ||
		right.turn_ordinal - left.turn_ordinal ||
		left.conversation_id.localeCompare(right.conversation_id) ||
		left.turn_id.localeCompare(right.turn_id)
	);
}

function actorLifecycleRank(lifecycle: ActorRow["lifecycle"]): number {
	if (lifecycle === "active") return 0;
	if (lifecycle === "closed") return 1;
	return 2;
}

function teammateParticipationTurnToDTO(
	turn: ConversationTurnRow,
): TeammateParticipationTurnDTO {
	return {
		turn_id: turn.turn_id,
		conversation_id: turn.conversation_id,
		status: turn.status,
		node_run_id: turn.node_run_id,
		turn_ordinal: turn.turn_ordinal,
		created_at: turn.created_at,
		started_at: turn.started_at,
		terminal_at: turn.terminal_at,
	};
}
