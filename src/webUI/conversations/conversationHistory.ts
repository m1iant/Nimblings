import type { ConversationTurnSummaryDTO } from "../../server";
import { isActiveTurn } from "./conversationStatus";

export type ConversationItemFocusTarget = { conversationId: string; toolInvocationId: string; turnId?: string; itemId?: string };
export type ConversationItemFocusSearch = ConversationItemFocusTarget & { cursor?: string };
export type ConversationItemFocusFrame = { conversationId: string; found: boolean; itemHeld: boolean; transcriptReady: boolean; loading: boolean; canLoadOlder: boolean; cursor: string; error?: string };

/** One history step; the view supplies the actual mounted row and the existing paging cursor. */
export function conversationItemFocusStep(target: ConversationItemFocusSearch, frame: ConversationItemFocusFrame): { kind: "found" | "wait" | "missing" | "error" | "cancelled" } | { kind: "load"; cursor: string } {
	if (target.conversationId !== frame.conversationId) return { kind: "cancelled" };
	if (frame.found) return { kind: "found" };
	if (frame.itemHeld) return { kind: frame.transcriptReady ? "missing" : "wait" };
	if (frame.loading) return { kind: "wait" };
	if (frame.error) return { kind: "error" };
	if (!frame.canLoadOlder || target.cursor === frame.cursor) return { kind: "missing" };
	return { kind: "load", cursor: frame.cursor };
}


/** Turns per request: the first read and every step further back take one Turn and fill the screen from there. */
export const CONVERSATION_TURNS_PER_READ = 1;
/** Steps of one Turn per request: a large Turn shows its newest steps first and the earlier ones on the way up. */
export const CONVERSATION_ITEMS_PER_READ = 40;


/** The Turns this page holds, oldest first, and where reading further back continues. */
export type ConversationWindowState = {
	turns: ConversationTurnSummaryDTO[];
	has_older_turns: boolean;
	next_before_turn_ordinal?: number;
};

type ConversationWindowMemory = {
	window?: ConversationWindowState;
	scrollTop: number;
	follow: boolean;
	viewed?: boolean;
};
export const conversationWindowMemory = new Map<string, ConversationWindowMemory>();
export function rememberConversationWindow(key: string, update: Partial<ConversationWindowMemory>) {
	const next = { scrollTop: 0, follow: true, ...conversationWindowMemory.get(key), ...update };
	conversationWindowMemory.delete(key);
	conversationWindowMemory.set(key, next);
	while (conversationWindowMemory.size > 20) {
		const oldest = conversationWindowMemory.keys().next().value;
		if (!oldest) break;
		conversationWindowMemory.delete(oldest);
	}
}

/**
 * Merges a read into the Turns already held. A fresh read owns each Turn it
 * returns; steps of that Turn read earlier (a large Turn read in slices) stay
 * when the fresh copy no longer includes them.
 */
export function mergeConversationTurns(
	held: readonly ConversationTurnSummaryDTO[],
	fresh: readonly ConversationTurnSummaryDTO[],
): ConversationTurnSummaryDTO[] {
	// By position: a conversation has one Turn per ordinal, and the fresh read's copy wins.
	const byTurn = new Map(held.map((turn) => [turn.turn_ordinal, turn] as const));
	for (const turn of fresh) {
		const previous = byTurn.get(turn.turn_ordinal);
		byTurn.set(turn.turn_ordinal, previous?.turn_id === turn.turn_id ? withEarlierSteps(turn, previous) : turn);
	}
	return [...byTurn.values()].sort((a, b) => a.turn_ordinal - b.turn_ordinal);
}

/** True when a fresh read starts after the Turn following the newest held one. */
export function conversationWindowGap(
	held: readonly ConversationTurnSummaryDTO[],
	fresh: readonly ConversationTurnSummaryDTO[],
): boolean {
	if (held.length === 0 || fresh.length === 0) return false;
	const heldNewest = Math.max(...held.map((turn) => turn.turn_ordinal));
	return Math.min(...fresh.map((turn) => turn.turn_ordinal)) > heldNewest + 1;
}

function withEarlierSteps(fresh: ConversationTurnSummaryDTO, previous: ConversationTurnSummaryDTO): ConversationTurnSummaryDTO {
	// A refresh reads a held Turn from its earliest held step, so steps before that keep their slice cursor.
	if (!fresh.earlier_items) return fresh;
	const first = fresh.items[0]?.item_ordinal ?? fresh.earlier_items.before_item_ordinal;
	const kept = previous.items.filter((item) => item.item_ordinal < first);
	if (kept.length === 0) return fresh;
	const { earlier_items: ignoredReplaced, ...rest } = fresh;
	return { ...rest, items: [...kept, ...fresh.items], ...(previous.earlier_items ? { earlier_items: previous.earlier_items } : {}) };
}

/** Prepends the earlier slice of one Turn read with before_item_ordinal. */
export function withEarlierSlice(turn: ConversationTurnSummaryDTO, slice: ConversationTurnSummaryDTO): ConversationTurnSummaryDTO {
	const known = new Set(turn.items.map((item) => item.item_id));
	const items = [...slice.items.filter((item) => !known.has(item.item_id)), ...turn.items];
	const { earlier_items: ignoredDone, ...rest } = turn;
	return { ...rest, items, ...(slice.earlier_items ? { earlier_items: slice.earlier_items } : {}) };
}

/** The ordinal a live refresh starts from: the oldest Turn that can still change, else the newest held Turn. */
export function conversationRefreshFromOrdinal(turns: readonly ConversationTurnSummaryDTO[]): number | undefined {
	const changing = turns.find((turn) => isActiveTurn(turn.status));
	return changing?.turn_ordinal ?? turns.at(-1)?.turn_ordinal;
}
