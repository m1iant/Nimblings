import { HOSTED_SEARCH_HISTORY_TEXT } from "../../prompts";
import { appendAcceptedItemInTx } from "./conversationItemWriter";
import { readModelHostedToolCallsSync } from "../operations/modelHostedSearchFacts";
import type { JsonValue } from "../../core";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { nowIso } from "../utils";

/**
 * Context a conversation was given once and keeps in place, as `system` Items told apart by
 * `json_body.context_kind`. None of them is transcript content; the request renderers place each one.
 */

/** The node tasks a conversation serves in its current Graph (NODE_TASKS_PROMPT), byte for byte as sent. */
export const AI_NODE_TASKS_KIND = "aiNodeTasks";
/** The project instructions and Teammate definition a conversation's requests open with. */
export const CONTEXT_BASELINE_KIND = "contextBaseline";
/** A later change to them, sent at the start of the Turn that first saw it (CONTEXT_CHANGE_PROMPT). */
export const CONTEXT_CHANGE_KIND = "contextChange";
/**
 * A provider-hosted web search the model ran, with the sources it returned. Its text is ordinary
 * history for later requests (the provider's own search item is not replayed); the page shows the
 * search from the ModelCall's own facts instead.
 */
export const HOSTED_SEARCH_KIND = "hostedSearch";

export type StoredNodeTasks = { item_id: string; title: string; text: string };

/** The texts a conversation's requests are built from; an absent field is one this conversation has none of. */
export type ContextVersions = { project?: string; definition?: string; teammates?: string };

export type StoredContextBaseline = { item_id: string; ordinal: number; versions: ContextVersions };

export type StoredContextChange = {
	item_id: string;
	turn_id: string;
	ordinal: number;
	title: string;
	text: string;
	/** The versions the model has after this change. */
	versions: ContextVersions;
	/** Graph revisions a person saved on the Graph page that this message told the model about. */
	graph_snapshot_ids?: string[];
};

const INTERNAL_KINDS = new Set([AI_NODE_TASKS_KIND, CONTEXT_BASELINE_KIND, CONTEXT_CHANGE_KIND, HOSTED_SEARCH_KIND]);

export function isConversationContextItem(value: unknown): boolean {
	if (typeof value === "string") {
		try { value = JSON.parse(value); } catch { return false; }
	}
	return Boolean(value && typeof value === "object" && !Array.isArray(value)
		&& INTERNAL_KINDS.has(String((value as { context_kind?: unknown }).context_kind)));
}

export function storeAINodeTasks(
	db: SessionDbHandle,
	input: { conversation_id: string; turn_id: string; title: string; text: string },
): StoredNodeTasks {
	return db.transaction((tx) => {
		const created = append(tx, input.conversation_id, input.turn_id, { context_kind: AI_NODE_TASKS_KIND, title: input.title, text: input.text });
		return { item_id: created.item_id, title: input.title, text: input.text };
	});
}

export function readLatestAINodeTasks(db: StorageReader, conversationId: string): StoredNodeTasks | undefined {
	const row = latest(db, conversationId, AI_NODE_TASKS_KIND);
	if (!row) return undefined;
	const body = JSON.parse(row.json_body) as { title?: unknown; text?: unknown };
	if (typeof body.title !== "string" || typeof body.text !== "string") throw new Error(`aiNodeTasksInvalid: ${row.item_id}`);
	return { item_id: row.item_id, title: body.title, text: body.text };
}

export function storeContextBaseline(
	db: SessionDbHandle,
	input: { conversation_id: string; turn_id?: string; versions: ContextVersions },
): StoredContextBaseline {
	return db.transaction((tx) => {
		const created = append(tx, input.conversation_id, input.turn_id, { context_kind: CONTEXT_BASELINE_KIND, ...versionsBody(input.versions) });
		return { item_id: created.item_id, ordinal: created.item_ordinal, versions: { ...input.versions } };
	});
}

export function readContextBaseline(db: StorageReader, conversationId: string): StoredContextBaseline | undefined {
	const row = latest(db, conversationId, CONTEXT_BASELINE_KIND);
	return row ? { item_id: row.item_id, ordinal: row.item_ordinal, versions: parseVersions(row.json_body) } : undefined;
}

export function storeContextChange(
	db: SessionDbHandle,
	input: { conversation_id: string; turn_id: string; title: string; text: string; versions: ContextVersions; graph_snapshot_ids?: string[] },
): StoredContextChange {
	const graphSnapshots: { graph_snapshot_ids?: string[] } = input.graph_snapshot_ids?.length ? { graph_snapshot_ids: [...input.graph_snapshot_ids] } : {};
	return db.transaction((tx) => {
		const created = append(tx, input.conversation_id, input.turn_id, {
			context_kind: CONTEXT_CHANGE_KIND, title: input.title, text: input.text, ...versionsBody(input.versions),
			...(graphSnapshots.graph_snapshot_ids ? { graph_snapshot_ids: graphSnapshots.graph_snapshot_ids } : {}),
		});
		return { item_id: created.item_id, turn_id: input.turn_id, ordinal: created.item_ordinal, title: input.title, text: input.text, versions: { ...input.versions }, ...graphSnapshots };
	});
}

/** Changes stored after the given ordinal (the current baseline), oldest first. */
export function readContextChanges(db: StorageReader, conversationId: string, afterOrdinal: number): StoredContextChange[] {
	const rows = db.sqlite.prepare(`
		SELECT item_id, item_ordinal, producer_turn_id, json_body FROM conversation_items
		WHERE conversation_id=? AND item_kind='system' AND item_ordinal>? AND json_extract(json_body,'$.context_kind')=?
		ORDER BY item_ordinal
	`).all(conversationId, afterOrdinal, CONTEXT_CHANGE_KIND) as Array<{ item_id: string; item_ordinal: number; producer_turn_id: string; json_body: string }>;
	return rows.map((row) => {
		const body = JSON.parse(row.json_body) as { title?: unknown; text?: unknown; graph_snapshot_ids?: unknown };
		if (typeof body.title !== "string" || typeof body.text !== "string") throw new Error(`context_change_invalid: ${row.item_id}`);
		const graphSnapshots = Array.isArray(body.graph_snapshot_ids) ? { graph_snapshot_ids: body.graph_snapshot_ids.filter((id): id is string => typeof id === "string") } : {};
		return { item_id: row.item_id, turn_id: row.producer_turn_id, ordinal: row.item_ordinal, title: body.title, text: body.text, versions: parseVersions(row.json_body), ...graphSnapshots };
	});
}

/** One history Item per hosted search of a ModelCall, before the response that used it. */
export function appendHostedSearchItemsInTx(tx: StorageTransaction, modelCallId: string): void {
	const call = tx.sqlite.prepare(`
		SELECT turn_row.turn_id, turn_row.conversation_id FROM model_calls call JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		WHERE call.model_call_id=?
	`).get(modelCallId) as { turn_id: string; conversation_id: string } | undefined;
	if (!call) return;
	for (const activity of readModelHostedToolCallsSync(tx, modelCallId)) {
		append(tx, call.conversation_id, call.turn_id, {
			context_kind: HOSTED_SEARCH_KIND, provider_tool_call_id: activity.provider_tool_call_id, text: HOSTED_SEARCH_HISTORY_TEXT(activity),
		});
	}
}

/** The history text of a hosted search Item, from its stored body. */
export function hostedSearchItemText(jsonBody: unknown): string | undefined {
	const value: unknown = typeof jsonBody === "string" ? JSON.parse(jsonBody) : jsonBody;
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const body = value as { context_kind?: unknown; text?: unknown };
	return body.context_kind === HOSTED_SEARCH_KIND && typeof body.text === "string" ? body.text : undefined;
}

function append(tx: StorageTransaction, conversationId: string, turnId: string | undefined, body: Record<string, JsonValue>) {
	return appendAcceptedItemInTx(tx, {
		conversation_id: conversationId,
		item_kind: "system",
		...(turnId ? { producer_turn_id: turnId } : {}),
		json_body: body,
		created_at: nowIso(),
	});
}

function latest(db: StorageReader, conversationId: string, kind: string) {
	return db.sqlite.prepare(`
		SELECT item_id, item_ordinal, json_body FROM conversation_items
		WHERE conversation_id=? AND item_kind='system' AND json_extract(json_body,'$.context_kind')=?
		ORDER BY item_ordinal DESC LIMIT 1
	`).get(conversationId, kind) as { item_id: string; item_ordinal: number; json_body: string } | undefined;
}

function versionsBody(versions: ContextVersions): Record<string, JsonValue> {
	return {
		...(versions.project !== undefined ? { project: versions.project } : {}),
		...(versions.teammates !== undefined ? { teammates: versions.teammates } : {}),
		...(versions.definition !== undefined ? { definition: versions.definition } : {}),
	};
}

function parseVersions(jsonBody: string): ContextVersions {
	const body = JSON.parse(jsonBody) as { project?: unknown; definition?: unknown; teammates?: unknown };
	return {
		...(typeof body.project === "string" ? { project: body.project } : {}),
		...(typeof body.teammates === "string" ? { teammates: body.teammates } : {}),
		...(typeof body.definition === "string" ? { definition: body.definition } : {}),
	};
}
