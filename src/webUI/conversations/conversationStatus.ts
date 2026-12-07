import type { ConversationPageDTO, ConversationPendingInputRequestDTO } from "../../server";


export function isActiveTurn(status: string): boolean {
	return [
		"queued",
		"running",
		"pausing",
		"waiting_input",
		"waiting_agent",
		"waiting_tool",
		"paused",
	].includes(status);
}

export function mergedConversationInputRequests(
	conversation: ConversationPageDTO,
): ConversationPendingInputRequestDTO[] {
	const byId = new Map<string, ConversationPendingInputRequestDTO>();
	for (const input of conversation.pending_input_requests) {
		byId.set(input.input_request_id, input);
	}
	return [...byId.values()].sort(
		(left, right) =>
			left.created_at.localeCompare(right.created_at) ||
			left.input_request_id.localeCompare(right.input_request_id),
	);
}




export function isTerminalConversationTurn(status: string): boolean {
	return ["completed", "failed", "cancelled", "interrupted"].includes(status);
}
