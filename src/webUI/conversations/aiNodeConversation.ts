import type { NodeRunSummaryDTO } from "../../server";

export function aiNodeOwningConversationId(
	node: NodeRunSummaryDTO,
): string | undefined {
	return (
		node.ai_node_runtime?.conversation_id ??
		node.ai_node_interaction?.conversation_id
	);
}
