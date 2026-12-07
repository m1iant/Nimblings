import { classifyTurnOwnerSync, listFlowRunNodeMetadataSync, readConversationTurnSync, type StorageReader } from "../../storage";

/** Resolve the immediate delegator from Turn ownership, never from policy ids. */
export function turnTaskSource(db: StorageReader, turnId: string, conversationId: string): string | undefined {
 return taskSourceForOwner(db, classifyTurnOwnerSync(db, turnId, conversationId));
}

function taskSourceForOwner(db: StorageReader, owner: ReturnType<typeof classifyTurnOwnerSync>): string | undefined {
 if (!owner?.parentTurnId || !owner.spawnMode) return undefined;
 const parentTurn = readConversationTurnSync(db, owner.parentTurnId);
 if (!parentTurn) return undefined;
 const parent = classifyTurnOwnerSync(db, parentTurn.turn_id, parentTurn.conversation_id);
 if (parent?.nodeRunId) {
  const node = parent.callerFlowRunId && listFlowRunNodeMetadataSync(db, parent.callerFlowRunId).find(row => row.node_run_id === parent.nodeRunId);
  return node ? `node ${node.graph_node_id}` : "a graph node";
 }
 if (parent?.actorKind === "captain") return "Captain";
 if (parent?.actorKind === "teammate" && parent.teammateId) return `Teammate ${parent.teammateId}`;
 return undefined;
}

/** The Turn's position says where the restriction applies, not which policy layer imposed it. */
export function turnRefusalContext(db: StorageReader, turnId: string, conversationId: string): string {
 const owner = classifyTurnOwnerSync(db, turnId, conversationId);
 if (owner?.nodeRunId) return "this node";
 const source = taskSourceForOwner(db, owner);
 return source ? `this task from ${source}` : "this conversation";
}
