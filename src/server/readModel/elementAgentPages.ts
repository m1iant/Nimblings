import { type RuntimeRef, uniqueRuntimeRefs } from "../../core";
import {
	type AgentActorRow,
	type AgentSpawnRow,
	type ConversationRow,
	type ConversationTurnRow,
	listAgentSpawns,
	listConversationTurns,
	readAgentActorSync,
} from "../../storage";
import { actorRuntimeRef, teammateRuntimeRef } from "../runtime/actorRuntimeRefs";
import { readTeammate } from "../settings/teammateCommands";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readConversationTurnPage } from "../conversations/conversationTurnPages";
import type {
	ActorElementPageDTO,
	ElementBreadcrumbDTO,
	ElementPageDTO,
} from "./elementContracts";
import { ROOT_ELEMENT_ID } from "./elementIds";
import {
	conversationBreadcrumb,
	conversationOwnerLabel,
	captainBreadcrumb,
	toElementPageDTO,
} from "./elementLinks";
import { currentModelSelection, readActorModelSelection } from "../settings/modelSelection";
import type { ModelSelectionDTO } from "../settings/modelSelectionContracts";
import { conversationRuntimeRef, conversationTurnRuntimeRef, sessionRuntimeRef } from "./readRuntimeRefs";
import { EPOCH_TIMESTAMP } from "./readTimestamps";

export async function readActorElementPage(
	context: AppServerContext,
	elementId: string,
	actorId: string,
): Promise<ElementPageDTO | null> {
	const row = await readAgentActorSync(context.db, actorId);
	if (!row) return null;
	const [turns, spawns] = await Promise.all([
		listConversationTurns(context.db, { actor_id: actorId }),
		listAgentSpawns(context.db, { child_actor_id: actorId }),
	]);
	const latestSpawn = spawns.at(-1);
	const currentTeammate =
		row.teammate_id && context.teammateRegistry
			? await readTeammate(context, { teammateId: row.teammate_id })
			: undefined;
	const profile = toActorProfileDTO(
		row,
		latestSpawn,
		currentTeammate?.status === "ok"
			? currentTeammate.teammate
			: currentTeammate?.status === "not_found"
				? null
				: undefined,
	);
	return actorElementPage(context, elementId, row, turns, profile, await readActorModelSelection(context, row));
}

export async function readCaptainPage(
	context: AppServerContext,
): Promise<ElementPageDTO> {
	const captainConversation = context.db.sqlite.prepare(`
		SELECT conversation.conversation_id FROM conversations conversation
		JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
		WHERE actor.actor_kind='captain'
		ORDER BY conversation.created_at DESC, conversation.conversation_id DESC LIMIT 1
	`).get() as { conversation_id: string } | undefined;
	if (captainConversation) {
		return captainElementPage(context, captainConversation.conversation_id);
	}

	return captainElementPage(context);
}

function captainElementPage(context: AppServerContext, conversationId?: string): ElementPageDTO {
	return toElementPageDTO(context, {
		element_id: ROOT_ELEMENT_ID,
		page_kind: "captain_agent",
		title: "Captain Agent",
		page_status: "ready",
		target_ref: sessionRuntimeRef(context.sessionId),
		breadcrumbs: [],
		body: {
			kind: "captain_agent",
			...(conversationId ? { conversation_id: conversationId } : {}),
			model_selection: currentModelSelection(context, "captain"),
			session_id: context.sessionId,
			summary: "Captain Agent session page.",
		},
		related_refs: [],
		actions: [],
		updated_at: EPOCH_TIMESTAMP,
	});
}

export function conversationElementPage(
	context: AppServerContext,
	elementId: string,
	conversation: ConversationRow,
	breadcrumbs: ElementBreadcrumbDTO[] = [captainBreadcrumb(context)],
): ElementPageDTO {
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "conversation",
		title: conversation.title,
		subtitle: conversationOwnerLabel(conversation.owner),
		page_status: conversation.closed_at ? "closed" : "open",
		target_ref: conversationRuntimeRef(context.sessionId, conversation.conversation_id),
		breadcrumbs,
		body: {
			kind: "conversation_reference",
			session_id: context.sessionId,
			conversation_id: conversation.conversation_id,
			conversation_status: conversation.closed_at ? "closed" : "open",
		},
		related_refs: [],
		actions: [],
		updated_at: conversation.closed_at ?? conversation.created_at,
	});
}

export function teammateElementPage(
	context: AppServerContext,
	elementId: string,
	body: Awaited<ReturnType<typeof readTeammate>> & { status: "ok" },
): ElementPageDTO {
	const targetRef = teammateRuntimeRef(context, body.teammate.teammate_id);
	const runtimeActor = body.teammate.runtime_actor;
	const primaryConversationId = runtimeActor?.primary_conversation_id;
	const activeTurn =
		body.teammate.participation.active_turn_count > 0
			? body.teammate.participation.last_turn
			: undefined;
	const activeTurnConversationId =
		runtimeActor?.active_turn_id && primaryConversationId
			? primaryConversationId
			: activeTurn?.conversation_id;
	const activeTurnId = runtimeActor?.active_turn_id ?? activeTurn?.turn_id;
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "teammate",
		title: body.teammate.name,
		subtitle: body.teammate.teammate_id,
		page_status: body.teammate.runtime_actor?.lifecycle ?? "ready",
		target_ref: targetRef,
		breadcrumbs: [captainBreadcrumb(context)],
		body,
		related_refs: uniqueRuntimeRefs([
			runtimeActor?.actor_id
				? actorRuntimeRef(context, runtimeActor.actor_id)
				: undefined,
			primaryConversationId
				? conversationRuntimeRef(context.sessionId, primaryConversationId)
				: undefined,
			activeTurnConversationId && activeTurnId
				? conversationTurnRuntimeRef(context.sessionId, activeTurnConversationId, activeTurnId)
				: undefined,
		]),
		actions: [],
		updated_at: body.teammate.runtime_actor?.updated_at ?? EPOCH_TIMESTAMP,
	});
}

function actorElementPage(
	context: AppServerContext,
	elementId: string,
	row: AgentActorRow,
	turns: ConversationTurnRow[],
	profile: ActorElementPageDTO["actor"]["profile"],
	modelSelection: ModelSelectionDTO,
): ElementPageDTO {
	const targetRef = actorRuntimeRef(context, row.actor_id);
	const relatedRefs = actorRelatedRefs(context, row, turns);
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "actor",
		title: profile.display_name ?? "Task conversation",
		subtitle: row.actor_kind,
		page_status: row.lifecycle,
		target_ref: targetRef,
		breadcrumbs: [captainBreadcrumb(context)],
		body: {
			kind: "actor",
			session_id: context.sessionId,
			actor: { ...toActorElementSummaryDTO(row, profile), model_selection: modelSelection },
			related_refs: relatedRefs,
		},
		related_refs: relatedRefs,
		actions: [],
		updated_at: row.updated_at,
	});
}

export function conversationTurnElementPage(
	context: AppServerContext,
	elementId: string,
	body: Awaited<ReturnType<typeof readConversationTurnPage>> & { status: "ok" },
): ElementPageDTO {
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "conversation_turn",
		title: body.title,
		subtitle: conversationOwnerLabel(body.turn.actor),
		page_status: body.turn_status,
		target_ref: body.target_ref,
		breadcrumbs: [
			captainBreadcrumb(context),
			conversationBreadcrumb(context, body.conversation_id),
		],
		body,
		related_refs: body.related_refs,
		actions: [],
		updated_at:
			body.turn.terminal_at ??
			body.turn.items.at(-1)?.created_at ??
			body.turn.started_at ??
			body.turn.created_at,
	});
}

function actorRelatedRefs(
	context: AppServerContext,
	row: AgentActorRow,
	turns: ConversationTurnRow[],
): RuntimeRef[] {
	const turn = selectActorRelatedTurn(row, turns);
	return uniqueRuntimeRefs([
		row.parent_actor_id
			? actorRuntimeRef(context, row.parent_actor_id)
			: undefined,
		row.teammate_id
			? teammateRuntimeRef(context, row.teammate_id)
			: undefined,
		row.primary_conversation_id
			? conversationRuntimeRef(context.sessionId, row.primary_conversation_id)
			: undefined,
		turn
			? conversationTurnRuntimeRef(context.sessionId, turn.conversation_id, turn.turn_id)
			: undefined,
	]);
}

function selectActorRelatedTurn(
	row: AgentActorRow,
	turns: ConversationTurnRow[],
): ConversationTurnRow | undefined {
	if (row.active_turn_id) {
		const activeTurn = turns.find(
			(turn) => turn.turn_id === row.active_turn_id,
		);
		if (activeTurn) return activeTurn;
	}
	return [...turns].sort(
		(left, right) =>
			right.turn_ordinal - left.turn_ordinal ||
			left.turn_id.localeCompare(right.turn_id),
	)[0];
}

function toActorElementSummaryDTO(
	row: AgentActorRow,
	profile: ActorElementPageDTO["actor"]["profile"],
): ActorElementPageDTO["actor"] {
	return {
		actor_id: row.actor_id,
		actor_kind: row.actor_kind,
		parent_actor_id: row.parent_actor_id,
		primary_conversation_id: row.primary_conversation_id,
		teammate_id: row.teammate_id,
		depth: row.depth,
		child_count: row.child_count,
		lifecycle: row.lifecycle,
		active_turn_id: row.active_turn_id,
		active_node_run_id: row.active_node_run_id,
		created_at: row.created_at,
		updated_at: row.updated_at,
		archived_at: row.archived_at,
		profile,
	};
}

function toActorProfileDTO(
	row: AgentActorRow,
	spawn: AgentSpawnRow | undefined,
	currentTeammate:
		| {
				name: string;
				description: string;
				prompt: string;
				definition_hash: string;
		  }
		| null
		| undefined,
): ActorElementPageDTO["actor"]["profile"] {
	const instructionSummary = boundedProfileText(
		currentTeammate?.description ||
			currentTeammate?.prompt ||
			spawn?.spawn_instruction,
	);
	const teammateStatus = row.teammate_id
		? currentTeammate === undefined
			? "unavailable"
			: currentTeammate === null
				? "missing"
				: "current"
		: "not_applicable";
	return {
		display_name: currentTeammate?.name,
		name_unavailable_reason: currentTeammate
			? undefined
			: "No current Teammate name is available for this Agent.",
		identity: row.actor_kind,
		teammate_status: teammateStatus,
		instruction_summary: instructionSummary,
		instruction_unavailable_reason: instructionSummary
			? undefined
			: "No current Teammate or normalized spawn instruction is available.",
		capability_summary: [],
		capability_unavailable_reason:
			"Effective capability policy is reconstructed at execution time and is not retained as historical AgentSpawn evidence.",
		provenance: spawn
			? {
					parent_actor_id: spawn.parent_actor_id,
				}
			: undefined,
	};
}

function boundedProfileText(value: string | undefined): string | undefined {
	const normalized = value?.trim();
	if (!normalized) return undefined;
	return normalized.length <= 480
		? normalized
		: `${normalized.slice(0, 477).trimEnd()}...`;
}
