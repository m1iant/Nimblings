import type { AINode, GraphNode, GraphDefinition } from "../../graph";
import {
	type ConversationRow,
	type ConversationTurnRow,
	listConversationTurnsSync,
	type NodeRunRow,
	readConversationSync,
	type SessionDbHandle,
	type StorageTransaction,
	type StorageReader,
} from "../../storage";
import type { NodeRunAINodeRuntimeDTO } from "./flowRunPageContracts";

type NodeRunOwnershipSelection = Pick<
	NodeRunRow,
	"node_run_id" | "flow_run_id" | "graph_node_id" | "attempt"
>;

export async function buildAINodeRuntimeByNodeRunId(
	db: SessionDbHandle,
	input: {
		graph: GraphDefinition;
		nodeRuns: NodeRunOwnershipSelection[];
		/** Teammate id → display name, for the occupant label of a node a Teammate is working in. */
		teammateNames?: ReadonlyMap<string, string>;
	},
): Promise<Map<string, NodeRunAINodeRuntimeDTO>> {
	const graphNodesById = exactGraphNodesById(input.graph);
	const seenNodeRunIds = new Set<string>();
	for (const row of input.nodeRuns) {
		if (seenNodeRunIds.has(row.node_run_id)) {
			throw ownershipError(row.node_run_id, "duplicate_selection");
		}
		seenNodeRunIds.add(row.node_run_id);
	}

	return db.transaction((tx) => {
		const result = new Map<string, NodeRunAINodeRuntimeDTO>();
		for (const incoming of input.nodeRuns) {
			const persisted = readNodeRunOwnership(tx, incoming.node_run_id);
			if (!persisted) {
				throw ownershipError(incoming.node_run_id, "node_run_missing");
			}
			assertIncomingNodeRun(incoming, persisted);
			const graphNode = graphNodesById.get(persisted.graph_node_id);
			if (!graphNode) {
				throw ownershipError(incoming.node_run_id, "graph_node_missing");
			}
			if (!isAINodeGraphNode(graphNode)) continue;

			const runtime = resolveRuntime(
				graphNode,
				readOwnershipSnapshot(tx, persisted),
				input.teammateNames,
			);
			if (runtime) result.set(persisted.node_run_id, runtime);
		}
		return result;
	});
}

type NodeRunOwnership = {
	node_run_id: string;
	flow_run_id: string;
	graph_node_id: string;
	attempt: number;
};

type AINodeOwnershipSnapshot = {
	nodeRun: NodeRunOwnership;
	turns: ConversationTurnRow[];
	conversation?: ConversationRow;
};

function readNodeRunOwnership(
	tx: StorageReader,
	nodeRunId: string,
): NodeRunOwnership | undefined {
	return tx.sqlite
		.prepare(`
			SELECT node_run_id, flow_run_id, graph_node_id, attempt
			FROM node_runs
			WHERE node_run_id=?
		`)
		.get(nodeRunId) as NodeRunOwnership | undefined;
}

function readOwnershipSnapshot(
	tx: StorageReader,
	nodeRun: NodeRunOwnership,
): AINodeOwnershipSnapshot {
	const turns = listConversationTurnsSync(tx, {
		node_run_id: nodeRun.node_run_id,
	});
	const conversationIds = new Set(turns.map((turn) => turn.conversation_id));
	if (conversationIds.size > 1) {
		throw ownershipError(nodeRun.node_run_id, "conversation_split");
	}
	const conversationId = turns[0]?.conversation_id;
	return {
		nodeRun,
		turns,
		...(conversationId
			? { conversation: readConversationSync(tx, conversationId) ?? undefined }
			: {}),
	};
}

function assertIncomingNodeRun(
	incoming: NodeRunOwnershipSelection,
	persisted: NodeRunOwnership,
): void {
	if (incoming.flow_run_id !== persisted.flow_run_id) {
		throw ownershipError(persisted.node_run_id, "flow_run_mismatch");
	}
	if (incoming.graph_node_id !== persisted.graph_node_id) {
		throw ownershipError(persisted.node_run_id, "graph_node_mismatch");
	}
	if (incoming.attempt !== persisted.attempt) {
		throw ownershipError(persisted.node_run_id, "attempt_mismatch");
	}
}

const OCCUPYING_TURN_STATUSES = new Set(["running", "pausing", "waiting_input", "waiting_agent", "waiting_tool"]);

function resolveRuntime(
	node: AINode,
	snapshot: AINodeOwnershipSnapshot,
	teammateNames?: ReadonlyMap<string, string>,
): NodeRunAINodeRuntimeDTO | undefined {
	if (snapshot.turns.length === 0) {
		return undefined;
	}
	if (!snapshot.conversation) {
		throw ownershipError(snapshot.nodeRun.node_run_id, "conversation_missing");
	}

	const currentTurn = latestNodeTurn(
		snapshot.nodeRun.node_run_id,
		snapshot.turns,
	);
	const actorId = exactGraphOwnerActorId(
		snapshot.nodeRun.node_run_id,
		node,
		snapshot.turns,
		snapshot.conversation,
	);
	const occupantTeammateId =
		currentTurn.execution_teammate_id && OCCUPYING_TURN_STATUSES.has(currentTurn.status)
			? currentTurn.execution_teammate_id
			: undefined;
	return {
		...(actorId ? { actor_id: actorId } : {}),
		conversation_id: snapshot.conversation.conversation_id,
		turn_id: currentTurn.turn_id,
		...(occupantTeammateId
			? {
					occupant_teammate_id: occupantTeammateId,
					occupant_name: teammateNames?.get(occupantTeammateId) ?? occupantTeammateId,
				}
			: {}),
	};
}

function latestNodeTurn(
	nodeRunId: string,
	turns: ConversationTurnRow[],
): ConversationTurnRow {
	const ordinals = new Set<number>();
	let current: ConversationTurnRow | undefined;
	for (const turn of turns) {
		if (turn.node_run_id !== nodeRunId) {
			throw ownershipError(nodeRunId, "turn_node_run_mismatch");
		}
		if (!Number.isSafeInteger(turn.turn_ordinal) || turn.turn_ordinal < 1) {
			throw ownershipError(nodeRunId, "turn_ordinal_invalid");
		}
		if (ordinals.has(turn.turn_ordinal)) {
			throw ownershipError(nodeRunId, "turn_ordinal_duplicate");
		}
		ordinals.add(turn.turn_ordinal);
		if (!current || turn.turn_ordinal > current.turn_ordinal) current = turn;
	}
	if (!current) throw ownershipError(nodeRunId, "turn_missing");
	return current;
}

function exactGraphOwnerActorId(
	nodeRunId: string,
	node: AINode,
	turns: ConversationTurnRow[],
	conversation: ConversationRow,
): string | undefined {
	if (!node.teammate_ref) {
		if (conversation.owner.kind === "actor" && conversation.owner.actor_kind === "ordinary") {
			const actorId = conversation.owner_actor_id;
			if (!actorId || conversation.owner.actor_id !== actorId) {
				throw ownershipError(nodeRunId, "ordinary_owner_mismatch");
			}
			for (const turn of turns) {
				if (turn.actor.kind !== "actor" || turn.actor.actor_kind !== "ordinary" ||
					turn.actor.actor_id !== actorId || turn.actor_id !== actorId ||
					turn.actor_discriminator || turn.execution_teammate_id) {
					throw ownershipError(nodeRunId, "ordinary_turn_mismatch");
				}
			}
			return actorId;
		}
		if (
			conversation.owner.kind !== "default_ai_node" ||
			conversation.owner_actor_id ||
			conversation.owner_discriminator !== "actor_default_ai_node"
		) {
			throw ownershipError(nodeRunId, "default_owner_mismatch");
		}
		for (const turn of turns) {
			if (
				turn.actor.kind !== "default_ai_node" ||
				turn.actor_id ||
				turn.actor_discriminator !== "actor_default_ai_node" ||
				turn.execution_teammate_id
			) {
				throw ownershipError(nodeRunId, "default_turn_mismatch");
			}
		}
		return undefined;
	}

	if (
		conversation.owner.kind !== "actor" ||
		conversation.owner.actor_kind !== "teammate" ||
		conversation.owner.teammate_id !== node.teammate_ref.teammateId
	) {
		throw ownershipError(nodeRunId, "teammate_owner_mismatch");
	}
	const actorId = conversation.owner_actor_id;
	if (!actorId || conversation.owner.actor_id !== actorId) {
		throw ownershipError(nodeRunId, "conversation_actor_mismatch");
	}
	for (const turn of turns) {
		if (
			turn.actor.kind !== "actor" ||
			turn.actor.actor_kind !== "teammate" ||
			turn.actor.actor_id !== actorId ||
			turn.actor.teammate_id !== node.teammate_ref.teammateId ||
			turn.actor_id !== actorId ||
			turn.actor_discriminator ||
			turn.execution_teammate_id !== node.teammate_ref.teammateId
		) {
			throw ownershipError(nodeRunId, "teammate_turn_mismatch");
		}
	}
	return actorId;
}

function exactGraphNodesById(graph: GraphDefinition): Map<string, GraphNode> {
	const result = new Map<string, GraphNode>();
	for (const node of graph.nodes) {
		if (result.has(node.graph_node_id)) {
			throw new Error(
				`ainode_runtime_owner_graph_node_duplicate: ${node.graph_node_id}`,
			);
		}
		result.set(node.graph_node_id, node);
	}
	return result;
}

function ownershipError(nodeRunId: string, reason: string): Error {
	return new Error(`ainode_runtime_owner_${reason}: ${nodeRunId}`);
}

function isAINodeGraphNode(node: GraphNode): node is AINode {
	return node.kind === "AINode";
}
