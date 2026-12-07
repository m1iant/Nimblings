import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import type { JsonValue } from "../../core";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { nowIso } from "../utils";

import { AI_NODE_VISIT_FRAME_KIND } from "../conversations/historyKindConstants";

/** json_body.context_kind of the Item that keeps one AINode visit's rendered frame (the name lives in history-kind-constants.ts). */
export { AI_NODE_VISIT_FRAME_KIND };

/** One rendered block of the frame, byte for byte as the model first received it. */
export type AINodeVisitFrameBlock = {
	kind: string;
	role_hint: string;
	layer: string;
	title?: string;
	text: string;
	/** Recording normalization spans of `text` (runtime ids), so later requests record the same way. */
	normalization?: { source: string; text_spans: Array<{ rule_id: string; start: number; end: number }> };
};

export type AINodeVisitFrame = { item_id: string; turn_id: string; blocks: AINodeVisitFrameBlock[] };

/**
 * Keep the frame of a running AINode Turn (FlowRun frame, node task and the
 * like) as one Conversation Item the first time a request is built for it. Later
 * requests of this visit and of later visits render it from here, so a visit's
 * frame never disappears from the Teammate's history and the request only grows.
 */
export function captureAINodeVisitFrame(
	db: SessionDbHandle,
	input: { turn_id: string; blocks: readonly AINodeVisitFrameBlock[] },
): AINodeVisitFrame | undefined {
	return db.transaction((tx) => {
		const existing = readFrameRow(tx, input.turn_id);
		if (existing) return existing;
		// A running Turn keeps its opening (a node visit's line, a delegated task's line) from its first request on.
		const turn = tx.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=? AND status='running'")
			.get(input.turn_id) as { conversation_id: string } | undefined;
		if (!turn) return undefined;
		const created = appendAcceptedItemInTx(tx, {
			conversation_id: turn.conversation_id,
			item_kind: "system",
			producer_turn_id: input.turn_id,
			json_body: { context_kind: AI_NODE_VISIT_FRAME_KIND, blocks: input.blocks as unknown as JsonValue },
			created_at: nowIso(),
		});
		return { item_id: created.item_id, turn_id: input.turn_id, blocks: [...input.blocks] };
	});
}

/** Frames of the given Turns, by Turn id. */
export function readAINodeVisitFrames(db: StorageReader, conversationId: string): Map<string, AINodeVisitFrame> {
	const rows = db.sqlite.prepare(`
		SELECT item_id, producer_turn_id, json_body FROM conversation_items
		WHERE conversation_id=? AND item_kind='system' AND json_extract(json_body,'$.context_kind')=?
		ORDER BY item_ordinal
	`).all(conversationId, AI_NODE_VISIT_FRAME_KIND) as Array<{ item_id: string; producer_turn_id: string; json_body: string }>;
	const frames = new Map<string, AINodeVisitFrame>();
	for (const row of rows) {
		if (frames.has(row.producer_turn_id)) continue;
		frames.set(row.producer_turn_id, parseFrame(row));
	}
	return frames;
}

export function isAINodeVisitFrame(value: unknown): boolean {
	return Boolean(value && typeof value === "object" && !Array.isArray(value)
		&& (value as { context_kind?: unknown }).context_kind === AI_NODE_VISIT_FRAME_KIND);
}

function readFrameRow(db: StorageReader, turnId: string): AINodeVisitFrame | undefined {
	const row = db.sqlite.prepare(`
		SELECT item_id, producer_turn_id, json_body FROM conversation_items
		WHERE producer_turn_id=? AND item_kind='system' AND json_extract(json_body,'$.context_kind')=?
		ORDER BY item_ordinal LIMIT 1
	`).get(turnId, AI_NODE_VISIT_FRAME_KIND) as { item_id: string; producer_turn_id: string; json_body: string } | undefined;
	return row ? parseFrame(row) : undefined;
}

function parseFrame(row: { item_id: string; producer_turn_id: string; json_body: string }): AINodeVisitFrame {
	const body = JSON.parse(row.json_body) as { blocks?: unknown };
	if (!Array.isArray(body.blocks) || !body.blocks.every((block) => block && typeof block === "object"
		&& typeof (block as AINodeVisitFrameBlock).text === "string" && typeof (block as AINodeVisitFrameBlock).layer === "string"))
		throw new Error(`ai_node_visit_frame_invalid: ${row.item_id}`);
	return { item_id: row.item_id, turn_id: row.producer_turn_id, blocks: body.blocks as AINodeVisitFrameBlock[] };
}
