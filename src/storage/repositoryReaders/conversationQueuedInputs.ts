import { readCommandQueueStateSync } from "../commands/commandQueueState";
import type {
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	readCommandStateAtEventSync,
} from "./conversationHistoryAtEvent";
import {
	type ConversationQueuedInputsRow,
	type QueuedConversationInputRow,
	type ReadConversationQueuedInputsOptions,
	normalizeTranscriptOptions,
	readConversationSync,
} from "./conversations";
import {
	readItemsByIds,
	requiredItem,
} from "./conversationTranscriptItems";

/** The same Conversation-scoped queue projection used by the transcript,
 * without loading any Turns or their produced Items. */
export async function readConversationQueuedInputs(
	db: SessionDbHandle,
	conversationId: string,
	options: ReadConversationQueuedInputsOptions = {},
): Promise<ConversationQueuedInputsRow | null> {
	return db.transaction((tx) =>
		readConversationQueuedInputsSync(tx, conversationId, options),
	);
}

export function readConversationQueuedInputsSync(
	tx: StorageReader,
	conversationId: string,
	input: ReadConversationQueuedInputsOptions = {},
): ConversationQueuedInputsRow | null {
	const options = normalizeTranscriptOptions(input);
	if (!readConversationSync(tx, conversationId, options.through_event_seq)) return null;
	const queuePage = readQueuedInputs(
		tx,
		conversationId,
		options.queue_limit,
		options.through_event_seq,
	);
	return {
		queued_inputs: queuePage.rows,
		queue_limit: options.queue_limit,
		has_more_queued_inputs: queuePage.hasMore,
	};
}

export function readQueuedInputs(
	tx: StorageReader,
	conversationId: string,
	limit: number,
	throughEventSeq?: number,
): { rows: QueuedConversationInputRow[]; hasMore: boolean; total: number } {
	const queue = readCommandQueueStateSync(tx, `conversation:${conversationId}`, { throughEventSeq });
	const selected = queue.ordered_command_ids.slice(0, limit).map((commandId, index) => {
		const row = tx.sqlite.prepare(`
			SELECT command_id, command_type, queue_scope, queue_seq, status,
			       created_at, updated_at, input_item_id
			FROM commands WHERE command_id=? AND target_conversation_id=?
		`).get(commandId, conversationId) as Omit<QueuedCommandSqlRow, "queue_position"> | undefined;
		if (!row) throw new Error(`conversation_queue_command_missing: ${commandId}`);
		return { ...row, queue_position: index + 1 };
	});
	const items = readItemsByIds(
		tx,
		selected.map((row) => row.input_item_id),
		throughEventSeq,
	);
	const byId = new Map(items.map((item) => [item.item_id, item] as const));
	return {
		rows: selected.map((row) => {
			const historical =
				throughEventSeq === undefined
					? undefined
					: readCommandStateAtEventSync(
							tx,
							row.command_id,
							throughEventSeq,
						);
			if (throughEventSeq !== undefined && historical?.status !== "queued") {
				throw new Error(`conversation_queue_history_invalid: ${row.command_id}`);
			}
			return {
				command_id: row.command_id,
				command_type: row.command_type,
				queue_scope: row.queue_scope,
				queue_seq: row.queue_seq,
				queue_position: row.queue_position,
				status: "queued" as const,
				created_at: historical?.created_at ?? row.created_at,
				updated_at: historical?.updated_at ?? row.updated_at,
				item: requiredItem(byId, row.input_item_id),
			};
		}),
		hasMore: queue.pending_count > limit,
		total: queue.pending_count,
	};
}

type QueuedCommandSqlRow = {
	command_id: string;
	command_type: "captain.send_message" | "ainode.send_message" | "steer.retarget_as_queue";
	queue_scope: string;
	queue_seq: number;
	queue_position: number;
	status: "queued";
	created_at: string;
	updated_at: string;
	input_item_id: string;
};
