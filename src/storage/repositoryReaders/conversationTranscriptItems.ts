import { ConversationItemBodyReadScope, type ConversationItemBodyMetadata } from "./conversationItemBodies";
import { readTurnInterruptForInputSync,type TurnInterruptSummary } from "../conversations/turnInterruptState";
import { readSteerSummaryForCommandSync, readTurnSteersSync, type TurnSteerSummary } from "../conversations/turnSteerState";
import {
	type JsonValue,
} from "../../core";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	conversationItemPublishedAtEventSync,
	readCommandStateAtEventSync,
	readConversationItemArtifactRefsAtEventSync,
	readOperationStateAtEventSync,
} from "./conversationHistoryAtEvent";
import type {
	ConversationItemArtifactRefRow,
	ConversationItemRow,
	ConversationItemToolRow,
	ConversationItemKind,
	NormalizedTranscriptOptions,
} from "./conversations";

export function readProducedItemIdentities(
	tx: StorageReader,
	conversationId: string,
	turnIds: string[],
	throughEventSeq?: number,
): ProducedItemIdentity[] {
	if (turnIds.length === 0) return [];
	const placeholders = turnIds.map(() => "?").join(",");
	const boundaryClause =
		throughEventSeq === undefined
			? ""
			: `
			AND EXISTS (
			  SELECT 1 FROM events published
			  WHERE published.subject_kind='conversation_item'
			    AND published.subject_id=item.item_id
			    AND published.event_type='conversation_item.published'
			    AND published.event_seq<=?
			)`;
	const params: Array<string | number> = [conversationId, ...turnIds];
	if (throughEventSeq !== undefined) {
		params.push(throughEventSeq);
	}
	return tx.sqlite
		.prepare(`
			SELECT item_id, producer_turn_id, item_ordinal
			FROM conversation_items item
			WHERE conversation_id=? AND producer_turn_id IN (${placeholders})${boundaryClause}
			ORDER BY item_ordinal
		`)
		.all(...params) as ProducedItemIdentity[];
}

type ProducedItemIdentity = Pick<ConversationItemRow, "item_id" | "producer_turn_id"> & { item_ordinal: number };

/**
 * Keeps each Turn's newest produced items within item_limit (and before
 * before_item_ordinal). A kept tool result keeps its tool call, so a slice
 * never shows a result without the call it answers.
 */
export function limitProducedItems(
	tx: StorageReader,
	items: ProducedItemIdentity[],
	options: Pick<NormalizedTranscriptOptions, "item_limit" | "before_item_ordinal" | "from_item_ordinal">,
): { items: ProducedItemIdentity[]; earlier: Map<string, { count: number; before_item_ordinal: number }> } {
	const earlier = new Map<string, { count: number; before_item_ordinal: number }>();
	if (options.item_limit === undefined && options.before_item_ordinal === undefined && options.from_item_ordinal === undefined) return { items, earlier };
	const byTurn = new Map<string, ProducedItemIdentity[]>();
	for (const item of items) {
		if (!item.producer_turn_id) continue;
		if (options.before_item_ordinal !== undefined && item.item_ordinal >= options.before_item_ordinal) continue;
		byTurn.set(item.producer_turn_id, [...(byTurn.get(item.producer_turn_id) ?? []), item]);
	}
	const kept: ProducedItemIdentity[] = [];
	for (const [turnId, turnItems] of byTurn) {
		const firstFrom = options.from_item_ordinal === undefined ? 0
			: turnItems.findIndex((item) => item.item_ordinal >= (options.from_item_ordinal ?? 0));
		const fromIndex = firstFrom < 0 ? turnItems.length : firstFrom;
		let start = Math.max(fromIndex, options.item_limit === undefined ? 0 : turnItems.length - options.item_limit);
		if (start > 0) {
			const keptIds = turnItems.slice(start).map((item) => item.item_id);
			const placeholders = keptIds.map(() => "?").join(",");
			const calls = new Set((tx.sqlite.prepare(`
				SELECT source_tool_call_item_id AS item_id FROM tool_invocations
				WHERE result_item_id IN (${placeholders}) AND source_tool_call_item_id IS NOT NULL
			`).all(...keptIds) as Array<{ item_id: string }>).map((row) => row.item_id));
			while (start > 0 && turnItems.slice(0, start).some((item) => calls.has(item.item_id))) start -= 1;
		}
		kept.push(...turnItems.slice(start));
		const first = turnItems[start];
		if (start > 0 && first) earlier.set(turnId, { count: start, before_item_ordinal: first.item_ordinal });
	}
	return { items: kept.sort((a, b) => a.item_ordinal - b.item_ordinal), earlier };
}

export function readItemsByIds(
	tx: StorageReader,
	itemIds: string[],
	throughEventSeq?: number,
	bodies?: ConversationItemBodyReadScope,
): ConversationItemRow[] {
	if (itemIds.length === 0) return [];
	const placeholders = itemIds.map(() => "?").join(",");
	const rows = readItemRows(tx, itemIds, placeholders, throughEventSeq, bodies);
	if (bodies) bodies.admit(rows as Array<ConversationItemSqlRow & ConversationItemBodyMetadata>);
	const items = rows.map(itemFromRow);
	const artifactsByItem = readItemArtifactRefs(tx, itemIds, items, placeholders, throughEventSeq);
	const toolByItem = readItemToolStatuses(tx, itemIds, placeholders, throughEventSeq);
	const { acceptedCommandByItem, acceptedClientCommandByItem } = readItemAcceptedCommands(
		tx,
		itemIds,
		placeholders,
		throughEventSeq,
	);
	return items.map((item) => ({
		...item,
		...(acceptedCommandByItem.has(item.item_id)
			? {
				accepted_command_id: acceptedCommandByItem.get(item.item_id),
				accepted_client_command_id: acceptedClientCommandByItem.get(item.item_id),
				...itemSteerSummary(tx, acceptedCommandByItem.get(item.item_id)!, throughEventSeq),
				...itemInterruptSummary(tx,item.item_id,throughEventSeq),
			}
			: {}),
		artifact_refs: artifactsByItem.get(item.item_id) ?? [],
		...(toolByItem.has(item.item_id)
			? { tool: toolByItem.get(item.item_id) }
			: {}),
	}));
}

/** The Item rows, published by the coordinate when there is one; bodies are left out when a body scope will read them later. */
function readItemRows(
	tx: StorageReader,
	itemIds: string[],
	placeholders: string,
	throughEventSeq: number | undefined,
	bodies: ConversationItemBodyReadScope | undefined,
): ConversationItemSqlRow[] {
	const publicationClause =
		throughEventSeq === undefined
			? ""
			: ` AND EXISTS (
				SELECT 1 FROM events published
				WHERE published.subject_kind='conversation_item'
				  AND published.subject_id=conversation_items.item_id
				  AND published.event_type='conversation_item.published'
				  AND published.event_seq<=?
			)`;
	const itemParams: Array<string | number> = [...itemIds];
	if (throughEventSeq !== undefined) itemParams.push(throughEventSeq);
	return tx.sqlite
		.prepare(`
			SELECT item_id, conversation_id, item_ordinal, item_kind,
			       (SELECT json_extract(published.payload_json, '$.phase') FROM events published
			        WHERE published.subject_kind='conversation_item' AND published.subject_id=conversation_items.item_id
			          AND published.event_type='conversation_item.published' LIMIT 1) AS message_phase,
			       (SELECT json_extract(published.payload_json, '$.refusal') FROM events published
			        WHERE published.subject_kind='conversation_item' AND published.subject_id=conversation_items.item_id
			          AND published.event_type='conversation_item.published' LIMIT 1) AS refusal,
			       ${bodies ? "NULL AS text_body, NULL AS json_body, text_body IS NOT NULL AS has_text_body, json_body IS NOT NULL AS has_json_body" : "text_body, json_body"},
			       producer_turn_id, created_at
			FROM conversation_items WHERE item_id IN (${placeholders})${publicationClause}
			ORDER BY item_ordinal
		`)
		.all(...itemParams) as ConversationItemSqlRow[];
}

/** Artifact links per Item: one batched read now, or each Item's links as of the coordinate. */
function readItemArtifactRefs(
	tx: StorageReader,
	itemIds: string[],
	items: ConversationItemRow[],
	placeholders: string,
	throughEventSeq: number | undefined,
): Map<string, ConversationItemArtifactRefRow[]> {
	const artifactsByItem = new Map<string, ConversationItemArtifactRefRow[]>();
	if (throughEventSeq === undefined) {
		const artifactRows = tx.sqlite
			.prepare(`
				SELECT conversation_item_id AS item_id, artifact_id, role, ordinal
				FROM artifact_links
				WHERE conversation_item_id IN (${placeholders})
				ORDER BY conversation_item_id, ordinal, artifact_id
			`)
			.all(...itemIds) as Array<
			ConversationItemArtifactRefRow & { item_id: string }
		>;
		for (const row of artifactRows) {
			const refs = artifactsByItem.get(row.item_id) ?? [];
			refs.push({
				artifact_id: row.artifact_id,
				role: row.role,
				ordinal: row.ordinal,
			});
			artifactsByItem.set(row.item_id, refs);
		}
	} else {
		for (const item of items) {
			conversationItemPublishedAtEventSync(
				tx,
				item.item_id,
				throughEventSeq,
			);
			artifactsByItem.set(
				item.item_id,
				readConversationItemArtifactRefsAtEventSync(
					tx,
					item.item_id,
					throughEventSeq,
				),
			);
		}
	}
	return artifactsByItem;
}

/** The tool call each call or result Item belongs to, with its Operation state (as of the coordinate when there is one). */
function readItemToolStatuses(
	tx: StorageReader,
	itemIds: string[],
	placeholders: string,
	throughEventSeq: number | undefined,
): Map<string, ConversationItemToolRow> {
	const toolRows = tx.sqlite
		.prepare(`
			SELECT source_tool_call_item_id, result_item_id,
			       tool.tool_invocation_id, tool.tool_id,
			       operation.operation_status, operation.outcome,
			       operation.terminal_at
			FROM tool_invocations tool
			JOIN operations operation
			  ON operation.operation_id=tool.tool_invocation_id
			WHERE source_tool_call_item_id IN (${placeholders})
			   OR result_item_id IN (${placeholders})
		`)
		.all(...itemIds, ...itemIds) as ToolItemSqlRow[];
	const toolByItem = new Map<string, ConversationItemToolRow>();
	for (const row of toolRows) {
		const summary =
			throughEventSeq === undefined
				? toolFromRow(row)
				: historicalToolFromRow(tx, row, throughEventSeq);
		if (!summary) continue;
		if (row.source_tool_call_item_id) {
			toolByItem.set(row.source_tool_call_item_id, summary);
		}
		if (row.result_item_id) toolByItem.set(row.result_item_id, summary);
	}
	return toolByItem;
}

/** The Command that accepted each input Item (Guide and retargeted copies excluded), accepted by the coordinate when there is one. */
function readItemAcceptedCommands(
	tx: StorageReader,
	itemIds: string[],
	placeholders: string,
	throughEventSeq: number | undefined,
): {
	acceptedCommandByItem: Map<string, string>;
	acceptedClientCommandByItem: Map<string, string>;
} {
	const acceptedBoundaryJoin =
		throughEventSeq === undefined
			? ""
			: `
			JOIN events accepted
			  ON accepted.subject_kind='command'
			 AND accepted.subject_id=commands.command_id
			 AND accepted.event_type IN ('command.accepted','command.applied')
			 AND accepted.event_seq <= ?`;
	const acceptedParams: Array<string | number> = [...itemIds];
	if (throughEventSeq !== undefined) acceptedParams.push(throughEventSeq);
	const acceptedCommandRows = tx.sqlite
		.prepare(`
			SELECT DISTINCT command_id, client_command_id, input_item_id
			FROM commands ${acceptedBoundaryJoin}
			WHERE input_item_id IN (${placeholders}) AND command_type<>'steer.retarget_as_queue'
			AND NOT EXISTS (SELECT 1 FROM events guided WHERE guided.subject_kind='command'
			 AND guided.subject_id=commands.command_id AND guided.event_type='steer.from_queue')
			ORDER BY command_id
		`)
		.all(...acceptedParams) as Array<{
			command_id: string;
			client_command_id: string;
			input_item_id: string;
		}>;
	const acceptedCommandByItem = new Map<string, string>();
	const acceptedClientCommandByItem = new Map<string, string>();
	for (const row of acceptedCommandRows) {
		if (
			throughEventSeq !== undefined &&
			!readCommandStateAtEventSync(tx, row.command_id, throughEventSeq)
		) {
			continue;
		}
		const existing = acceptedCommandByItem.get(row.input_item_id);
		if (existing && existing !== row.command_id) {
			throw new Error(`conversation_item_command_ambiguous: ${row.input_item_id}`);
		}
		acceptedCommandByItem.set(row.input_item_id, row.command_id);
		acceptedClientCommandByItem.set(row.input_item_id, row.client_command_id);
	}
	return { acceptedCommandByItem, acceptedClientCommandByItem };
}

function historicalToolFromRow(
	tx: StorageReader,
	row: ToolItemSqlRow,
	throughEventSeq: number,
): ConversationItemToolRow | null {
	const state = readOperationStateAtEventSync(
		tx,
		row.tool_invocation_id,
		throughEventSeq,
	);
	if (!state) return null;
	return {
		tool_invocation_id: row.tool_invocation_id,
		tool_id: row.tool_id,
		operation_status: state.operation_status,
		...(state.outcome ? { outcome: state.outcome } : {}),
		...(state.terminal_at ? { terminal_at: state.terminal_at } : {}),
	};
}

function itemFromRow(row: ConversationItemSqlRow): ConversationItemRow {
	return {
		item_id: row.item_id,
		conversation_id: row.conversation_id,
		item_ordinal: row.item_ordinal,
		item_kind: row.item_kind,
		...(row.message_phase === "commentary" || row.message_phase === "final_answer"
			? { message_phase: row.message_phase } : {}),
		...(row.refusal === 1 || row.refusal === true ? { refusal: true as const } : {}),
		...(row.text_body !== null ? { text_body: row.text_body } : {}),
		...(row.json_body !== null
			? { json_body: parseStoredJson(row.json_body, row.item_id) }
			: {}),
		...(row.producer_turn_id
			? { producer_turn_id: row.producer_turn_id }
			: {}),
		created_at: row.created_at,
		artifact_refs: [],
	};
}

function toolFromRow(row: ToolItemSqlRow): ConversationItemToolRow {
	return {
		tool_invocation_id: row.tool_invocation_id,
		tool_id: row.tool_id,
		operation_status: row.operation_status,
		...(row.outcome ? { outcome: row.outcome } : {}),
		...(row.terminal_at ? { terminal_at: row.terminal_at } : {}),
	};
}

export function parseStoredJson(value: string, itemId: string): JsonValue {
	try {
		return JSON.parse(value) as JsonValue;
	} catch {
		throw new Error(`conversation_item_json_invalid: ${itemId}`);
	}
}

export function requiredItem(
	items: ReadonlyMap<string, ConversationItemRow>,
	itemId: string,
): ConversationItemRow {
	const item = items.get(itemId);
	if (!item) throw new Error(`conversation_item_missing: ${itemId}`);
	return item;
}

type ConversationItemSqlRow = {
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	item_kind: ConversationItemKind;
	message_phase: string | null;
	refusal?: number | boolean | null;
	text_body: string | null;
	json_body: string | null;
	producer_turn_id: string | null;
	created_at: string;
};

type ToolItemSqlRow = {
	source_tool_call_item_id: string | null;
	result_item_id: string | null;
	tool_invocation_id: string;
	tool_id: string;
	operation_status: ConversationItemToolRow["operation_status"];
	outcome: ConversationItemToolRow["outcome"] | null;
	terminal_at: string | null;
};

function itemSteerSummary(tx: StorageReader, commandId: string, throughEventSeq?: number): { steer?: TurnSteerSummary } {
 const steer = readSteerSummaryForCommandSync(tx, commandId, throughEventSeq);
 return steer ? { steer } : {};
}
/** Inputs applied to an existing Turn retain their own accepted identity in the read model. */
export function appliedConversationInputs(tx: StorageReader, turnId: string, throughEventSeq?: number): { applied_inputs?: ConversationItemRow[] } {
	const steers = readTurnSteersSync(tx, turnId, { throughEventSeq }).filter(row => row.status === "applied");
	const reports = tx.sqlite.prepare(`SELECT command.input_item_id, applied.event_seq
		FROM commands command JOIN turns turn_row ON turn_row.turn_id=command.applied_turn_id
		JOIN events applied ON applied.subject_kind='command' AND applied.subject_id=command.command_id AND applied.event_type='command.applied'
		WHERE command.applied_turn_id=? AND command.command_type='captain.send_message'
		 AND command.captain_pending_choice='resume_with_report' AND command.status='applied'
		 AND command.target_turn_id=turn_row.retry_of_turn_id AND applied.event_seq<=?`)
		.all(turnId, throughEventSeq ?? Number.MAX_SAFE_INTEGER) as Array<{input_item_id:string;event_seq:number}>;
	const rows: Array<{ input_item_id: string; event_seq: number; steer_command_id?: string }> = [...steers.map(row => ({input_item_id:row.input_item_id,event_seq:row.application!.event_seq,steer_command_id:row.steer_command_id})), ...reports]
		.sort((a,b) => a.event_seq-b.event_seq);
	if (!rows.length) return {};
	const items = new Map(readItemsByIds(tx, rows.map(row => row.input_item_id), throughEventSeq).map(item => [item.item_id,item]));
	return { applied_inputs: rows.map(row => ({
		...requiredItem(items,row.input_item_id),
		...(row.steer_command_id !== undefined ? itemSteerSummary(tx,row.steer_command_id,throughEventSeq) : {}),
	})) };
}

function itemInterruptSummary(tx:StorageReader,itemId:string,throughEventSeq?:number):{interrupt?:TurnInterruptSummary} {const interrupt=readTurnInterruptForInputSync(tx,itemId,{throughEventSeq});return interrupt?{interrupt}:{};}
