import { namedAgentTurnSql } from "../conversations/namedAgentTurn";
import {
	ConversationItemBodyReadScope,
} from "./conversationItemBodies";
import { readAssistantMessagePhase } from "../conversations/messagePhase";
import type {
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	type ConversationItemRow,
	type ConversationTranscriptPageRow,
	type ConversationTranscriptTurnRow,
	type ReadConversationTranscriptOptions,
	normalizeTranscriptOptions,
	readConversationSync,
	readConversationTurnSync,
} from "./conversations";
import {
	readActualTurnPage,
	readBaseTurnPage,
	readChainForTurn,
	readRetryChains,
} from "./conversationTranscriptTurns";
import {
	appliedConversationInputs,
	limitProducedItems,
	readItemsByIds,
	readProducedItemIdentities,
	requiredItem,
} from "./conversationTranscriptItems";
import {
	readActiveModelCallsByTurn,
	readDependenciesByTurn,
} from "./conversationTurnDependencies";
import {
	readQueuedInputs,
} from "./conversationQueuedInputs";

export async function readConversationTranscriptPage(
	db: SessionDbHandle,
	conversationId: string,
	options: ReadConversationTranscriptOptions = {},
): Promise<ConversationTranscriptPageRow | null> {
	return db.transaction((tx) =>
		readConversationTranscriptPageSync(tx, conversationId, options),
	);
}

export function readConversationTranscriptPageMetadataSync(
	tx: StorageReader,
	conversationId: string,
	options: ReadConversationTranscriptOptions = {},
): { page: ConversationTranscriptPageRow; bodies: ConversationItemBodyReadScope } | null {
	const bodies = new ConversationItemBodyReadScope(conversationId, options.through_event_seq);
	const page = readTranscriptPageSync(tx, conversationId, options, bodies);
	return page ? { page, bodies } : null;
}

export function readConversationTranscriptPageSync(
	tx: StorageReader,
	conversationId: string,
	input: ReadConversationTranscriptOptions = {},
): ConversationTranscriptPageRow | null {
	return readTranscriptPageSync(tx, conversationId, input);
}

function readTranscriptPageSync(
	tx: StorageReader,
	conversationId: string,
	input: ReadConversationTranscriptOptions,
	bodies?: ConversationItemBodyReadScope,
): ConversationTranscriptPageRow | null {
	const options = normalizeTranscriptOptions(input);
	const conversation = readConversationSync(
		tx,
		conversationId,
		options.through_event_seq,
	);
	if (!conversation) return null;
	const basePage = readBaseTurnPage(tx, conversationId, options);
	const selectedBaseRows = basePage.rows.slice(0, options.turn_limit);
	const chainRows = options.paging_mode === "actual"
		? readActualTurnPage(tx, conversationId, selectedBaseRows, options.through_event_seq)
		: readRetryChains(
			tx,
			conversationId,
			selectedBaseRows.map((row) => row.turn_id),
			options.through_event_seq,
		);
	const turnIds = chainRows.map((row) => row.turn.turn_id);
	const { items: producedItems, earlier: earlierByTurn } = limitProducedItems(tx, readProducedItemIdentities(
		tx,
		conversationId,
		turnIds,
		options.through_event_seq,
	), options);
	const requestedItemIds = new Set(producedItems.map((item) => item.item_id));
	for (const row of chainRows) {
		if (row.retry_ordinal === 0) requestedItemIds.add(row.turn.input_item_id);
	}
	const hydratedItems = readItemsByIds(
		tx,
		[...requestedItemIds],
		options.through_event_seq,
		bodies,
	);
	const itemsById = new Map(
		hydratedItems.map((item) => [item.item_id, item] as const),
	);
	const producedByTurn = new Map<string, ConversationItemRow[]>();
	for (const item of producedItems) {
		if (!item.producer_turn_id) continue;
		const current = producedByTurn.get(item.producer_turn_id) ?? [];
		current.push(requiredItem(itemsById, item.item_id));
		producedByTurn.set(item.producer_turn_id, current);
	}
	const dependenciesByTurn = readDependenciesByTurn(
		tx,
		turnIds,
		options.through_event_seq,
	);
	const activeModelCallByTurn = readActiveModelCallsByTurn(
		tx,
		turnIds,
		options.through_event_seq,
	);
	const turns = chainRows.map((row) => ({
		turn: row.turn,
		retry_captain_turn_id: row.retry_captain_turn_id,
		retry_ordinal: row.retry_ordinal,
		...(row.retry_ordinal === 0
			? { input_item: requiredItem(itemsById, row.turn.input_item_id) }
			: {}),
		produced_items: producedByTurn.get(row.turn.turn_id) ?? [],
		...appliedConversationInputs(tx, row.turn.turn_id, options.through_event_seq),
		dependencies: dependenciesByTurn.get(row.turn.turn_id) ?? [],
		...(earlierByTurn.has(row.turn.turn_id) ? { earlier_items: earlierByTurn.get(row.turn.turn_id) } : {}),
		...(activeModelCallByTurn.has(row.turn.turn_id)
			? { active_model_call_id: activeModelCallByTurn.get(row.turn.turn_id) }
			: {}),
	}));
	const queuePage = readQueuedInputs(
		tx,
		conversationId,
		options.queue_limit,
		options.through_event_seq,
	);
	const retryableInterruptedTurnId = readLatestRetryableInterruptedTurnIdSync(
		tx,
		conversationId,
		options.through_event_seq,
	);
	return {
		conversation,
		turns,
		queued_inputs: queuePage.rows,
		queued_input_total: queuePage.total,
		...(retryableInterruptedTurnId
			? { retryable_interrupted_turn_id: retryableInterruptedTurnId }
			: {}),
		turn_limit: options.turn_limit,
		queue_limit: options.queue_limit,
		has_older_turns: basePage.hasMore,
		...(basePage.hasMore && selectedBaseRows.length > 0
			? {
					next_before_turn_ordinal:
						selectedBaseRows[selectedBaseRows.length - 1]?.turn_ordinal,
				}
			: {}),
		has_more_queued_inputs: queuePage.hasMore,
	};
}

/**
 * The unresolved retry Event is the normalized Resume entitlement. This read
 * deliberately scans the whole Conversation lineage rather than the bounded
 * transcript page, so a visible-page cursor cannot resurrect or hide Resume.
 */
export function readLatestRetryableInterruptedTurnIdSync(
	tx: StorageReader,
	conversationId: string,
	throughEventSeq?: number,
): string | undefined {
	const retryableBoundary =
		throughEventSeq === undefined ? "" : "AND retryable.event_seq<=?";
	const resolutionBoundary =
		throughEventSeq === undefined ? "" : "AND retried.event_seq<=?";
	const params: Array<string | number> = [conversationId];
	if (throughEventSeq !== undefined) params.push(throughEventSeq, throughEventSeq);
	const row = tx.sqlite
		.prepare(`
			SELECT retryable.subject_id AS turn_id
			FROM events retryable
			JOIN turns source ON source.turn_id=retryable.subject_id
			JOIN conversations conversation
			  ON conversation.conversation_id=source.conversation_id
			JOIN actors owner ON owner.actor_id=conversation.owner_actor_id
			WHERE retryable.event_type='turn.interrupted_retryable'
			  AND retryable.subject_kind='turn'
			  AND source.conversation_id=?
			  AND source.status='interrupted'
			  AND ${namedAgentTurnSql("source", "owner")}
			  ${retryableBoundary}
			  AND NOT EXISTS (
			    SELECT 1 FROM events retried
			    WHERE retried.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')
			      AND retried.subject_kind='turn'
			      AND retried.subject_id=retryable.subject_id
			      AND retried.caused_by_event_seq=retryable.event_seq
			      ${resolutionBoundary}
			  )
			ORDER BY retryable.event_seq DESC
			LIMIT 1
		`)
		.get(...params) as { turn_id: string } | undefined;
	return row?.turn_id;
}

export async function readConversationTurnTranscript(
	db: SessionDbHandle,
	conversationId: string,
	turnId: string,
	options: Pick<ReadConversationTranscriptOptions, "through_event_seq"> = {},
): Promise<ConversationTranscriptTurnRow | null> {
	return db.transaction((tx) =>
		readConversationTurnTranscriptSync(tx, conversationId, turnId, options),
	);
}

export function readConversationTurnTranscriptMetadataSync(
	tx: StorageReader,
	conversationId: string,
	turnId: string,
	options: Pick<ReadConversationTranscriptOptions, "through_event_seq" | "item_limit" | "before_item_ordinal" | "from_item_ordinal"> = {},
): { turn: ConversationTranscriptTurnRow; bodies: ConversationItemBodyReadScope } | null {
	const bodies = new ConversationItemBodyReadScope(conversationId, options.through_event_seq);
	const turn = readTurnTranscriptSync(tx, conversationId, turnId, options, bodies);
	return turn ? { turn, bodies } : null;
}

export function readConversationTurnTranscriptSync(
	tx: StorageReader,
	conversationId: string,
	turnId: string,
	options: Pick<ReadConversationTranscriptOptions, "through_event_seq"> = {},
): ConversationTranscriptTurnRow | null {
	return readTurnTranscriptSync(tx, conversationId, turnId, options);
}

function readTurnTranscriptSync(
	tx: StorageReader,
	conversationId: string,
	turnId: string,
	options: Pick<ReadConversationTranscriptOptions, "through_event_seq" | "item_limit" | "before_item_ordinal" | "from_item_ordinal">,
	bodies?: ConversationItemBodyReadScope,
): ConversationTranscriptTurnRow | null {
	const turn = readConversationTurnSync(tx, turnId, options.through_event_seq);
	if (!turn || turn.conversation_id !== conversationId) return null;
	const row = readChainForTurn(tx, turn, options.through_event_seq).find(
		(candidate) => candidate.turn.turn_id === turnId,
	);
	if (!row) return null;
	// The same step paging as a page read: the latest steps of a large Turn first, earlier ones on request.
	const { items: producedItems, earlier } = limitProducedItems(tx, readProducedItemIdentities(
		tx,
		conversationId,
		[turnId],
		options.through_event_seq,
	), normalizeTranscriptOptions(options));
	const hydratedItems = readItemsByIds(
		tx,
		[
			...(row.retry_ordinal === 0 ? [turn.input_item_id] : []),
			...producedItems.map((item) => item.item_id),
		],
		options.through_event_seq,
		bodies,
	);
	const itemsById = new Map(
		hydratedItems.map((item) => [item.item_id, item] as const),
	);
	const activeModelCallId = readActiveModelCallsByTurn(
		tx,
		[turnId],
		options.through_event_seq,
	).get(turnId);
	return {
		turn,
		retry_captain_turn_id: row.retry_captain_turn_id,
		retry_ordinal: row.retry_ordinal,
		...(row.retry_ordinal === 0
			? { input_item: requiredItem(itemsById, turn.input_item_id) }
			: {}),
		...appliedConversationInputs(tx, turnId, options.through_event_seq),
		produced_items: producedItems.map((item) =>
			requiredItem(itemsById, item.item_id),
		),
		dependencies:
			readDependenciesByTurn(
				tx,
				[turnId],
				options.through_event_seq,
			).get(turnId) ?? [],
		...(earlier.has(turnId) ? { earlier_items: earlier.get(turnId) } : {}),
		...(activeModelCallId ? { active_model_call_id: activeModelCallId } : {}),
	};
}

/** Read only the latest meaningful assistant text for one exact Turn. Use JS
 * trim, as the transcript does, rather than SQLite's narrower whitespace set. */
export function readConversationLatestAssistantOutputSync(
	tx: StorageReader,
	conversationId: string,
	turnId: string,
	options: Pick<ReadConversationTranscriptOptions, "through_event_seq"> = {},
): Pick<ConversationItemRow, "item_id" | "text_body"> | undefined {
	const { through_event_seq: throughEventSeq } = normalizeTranscriptOptions(options);
	const boundaryClause = throughEventSeq === undefined ? "" : `
		AND EXISTS (
		  SELECT 1 FROM events published
		  WHERE published.subject_kind='conversation_item'
		    AND published.subject_id=item.item_id
		    AND published.event_type='conversation_item.published'
		    AND published.event_seq<=@through_event_seq
		)`;
	const statement = tx.sqlite.prepare(`
		SELECT item_id, item_ordinal, text_body
		FROM conversation_items item
		WHERE conversation_id=@conversation_id AND producer_turn_id=@turn_id
		  AND item_kind='assistant_output'
		  AND (@before_ordinal IS NULL OR item_ordinal<@before_ordinal)
		  ${boundaryClause}
		ORDER BY item_ordinal DESC
		LIMIT 32
	`);
	let beforeOrdinal: number | null = null;
	for (;;) {
		const rows = statement.all({
			conversation_id: conversationId,
			turn_id: turnId,
			before_ordinal: beforeOrdinal,
			...(throughEventSeq === undefined ? {} : { through_event_seq: throughEventSeq }),
		}) as Array<{ item_id: string; item_ordinal: number; text_body: string | null }>;
		for (const row of rows) {
			if (row.text_body?.trim() && readAssistantMessagePhase(tx, row.item_id) !== "commentary")
				return { item_id: row.item_id, text_body: row.text_body };
		}
		if (rows.length < 32) return undefined;
		const last = rows.at(-1);
		if (!last) return undefined;
		beforeOrdinal = last.item_ordinal;
	}
}
