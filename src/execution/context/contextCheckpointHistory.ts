import { contextCheckpointHistoryItem } from "../../turnLoop";
import { markKeptHistoryContextItem, type ModelInputItem, type OwningActorHistoryItem } from "../../modelContext";
import {
	readContextCompactionFacts,
	readConversationItemOrdinals,
	readLatestContextCheckpoint,
	type SessionDbHandle,
	type StorageReader,
} from "../../storage";
import { isRetainedToolResult, keepsAfterCheckpoint } from "./contextCheckpointCut";

/**
 * Start a Conversation's model history at its latest checkpoint: drop
 * the summarised Items and the compaction call's own output, then lead with the
 * checkpoint text. Items after the checkpoint stay verbatim.
 */
export function applyContextCheckpointToOwningHistory(
	db: StorageReader,
	conversationId: string,
	currentTurnId: string,
	history: readonly OwningActorHistoryItem[],
): OwningActorHistoryItem[] {
	const checkpoint = readLatestContextCheckpoint(db, conversationId, currentTurnId);
	const facts = readContextCompactionFacts(db, conversationId);
	if (!checkpoint && facts.itemIds.size === 0) return [...history];
	const ordinals = readConversationItemOrdinals(db, conversationId, history.flatMap((entry) => (entry.itemId ? [entry.itemId] : [])));
	const kept = new Set(checkpoint?.retained_item_ids ?? []);
	const coveredResults = new Set(checkpoint?.covered_result_ids ?? []);
	const retained = history.filter((entry) => {
		// Covered results exist only with a checkpoint and are dropped whichever rule would come first.
		if (entry.itemId && coveredResults.has(entry.itemId)) return false;
		// Entries without a durable ordinal (in-memory projections) are newer than any checkpoint.
		return keepsAfterCheckpoint({
			isCompactionOutput: Boolean(entry.itemId && facts.itemIds.has(entry.itemId)),
			checkpoint,
			retained: Boolean(entry.itemId && kept.has(entry.itemId)) || isRetainedToolResult(entry.toolResult, kept),
			ordinal: entry.itemId ? ordinals.get(entry.itemId) : undefined,
		});
	});
	if (!checkpoint) return retained;
	return [
		contextCheckpointHistoryItem({
			turnId: checkpoint.producer_turn_id,
			itemId: checkpoint.item_id,
			checkpointText: checkpoint.text,
			completedAt: checkpoint.created_at,
		}),
		...retained,
	];
}

/** Same cut for Agent conversations whose history is already rendered as ModelInputItems with `provenance.ref` Item ids. */
export function applyContextCheckpointToModelItems(
	db: StorageReader,
	conversationId: string,
	currentTurnId: string,
	items: readonly ModelInputItem[],
): ModelInputItem[] {
	const checkpoint = readLatestContextCheckpoint(db, conversationId, currentTurnId);
	const facts = readContextCompactionFacts(db, conversationId);
	if (!checkpoint && facts.itemIds.size === 0) return [...items];
	const refs = items.flatMap((item) => (item.provenance?.ref ? [item.provenance.ref] : []));
	const ordinals = readConversationItemOrdinals(db, conversationId, refs);
	const kept = new Set(checkpoint?.retained_item_ids ?? []);
	const coveredResults = new Set(checkpoint?.covered_result_ids ?? []);
	const retained = items.filter((item) => {
		const ref = item.provenance?.ref;
		if (ref && coveredResults.has(ref)) return false;
		return keepsAfterCheckpoint({
			isCompactionOutput: Boolean(ref && facts.itemIds.has(ref)),
			checkpoint,
			retained: Boolean(ref && kept.has(ref)) || isRetainedToolResult(item.tool_result, kept),
			ordinal: ref ? ordinals.get(ref) : undefined,
		});
	});
	if (!checkpoint) return retained;
	const entry = contextCheckpointHistoryItem({
		turnId: checkpoint.producer_turn_id,
		itemId: checkpoint.item_id,
		checkpointText: checkpoint.text,
		completedAt: checkpoint.created_at,
	});
	// `entry.text` already starts with the checkpoint title; adding `title` would render it twice and make this
	// rebuilt request differ from the next visit's first build, so the provider cache would stop at this item.
	return [
		markKeptHistoryContextItem<ModelInputItem>({
			kind: "history",
			role_hint: "user",
			layer: "owning_actor_history",
			text: entry.text,
			priority: 8,
			provenance: { component: "storage", ref: checkpoint.item_id },
		}),
		...retained,
	];
}
