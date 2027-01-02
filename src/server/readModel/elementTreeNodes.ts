import { type RuntimeRef, uniqueRuntimeRefs } from "../../core";
import type {
	ActorRow,
	ConversationRow,
	ConversationTurnRow,
	FlowRunRow,
	GraphRow,
	GraphVersionRow,
} from "../../storage";
import { teammateRuntimeRef } from "../runtime/actorRuntimeRefs";
import { listTeammates } from "../settings/teammateCommands";
import type { TeammateSummaryDTO } from "../settings/teammateRouteContracts";
import { readTeammateSessionSummary } from "../settings/teammateSessionSummary";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { ElementTreeNodeDTO } from "./elementContracts";
import {
	actorElementId,
	teammateElementId,
	conversationElementId,
	conversationTurnElementId,
	flowRunElementId,
	graphElementId,
	ROOT_ELEMENT_ID,
} from "./elementIds";
import { conversationOwnerLabel, pageRef } from "./elementLinks";
import { conversationRoomDTO } from "../flowRuns/flowRunPresentation";
import { currentModelSelection, readConversationModelSelection, withConversationModelSelection } from "../settings/modelSelection";
import type { ModelSelectionDTO } from "../settings/modelSelectionContracts";
import {
	conversationRuntimeRef,
	conversationTurnRuntimeRef,
	flowRunRuntimeRef,
	graphVersionRuntimeRef,
	sessionRuntimeRef,
} from "./readRuntimeRefs";

/**
 * The status a navigation marker shows for a Turn. Terminal statuses stay visible
 * (completed, failed, interrupted, cancelled) instead of collapsing to idle. A Turn
 * waiting on a tool is "waiting_agent" when that tool is agent.spawn and
 * "waiting_graph" when it is graph.run; waiting on any other tool is the Turn's own
 * work and shows as running.
 */
export function readTurnMarkerStatus(context: AppServerContext, turn: { turn_id: string; status: string }): string {
	// A Turn that has started and goes back to queued between steps is still running.
	if (turn.status === "queued") {
		const started = context.db.sqlite.prepare("SELECT started_at FROM turns WHERE turn_id=?").get(turn.turn_id) as { started_at: string | null } | null;
		return started?.started_at ? "running" : "queued";
	}
	if (turn.status !== "waiting_tool") return turn.status;
	const rows = context.db.sqlite.prepare(`SELECT tool.tool_id FROM tool_invocations tool
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		WHERE (call.turn_id=? OR tool.direct_turn_id=?) AND operation.operation_status IN ('starting','running')`).all(turn.turn_id, turn.turn_id) as { tool_id: string }[];
	if (rows.some((row) => row.tool_id === "tool:agent.spawn")) return "waiting_agent";
	if (rows.some((row) => row.tool_id === "tool:graph.run")) return "waiting_graph";
	return "running";
}

export async function readTeammateElementTreeNodes(
	context: AppServerContext,
): Promise<ElementTreeNodeDTO[]> {
	if (!context.teammateRegistry) return [];
	const teammates = await listTeammates(context);
	return Promise.all(teammates.teammates.map(async (teammate) => {
		const node = teammateTreeNode(context, teammate);
		const runtime = await readTeammateSessionSummary(context.db, teammate.teammate_id);
		const conversationId = runtime.runtime_actor?.primary_conversation_id;
		if (conversationId) node.model_selection = await readConversationModelSelection(context, conversationId);
		const lastTurn = conversationId ? context.db.sqlite.prepare(
			"SELECT turn_id, status FROM turns WHERE conversation_id=? ORDER BY turn_ordinal DESC LIMIT 1",
		).get(conversationId) as { turn_id: string; status: string } | undefined : undefined;
		node.status = runtime.runtime_actor?.lifecycle === "active"
			? lastTurn ? readTurnMarkerStatus(context, lastTurn) : "idle"
			: runtime.runtime_actor?.lifecycle ?? "ready";
		// Inside a node's room the Teammate shows the node; a node waiting for the user shows as such.
		const room = conversationId ? conversationRoomDTO(context, conversationId) : undefined;
		if (room) {
			node.room = room;
			if (room.state !== "working") node.status = room.state === "interrupting" ? "waiting_tool" : "waiting_input";
		}
		// The latest Turn identifies "the result the user has or has not looked at".
		if (conversationId) node.related_refs = [lastTurn ? conversationTurnRuntimeRef(context.sessionId, conversationId, lastTurn.turn_id) : conversationRuntimeRef(context.sessionId, conversationId)];
		return node;
	}));
}

export function captainTreeNode(
	context: AppServerContext,
	captainConversation: ConversationRow | undefined,
	turns: readonly ConversationTurnRow[],
): ElementTreeNodeDTO {
	const latestTurn = captainConversation ? turns.filter((turn) => turn.conversation_id === captainConversation.conversation_id).sort((a, b) => b.turn_ordinal - a.turn_ordinal)[0] : undefined;
	const activeStatus = latestTurn ? readTurnMarkerStatus(context, latestTurn) : "idle";
	const targetRef = captainConversation
		? conversationRuntimeRef(context.sessionId, captainConversation.conversation_id)
		: sessionRuntimeRef(context.sessionId);
	return {
		element_id: ROOT_ELEMENT_ID,
		kind: "captain_agent",
		label: "Captain Agent",
		model_selection: captainConversation
			? withConversationModelSelection(context.db.session.db_path, context.sessionId, captainConversation.conversation_id, currentModelSelection(context, "captain"), !captainConversation.closed_at)
			: currentModelSelection(context, "captain"),
		status: captainConversation
			? captainConversation.closed_at
				? "closed"
				: activeStatus
			: "ready",
		target_ref: targetRef,
		page_ref: pageRef(
			ROOT_ELEMENT_ID,
			captainConversation ? "conversation" : "captain_agent",
			targetRef,
		),
		children: [],
		related_refs: captainConversation ? [sessionRuntimeRef(context.sessionId), ...(latestTurn ? [conversationTurnRuntimeRef(context.sessionId, captainConversation.conversation_id, latestTurn.turn_id)] : [])] : undefined,
	};
}

export function conversationTreeNode(
	context: AppServerContext,
	row: ConversationRow,
): ElementTreeNodeDTO {
	const elementId = conversationElementId(row.conversation_id);
	const targetRef = conversationRuntimeRef(context.sessionId, row.conversation_id);
	return {
		element_id: elementId,
		parent_element_id: ROOT_ELEMENT_ID,
		kind: "conversation",
		label: row.title,
		status: row.closed_at ? "closed" : "open",
		badge: { label: conversationOwnerLabel(row.owner), tone: "neutral" },
		target_ref: targetRef,
		page_ref: pageRef(elementId, "conversation", targetRef),
		children: [],
	};
}

function teammateTreeNode(
	context: AppServerContext,
	row: TeammateSummaryDTO,
): ElementTreeNodeDTO {
	const elementId = teammateElementId(row.teammate_id);
	const targetRef = teammateRuntimeRef(context, row.teammate_id);
	return {
		element_id: elementId,
		kind: "teammate",
		label: row.name,
		model_selection: row.model_selection,
		status: "ready",
		badge: { label: "teammate", tone: "neutral" },
		target_ref: targetRef,
		page_ref: pageRef(elementId, "teammate", targetRef),
		children: [],
	};
}

export function conversationTurnTreeNode(
	context: AppServerContext,
	row: ConversationTurnRow,
	parentElementId: string,
): ElementTreeNodeDTO {
	const elementId = conversationTurnElementId(row.conversation_id, row.turn_id);
	const targetRef = conversationTurnRuntimeRef(context.sessionId, row.conversation_id,
		row.turn_id,
	);
	return {
		element_id: elementId,
		parent_element_id: parentElementId,
		kind: "conversation_turn",
		label: `Turn ${row.turn_ordinal}`,
		status: row.status,
		badge: { label: conversationOwnerLabel(row.actor), tone: "neutral" },
		target_ref: targetRef,
		page_ref: pageRef(elementId, "conversation_turn", targetRef),
		children: [],
		related_refs: [conversationRuntimeRef(context.sessionId, row.conversation_id)],
	};
}

export function graphTreeNode(
	context: AppServerContext,
	graph: GraphRow,
	selected: GraphVersionRow,
): ElementTreeNodeDTO {
	const elementId = graphElementId(graph.graph_id);
	const targetRef: RuntimeRef = {
		kind: "graph",
		session_id: context.sessionId,
		graph_id: graph.graph_id,
	};
	return {
		element_id: elementId,
		parent_element_id: ROOT_ELEMENT_ID,
		kind: "graph",
		label: selected.name,
		status: "ready",
		target_ref: targetRef,
		page_ref: pageRef(elementId, "graph", targetRef),
		children: [],
		related_refs: [graphVersionRuntimeRef(context.sessionId, selected.graph_version_id)],
	};
}

export function flowRunTreeNode(
	context: AppServerContext,
	row: FlowRunRow,
): ElementTreeNodeDTO {
	const elementId = flowRunElementId(row.flow_run_id);
	const targetRef = flowRunRuntimeRef(context.sessionId, row.flow_run_id);
	return {
		element_id: elementId,
		parent_element_id: graphElementId(row.graph_id),
		kind: "flow_run",
		label: `FlowRun ${row.flow_run_id}`,
		status: row.status,
		target_ref: targetRef,
		page_ref: pageRef(elementId, "flow_run", targetRef),
		children: [],
		related_refs: uniqueRuntimeRefs([
			{ kind: "graph", session_id: context.sessionId, graph_id: row.graph_id },
			graphVersionRuntimeRef(context.sessionId, row.graph_version_id),
		]),
	};
}

export function selectCaptainConversation(
	conversations: ConversationRow[],
): ConversationRow | undefined {
	const candidates = conversations
		.filter(
			(row) => row.owner.kind === "actor" && row.owner.actor_kind === "captain",
		)
		.sort(
			(left, right) =>
				left.created_at.localeCompare(right.created_at) ||
				left.conversation_id.localeCompare(right.conversation_id),
		);
	return candidates[candidates.length - 1];
}

/** Project runtime ownership separately from reusable Teammate definitions. */
export function buildActorTreeNodes(input: {
	sessionId: string;
	root: ElementTreeNodeDTO;
	captainConversation?: ConversationRow;
	actors: readonly ActorRow[];
	conversations: readonly ConversationRow[];
	turns: readonly ConversationTurnRow[];
	teammates: readonly ElementTreeNodeDTO[];
	modelSelections?: ReadonlyMap<string, ModelSelectionDTO>;
	/** Nimblings created from the sidebar: listed as their own navigation entries, not under Captain. */
	sidebarNimblingActorIds?: ReadonlySet<string>;
	/** Maps a latest Turn to the status its marker shows (terminal statuses kept, waiting split by tool). */
	readTurnMarkerStatus?: (turn: ConversationTurnRow) => string;
}): {
	actorRoots: ElementTreeNodeDTO[];
	byActorId: Map<string, ElementTreeNodeDTO>;
} {
	const byActorId = new Map<string, ElementTreeNodeDTO>();
	// Normalized owner_actor_id is UNIQUE: reuse keeps this exact Actor/Conversation
	// pair; a later Teammate instance has a different Actor, independent of order.
	const conversationsByActor = new Map<string, ConversationRow>();
	for (const conversation of input.conversations) {
		if (conversation.owner.kind === "actor") {
			conversationsByActor.set(conversation.owner.actor_id, conversation);
		}
	}
	const latestTurns = new Map<string, ConversationTurnRow>();
	for (const turn of input.turns) {
		const current = latestTurns.get(turn.conversation_id);
		if (!current || turn.turn_ordinal > current.turn_ordinal) {
			latestTurns.set(turn.conversation_id, turn);
		}
	}
	const teammateNames = new Map(
		input.teammates.flatMap((node) =>
			node.target_ref.kind === "teammate"
				? [[node.target_ref.teammate_id, node.label] as const]
				: [],
		),
	);
	const captainOwner = input.captainConversation?.owner;
	if (captainOwner?.kind === "actor") {
		byActorId.set(captainOwner.actor_id, input.root);
	}
	for (const actor of input.actors) {
		if (actor.actor_kind === "captain") continue;
		const conversation = conversationsByActor.get(actor.actor_id);
		const turn = conversation && latestTurns.get(conversation.conversation_id);
		const elementId = actorElementId(actor.actor_id);
		const targetRef = {
			kind: "actor" as const,
			session_id: input.sessionId,
			actor_id: actor.actor_id,
		};
		const conversationRef = conversation && {
			kind: "conversation" as const,
			session_id: input.sessionId,
			conversation_id: conversation.conversation_id,
		};
		const sidebarNimbling = input.sidebarNimblingActorIds?.has(actor.actor_id) === true;
		byActorId.set(actor.actor_id, {
			element_id: elementId,
			kind: sidebarNimbling ? "nimbling" : "actor",
			model_selection: input.modelSelections?.get(actor.actor_id),
			label:
				conversation?.title ||
				(actor.teammate_id && teammateNames.get(actor.teammate_id)) ||
				(actor.actor_kind === "nimbling" ? "Nimbling" : "Agent"),
			status:
				actor.lifecycle === "active"
					? (turn ? (input.readTurnMarkerStatus?.(turn) ?? turn.status) : "idle")
					: actor.lifecycle,
			badge: actor.actor_kind === "ordinary" && turn?.node_run_id ? { label: "AINode", tone: "neutral" }
				: actor.actor_kind === "nimbling" ? { label: "Nimbling", tone: "neutral" } : actor.teammate_id
				? { label: "Teammate", tone: "neutral" } : undefined,
			target_ref: targetRef,
			page_ref: conversationRef
				? {
						element_id: conversationElementId(conversationRef.conversation_id),
						page_kind: "conversation",
						target_ref: conversationRef,
					}
				: { element_id: elementId, page_kind: "actor", target_ref: targetRef },
			related_refs: turn && conversation ? [{ kind: "conversation_turn", session_id: input.sessionId, conversation_id: conversation.conversation_id, turn_id: turn.turn_id }] : undefined,
			children: [],
		});
	}
	const actorRoots: ElementTreeNodeDTO[] = [];
	for (const actor of input.actors) {
		if (actor.actor_kind === "captain") continue;
		const node = byActorId.get(actor.actor_id);
		if (!node) continue;
		if (!actor.parent_actor_id || input.sidebarNimblingActorIds?.has(actor.actor_id)) {
			actorRoots.push(node);
			continue;
		}
		const parent = byActorId.get(actor.parent_actor_id);
		if (!parent) continue;
		node.parent_element_id = parent.element_id;
		parent.children?.push(node);
	}
	return { actorRoots, byActorId };
}
