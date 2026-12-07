import { createContext, useContext, useEffect, useState, type RefObject } from "react";
import type { ConversationPageDTO } from "../../server";
import { conversationItemFocusStep, type ConversationItemFocusSearch, type ConversationItemFocusTarget } from "./conversationHistory";
import type { ConversationTranscriptItem } from "./conversationTranscriptEntries";

export type ConversationItemFocusRequest = ConversationItemFocusTarget & { requestId: number; sessionId: string; tabId: string };
export const ConversationItemFocusContext = createContext<ConversationItemFocusRequest | undefined>(undefined);

/** Local to the mounted conversation: switching tabs unmounts and cancels its old search. */
export function useConversationItemFocus(input: { sessionId: string; conversation: ConversationPageDTO; transcript: readonly ConversationTranscriptItem[]; listRef: RefObject<HTMLDivElement | null>; historyLoading?: boolean; historyError?: string; onLoadOlder?: () => void; reveal: (element: HTMLElement) => void }) {
	const request = useContext(ConversationItemFocusContext);
	const [search, setSearch] = useState<(ConversationItemFocusSearch & { requestId: number })>();
	const [notice, setNotice] = useState<{ message: string; operationId: string }>();
	useEffect(() => {
		setNotice(undefined);
		setSearch(request?.sessionId === input.sessionId && request.conversationId === input.conversation.conversation_id ? { ...request } : undefined);
	}, [request, input.sessionId, input.conversation.conversation_id]);
	useEffect(() => {
		if (!search || search.requestId !== request?.requestId) return;
		const element = input.listRef.current?.querySelector<HTMLElement>(`[data-tool-invocation-id="${CSS.escape(search.toolInvocationId)}"]`);
		const itemHeld = input.conversation.recent_turns.some(turn => turn.items.some(item => item.tool?.tool_invocation_id === search.toolInvocationId || item.item_id === search.itemId));
		const transcriptReady = input.transcript.some(entry => entry.kind === "tool_invocation" && entry.sourceItem.tool?.tool_invocation_id === search.toolInvocationId);
		const oldest = input.conversation.recent_turns[0];
		const step = conversationItemFocusStep(search, {
			conversationId: input.conversation.conversation_id, found: Boolean(element), itemHeld, transcriptReady,
			loading: Boolean(input.historyLoading), error: input.historyError,
			canLoadOlder: Boolean(input.onLoadOlder && (oldest?.earlier_items || input.conversation.has_older_turns)),
			cursor: `${oldest?.turn_ordinal}:${oldest?.earlier_items?.before_item_ordinal ?? ""}:${input.conversation.next_before_turn_ordinal ?? ""}`,
		});
		if (step.kind === "wait") return;
		if (step.kind === "load") { setSearch({ ...search, cursor: step.cursor }); input.onLoadOlder?.(); return; }
		setSearch(undefined);
		if (step.kind === "found" && element) input.reveal(element);
		else if (step.kind === "missing" || step.kind === "error") setNotice({ operationId: search.toolInvocationId, message: step.kind === "error" ? "Could not read earlier history to find this reminder's tool call." : "This reminder's tool call is not in the loaded conversation history." });
	}, [search, request, input.conversation, input.transcript, input.listRef, input.historyLoading, input.historyError, input.onLoadOlder, input.reveal]);
	return { searching: Boolean(search), notice };
}
