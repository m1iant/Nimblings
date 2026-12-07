import type { CaptainUserMessageServiceInput, CaptainUserMessageServiceResult } from "../bootstrap/contextTypes";

export function graphPreviewCaptainConversationId(
	messageInput: CaptainUserMessageServiceInput,
	persisted: CaptainUserMessageServiceResult,
): string {
	return (
		messageInput.conversationId ??
		persisted.conversationId ??
		messageInput.requestedBy.conversationId ??
		"default"
	);
}
