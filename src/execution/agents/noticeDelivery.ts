type Notice = { caller_conversation_id: string };

/** Shared queue delivery; batching, budget exhaustion and source-specific writes stay explicit. */
export function deliverQueuedNotices<N extends Notice>(input: {
	notices: readonly N[];
	combineByConversation: boolean;
	limitAutomaticTurns: boolean;
	deliver(notices: readonly N[]): { kind: string };
	reportError(notices: readonly N[], error: unknown): void;
}): string[] {
	let batches: readonly (readonly N[])[];
	if (input.combineByConversation) {
		const byConversation = new Map<string, N[]>();
		for (const notice of input.notices) {
			const list = byConversation.get(notice.caller_conversation_id) ?? [];
			list.push(notice);
			byConversation.set(notice.caller_conversation_id, list);
		}
		batches = [...byConversation.values()];
	} else batches = input.notices.map((notice) => [notice]);
	const conversations = new Set<string>();
	const full = new Set<string>();
	for (const notices of batches) {
		const conversationId = notices[0]!.caller_conversation_id;
		if (input.limitAutomaticTurns && full.has(conversationId)) continue;
		let queued: { kind: string };
		try { queued = input.deliver(notices); }
		catch (error) {
			// Conversations are independent; retain the entire batch for the same conversation.
			input.reportError(notices, error);
			continue;
		}
		if (queued.kind === "queued") conversations.add(conversationId);
		if (input.limitAutomaticTurns && queued.kind === "turn_limit_reached") full.add(conversationId);
	}
	return [...conversations];
}
