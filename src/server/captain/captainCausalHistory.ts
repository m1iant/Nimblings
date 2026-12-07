import { CONTEXT_CHECKPOINT_PREAMBLE, type CaptainHistoryItem } from "../../turnLoop";
import type { ToolResultFollowupSnapshot } from "../../modelContext";
import {
	type ContextCheckpointRow,
	readAcceptedInputContentSync,
	readLatestContextCheckpoint,
	type SessionDbHandle,
	type StorageTransaction,
	turnKeepsHistorySql,
	type StorageReader,
} from "../../storage";
import { readCaptainTurnProducedHistory } from "./captainToolHistory";
import { contextChangesByTurn } from "../../execution";
import type { StoredContextChange } from "../../storage";

/** A Captain history item read from storage: the request's history item, with its durable id and ordinal always known. */
export type CaptainCausalHistoryItem = CaptainHistoryItem & { itemId: string; itemOrdinal: number };

export function readCaptainCausalHistory(
	db: SessionDbHandle,
	conversationId: string,
	currentTurnId: string,
	excludedTurnIds: ReadonlySet<string> = new Set(),
): CaptainCausalHistoryItem[] {
	return db.transaction((tx) => {
		const current = readCaptainTurnIdentity(tx, currentTurnId);
		if (
			!current ||
			current.conversation_id !== conversationId ||
			current.actor_kind !== "captain"
		) {
			throw new Error("Current Captain Turn history authority is invalid.");
		}
		const prior = tx.sqlite
			.prepare(`
				SELECT turn_id, input_item_id, turn_ordinal, ready_event_seq
				FROM turns
				WHERE conversation_id=? AND turn_ordinal<?
				  AND status IN ('completed','failed','cancelled','interrupted')
				  AND started_at IS NOT NULL
				  AND ${turnKeepsHistorySql("turns")}
				ORDER BY turn_ordinal
			`)
			.all(conversationId, current.turn_ordinal) as Array<{
			turn_id: string;
			input_item_id: string;
			turn_ordinal: number;
			ready_event_seq: number;
		}>;
		const cut = readCaptainCheckpointCut(tx, conversationId, currentTurnId);
		const changes = contextChangesByTurn(db, conversationId);
		const history: CaptainCausalHistoryItem[] = [];
		// Resume keeps the original Turn input, while the newly applied report is
		// another user input at that retry's opening, before any of its output.
		const resumeInputs = tx.sqlite.prepare(`SELECT applied_turn_id,input_item_id FROM commands
			WHERE command_type='captain.send_message' AND captain_pending_choice='resume_with_report'
			AND status='applied' AND target_conversation_id=?`).all(conversationId) as Array<{
			applied_turn_id: string; input_item_id: string;
		}>;
		const reportInputs = new Map(resumeInputs.map(input => [input.applied_turn_id, input.input_item_id]));
		// A retry reuses its source Turn's message. It appears once, where it first ran after the checkpoint:
		// at the source Turn when nothing covers it, at the retry when the source Turn was summarised.
		const seenInputs = new Set<string>();
		for (const turn of prior) {
			if (excludedTurnIds.has(turn.turn_id)) continue;
			const change = changes.get(turn.turn_id);
			if (change) history.push(captainContextChangeItem(change));
			const openingInputs = [turn.input_item_id, ...(reportInputs.has(turn.turn_id) ? [reportInputs.get(turn.turn_id)!] : [])];
			for (const itemId of openingInputs) {
				if (seenInputs.has(itemId)) continue;
				const item = captainHistoryItemInTx(tx, {
					itemId,
					turnId: turn.turn_id,
					readyEventSeq: turn.ready_event_seq,
				});
				if (!cut || !coveredByCheckpoint(cut, item, turn.turn_ordinal)) {
					seenInputs.add(itemId);
					history.push(item);
				}
			}
			for (const item of readCaptainTurnProducedHistory(db, turn.turn_id, turn.ready_event_seq)) {
				if (!cut || !coveredByCheckpoint(cut, item)) history.push(item);
			}
		}
		return cut ? [checkpointHistoryItem(cut.checkpoint), ...history] : history;
	});
}

/** A stored context change as a Captain history item (rendered as a developer message in place). */
export function captainContextChangeItem(change: StoredContextChange): CaptainCausalHistoryItem {
	return { role: "user", kind: "context_change", title: change.title, text: change.text, itemId: change.item_id, itemOrdinal: change.ordinal, turnId: change.turn_id };
}

/**
 * The current Turn's own items (and its retry lineage's) after the latest checkpoint: what the checkpoint
 * summarised is left out, items it kept and everything newer stay verbatim. Items without a durable
 * ordinal (pending Guides) are newer than any checkpoint.
 */
export function cutCaptainContinuationHistory<T extends { itemId?: string; itemOrdinal?: number; toolResult?: ToolResultFollowupSnapshot }>(
	db: StorageReader,
	conversationId: string,
	currentTurnId: string,
	items: readonly T[],
): T[] {
	const cut = readCaptainCheckpointCut(db, conversationId, currentTurnId);
	return cut ? items.filter((item) => !coveredByCheckpoint(cut, item)) : [...items];
}

type CaptainCheckpointCut = { checkpoint: ContextCheckpointRow; producerTurnOrdinal: number; kept: ReadonlySet<string> };

/** The latest checkpoint this Turn reads from: made by this Turn or by an earlier settled one. */
function readCaptainCheckpointCut(
	db: StorageReader,
	conversationId: string,
	currentTurnId: string,
): CaptainCheckpointCut | undefined {
	const checkpoint = readLatestContextCheckpoint(db, conversationId, currentTurnId);
	if (!checkpoint) return undefined;
	const producer = db.sqlite.prepare("SELECT turn_ordinal FROM turns WHERE turn_id=?")
		.get(checkpoint.producer_turn_id) as { turn_ordinal: number } | undefined;
	if (!producer) return undefined;
	return { checkpoint, producerTurnOrdinal: producer.turn_ordinal, kept: new Set(checkpoint.retained_item_ids) };
}

/**
 * Whether the checkpoint's text already stands for this item. A Turn's own message counts by Turn: it is
 * covered when its Turn ran before the one that made the checkpoint (a queued message is accepted before
 * earlier Turns finish, so its Item position says nothing). The message of the Turn that made the checkpoint
 * stays verbatim: it was that Turn's current message, so later requests keep the same prefix and the user's
 * own words. Everything else counts by position. Items the checkpoint kept are never covered.
 */
function coveredByCheckpoint(
	cut: CaptainCheckpointCut,
	item: { itemId?: string; itemOrdinal?: number; toolResult?: ToolResultFollowupSnapshot },
	turnInputOrdinal?: number,
): boolean {
	const ids = [item.itemId, item.toolResult?.toolInvocationId, item.toolResult?.toolCallId];
	if (ids.some((id) => id !== undefined && cut.kept.has(id))) return false;
	if (turnInputOrdinal !== undefined) return turnInputOrdinal < cut.producerTurnOrdinal;
	return item.itemOrdinal !== undefined && item.itemOrdinal <= cut.checkpoint.covered_through_ordinal;
}

function checkpointHistoryItem(checkpoint: ContextCheckpointRow): CaptainCausalHistoryItem {
	return {
		role: "user",
		// The title comes from the Captain history prompt, as for every other history item.
		text: `${CONTEXT_CHECKPOINT_PREAMBLE}\n\n${checkpoint.text}`,
		itemId: checkpoint.item_id,
		kind: "context_checkpoint",
		itemOrdinal: checkpoint.item_ordinal,
	};
}

function captainHistoryItemInTx(
	tx: StorageReader,
	input: {
		itemId: string;
		turnId: string;
		readyEventSeq: number;
	},
): CaptainCausalHistoryItem {
	const row = tx.sqlite
		.prepare(`
			SELECT item_ordinal, item_kind, text_body, json_body, producer_turn_id
			FROM conversation_items WHERE item_id=?
		`)
		.get(input.itemId) as
		| {
				item_ordinal: number;
				item_kind: string;
				text_body: string | null;
				json_body: string | null;
				producer_turn_id: string | null;
		  }
		| undefined;
	const accepted = readAcceptedInputContentSync(tx, input.itemId);
	if (
		!row ||
		(row.text_body === null && !accepted) ||
		row.item_kind !== "user_input" || row.producer_turn_id !== null
	) {
		throw new Error(
			`Captain Turn ${input.turnId} has invalid user history ownership.`,
		);
	}
	return {
		role: "user",
		text: accepted?.text ?? row.text_body ?? "",
		...(row.json_body !== null && accepted ? { content: accepted.parts } : {}),
		itemId: input.itemId,
		kind: "message",
		itemOrdinal: row.item_ordinal,
		turnId: input.turnId,
		turnStartedEventSeq: input.readyEventSeq,
	};
}

function readCaptainTurnIdentity(tx: StorageReader, turnId: string) {
	return tx.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.conversation_id,
			       turn_row.turn_ordinal, turn_row.status, actor.actor_kind
			FROM turns turn_row
			LEFT JOIN actors actor ON actor.actor_id=turn_row.actor_id
			WHERE turn_row.turn_id=?
		`)
		.get(turnId) as
		| {
				turn_id: string;
				conversation_id: string;
				turn_ordinal: number;
				status: string;
				actor_kind: string | null;
		  }
		| undefined;
}
