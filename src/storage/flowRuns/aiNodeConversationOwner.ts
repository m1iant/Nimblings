import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	readFlowRunContinuationSourceSync,
} from "./flowContinuationSource";
import {
	createActorConversationInTx,
	readTeammateOwnerInTx,
} from "../agents/actorWriter";
import {
	createDefaultAINodeConversationInTx,
} from "../conversations/conversationWriter";

/**
 * The Conversation and Actor an AINode's Turn runs as: the Teammate's
 * Session Conversation when bound, otherwise the node's anonymous Conversation.
 * With conversation_scope "run" (the default) that Conversation is kept across
 * loop visits, Guard repairs and continued Runs, created on first use; with
 * "visit" each NodeRun gets its own, found again only by that NodeRun.
 */
export function resolveAINodeOwnerInTx(
	tx: StorageTransaction,
	input: {
		flow_run_id: string;
		graph_node_id: string;
		/** The visit the Turn belongs to; required for conversation_scope "visit". */
		node_run_id?: string;
		teammate_id?: string;
		parent_actor_id?: string;
		actor_id?: string;
		conversation_id?: string;
		created_at: string;
	},
): {
	teammateOwner?: { actor_id: string; conversation_id: string };
	actorOwner?: { actor_id: string; conversation_id: string };
	conversationId: string;
} {
	const at = input.created_at;
	// A Teammate owns exactly one Conversation per Session: every node visit,
	// spawned task and direct chat appends Turns to it.
	const existingTeammate = input.teammate_id ? readTeammateOwnerInTx(tx, input.teammate_id) : undefined;
	const teammateOwner = input.teammate_id
		? existingTeammate ?? createActorConversationInTx(tx, {
				actor_id: input.actor_id,
				actor_kind: "teammate",
				teammate_id: input.teammate_id,
				conversation_id: input.conversation_id,
				created_at: at,
			})
		: undefined;
	// Without a Teammate the node runs as an anonymous Agent. Scope "run": the
	// first visit in the Run creates the owner, later visits (loops, Guard
	// retries) continue the same Conversation, and a continued Run keeps the
	// Conversation the node had in the Run it continues. Scope "visit": the
	// owner belongs to this NodeRun alone; nothing is looked up across visits.
	const scope = teammateOwner ? "run" : readAINodeConversationScopeInTx(tx, input.flow_run_id, input.graph_node_id);
	if (scope === "visit" && !input.node_run_id)
		throw new Error(`ainode_visit_owner_requires_node_run: ${input.graph_node_id}`);
	const visitNodeRunId = scope === "visit" ? input.node_run_id : undefined;
	const existingNodeOwner = teammateOwner
		? undefined
		: visitNodeRunId
			? readVisitNodeOwnerInTx(tx, visitNodeRunId)
			: readNodeOwnerInRunLineageInTx(tx, input.flow_run_id, input.graph_node_id);
	const ordinaryOwner = !teammateOwner && !existingNodeOwner && input.parent_actor_id
		? createActorConversationInTx(tx, {
			actor_id: input.actor_id,
			actor_kind: "ordinary",
			parent_actor_id: input.parent_actor_id,
			conversation_id: input.conversation_id,
			created_at: at,
		})
		: undefined;
	const defaultOwner = teammateOwner || existingNodeOwner || ordinaryOwner
		? undefined
		: createDefaultAINodeConversationInTx(tx, {
				conversation_id: input.conversation_id,
				created_at: at,
			});
	if (!teammateOwner && !existingNodeOwner) {
		const created = ordinaryOwner ?? defaultOwner;
		if (!created) throw new Error("AINode Conversation owner is missing.");
		tx.sqlite
			.prepare("INSERT INTO ai_node_owners (flow_run_id, graph_node_id, node_run_id, actor_id, conversation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(input.flow_run_id, input.graph_node_id, visitNodeRunId ?? null, ordinaryOwner?.actor_id ?? null, created.conversation_id, at);
	}
	const actorOwner = teammateOwner
		?? (existingNodeOwner?.actor_id ? { actor_id: existingNodeOwner.actor_id, conversation_id: existingNodeOwner.conversation_id } : undefined)
		?? ordinaryOwner;
	const conversationId = teammateOwner?.conversation_id ?? existingNodeOwner?.conversation_id ?? ordinaryOwner?.conversation_id ?? defaultOwner?.conversation_id;
	if (!conversationId)
		throw new Error("AINode Conversation owner is missing.");
	return { teammateOwner: teammateOwner, actorOwner, conversationId };
}

/** The AINode's config.conversation_scope in this Run's Graph; "run" when absent. */
export function readAINodeConversationScopeInTx(
	tx: StorageReader,
	flowRunId: string,
	graphNodeId: string,
): "run" | "visit" {
	const row = tx.sqlite
		.prepare(`
			SELECT json_extract(graph_node.value, '$.config.conversation_scope') AS scope
			FROM flow_runs flow JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			JOIN json_each(snapshot.graph_json, '$.graph.nodes') graph_node
			  ON json_extract(graph_node.value, '$.graph_node_id')=?
			WHERE flow.flow_run_id=? AND json_extract(graph_node.value, '$.kind')='AINode'
		`)
		.get(graphNodeId, flowRunId) as { scope: string | null } | undefined;
	return row?.scope === "visit" ? "visit" : "run";
}

function readVisitNodeOwnerInTx(
	tx: StorageReader,
	nodeRunId: string,
): { actor_id: string | null; conversation_id: string } | undefined {
	return (tx.sqlite
		.prepare("SELECT actor_id, conversation_id FROM ai_node_owners WHERE node_run_id=?")
		.get(nodeRunId) as { actor_id: string | null; conversation_id: string } | null | undefined) ?? undefined;
}

/** The Run-scoped owner of the node in this Run or the nearest Run it continues; visit owners are never reused. */
function readNodeOwnerInRunLineageInTx(
	tx: StorageReader,
	flowRunId: string,
	graphNodeId: string,
): { actor_id: string | null; conversation_id: string } | undefined {
	for (let current: string | undefined = flowRunId; current; current = readFlowRunContinuationSourceSync(tx, current)?.parent_flow_run_id) {
		const owner = tx.sqlite
			.prepare("SELECT actor_id, conversation_id FROM ai_node_owners WHERE flow_run_id=? AND graph_node_id=? AND node_run_id IS NULL")
			.get(current, graphNodeId) as { actor_id: string | null; conversation_id: string } | undefined;
		if (owner) return owner;
	}
	return undefined;
}
