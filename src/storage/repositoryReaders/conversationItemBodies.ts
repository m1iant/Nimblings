import type { JsonValue } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";
import type { ConversationItemRow } from "./conversations";

export type ConversationItemBodyPresence = { text: boolean; json: boolean };
export type ConversationItemBodyMetadata = {
	item_id: string;
	has_text_body: number;
	has_json_body: number;
};

const BODY_BATCH_SIZE = 400;
// Scalars (and the small file.read `range` object) behind compact rows: search counts, FlowRun state, file lines read.
const STRUCTURED_FIELDS = ["kind", "mode", "process_ref", "match_count", "file_count", "truncated", "search_outcome", "graph_id", "status", "flow_run_id", "execution_phase", "graph_version_id", "attention", "range", "line_count", "size_bytes", "teammate_id", "total_count", "name", "revision_ordinal", "revision"] as const;
const SUMMARY_PATHS = ["$.ok", "$.payload_kind", ...["$.structured", "$.payload.structured"].flatMap((path) => STRUCTURED_FIELDS.map((field) => `${path}.${field}`))];

/** One transcript admission, with explicit bulk reads. This stores neither a
 * transaction nor lazy getters; materialization must receive the active tx. */
export class ConversationItemBodyReadScope {
	readonly presence = new Map<string, ConversationItemBodyPresence>();
	readonly toolResultSummaries = new Map<string, JsonValue>();
	private readonly materialized = new Map<string, Pick<ConversationItemRow, "text_body" | "json_body">>();

	constructor(readonly conversationId: string, readonly throughEventSeq?: number) {}

	admit(rows: readonly ConversationItemBodyMetadata[]): void {
		for (const row of rows) this.presence.set(row.item_id, { text: row.has_text_body === 1, json: row.has_json_body === 1 });
	}

	materializeSync(tx: StorageReader, items: readonly ConversationItemRow[]): void {
		const byId = this.admittedItems(items);
		const ids = [...byId.keys()].filter((id) => !this.materialized.has(id));
		for (let offset = 0; offset < ids.length; offset += BODY_BATCH_SIZE) {
			const batch = ids.slice(offset, offset + BODY_BATCH_SIZE);
			const rows = tx.sqlite.prepare(`
				SELECT item_id, text_body, json_body FROM conversation_items item
				WHERE conversation_id=? AND item_id IN (${batch.map(() => "?").join(",")})${this.publicationClause()}
			`).all(...this.params(batch)) as Array<{ item_id: string; text_body: string | null; json_body: string | null }>;
			for (const row of rows) {
				const body = {
					...(row.text_body !== null ? { text_body: row.text_body } : {}),
					...(row.json_body !== null ? { json_body: parseBody(row.json_body, row.item_id) } : {}),
				};
				this.materialized.set(row.item_id, body);
			}
		}
		for (const [id, refs] of byId) {
			const body = this.materialized.get(id);
			if (!body) throw new Error(`conversation_body_unavailable: ${id}`);
			for (const item of refs) Object.assign(item, body);
		}
	}

	/** Empty, FlowRun, File Read and Teammate/Graph target rows need scalar facts (plus the small file.read range object),
	 * never stdout, search records or the file preview. The -> operator preserves JSON types (true differs from 1 and "true"). */
	readToolResultSummariesSync(tx: StorageReader, items: readonly ConversationItemRow[]): void {
		const ids = [...this.admittedItems(items).keys()].filter((id) => !this.materialized.has(id) && !this.toolResultSummaries.has(id));
		for (let offset = 0; offset < ids.length; offset += BODY_BATCH_SIZE) {
			const batch = ids.slice(offset, offset + BODY_BATCH_SIZE);
			const rows = tx.sqlite.prepare(`
				SELECT item_id, json_type(json_body) AS captain_kind,
				 json_type(json_body, '$.structured') AS structured_kind,
				 json_type(json_body, '$.payload') AS payload_kind,
				 json_type(json_body, '$.payload.structured') AS payload_structured_kind,
				 ${SUMMARY_PATHS.map((path, index) => `json_body -> '${path}' AS field_${index}`).join(",")}
				FROM conversation_items item WHERE conversation_id=?
				 AND item_id IN (${batch.map(() => "?").join(",")})${this.publicationClause()}
			`).all(...this.params(batch)) as Array<Record<string, string | null> & { item_id: string }>;
			for (const row of rows) {
				if (row.captain_kind !== "object") continue;
				const fields = SUMMARY_PATHS.map((_, index) => {
					const value = row[`field_${index}`];
					return value == null ? undefined : parseBody(value, row.item_id);
				});
				const structured = (start: number): Record<string, JsonValue> => {
					const result: Record<string, JsonValue> = {};
					for (const [index, field] of STRUCTURED_FIELDS.entries()) {
						const value = fields[start + index];
						if (value !== undefined) result[field] = value;
					}
					return result;
				};
				const result: Record<string, JsonValue> = {};
				if (fields[0] !== undefined) result.ok = fields[0];
				if (fields[1] !== undefined) result.payload_kind = fields[1];
				if (row.structured_kind === "object") result.structured = structured(2);
				if (row.payload_kind === "object") result.payload = row.payload_structured_kind === "object" ? { structured: structured(2 + STRUCTURED_FIELDS.length) } : {};
				this.toolResultSummaries.set(row.item_id, result);
			}
		}
	}

	private admittedItems(items: readonly ConversationItemRow[]): Map<string, ConversationItemRow[]> {
		const admitted = new Map<string, ConversationItemRow[]>();
		for (const item of items) {
			if (item.conversation_id !== this.conversationId || !this.presence.has(item.item_id)) throw new Error(`conversation_body_not_admitted: ${item.item_id}`);
			const refs = admitted.get(item.item_id) ?? [];
			refs.push(item);
			admitted.set(item.item_id, refs);
		}
		return admitted;
	}

	private publicationClause(): string {
		return this.throughEventSeq === undefined ? "" : ` AND EXISTS (
			SELECT 1 FROM events published WHERE published.subject_kind='conversation_item'
			 AND published.subject_id=item.item_id AND published.event_type='conversation_item.published' AND published.event_seq<=?
		)`;
	}

	private params(ids: readonly string[]): Array<string | number> {
		return [this.conversationId, ...ids, ...(this.throughEventSeq === undefined ? [] : [this.throughEventSeq])];
	}
}

function parseBody(value: string, itemId: string): JsonValue {
	try { return JSON.parse(value) as JsonValue; }
	catch { throw new Error(`conversation_item_json_invalid: ${itemId}`); }
}
