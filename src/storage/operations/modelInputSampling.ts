import { z } from "zod";
import type { ModelInputItem, ModelRequest } from "../../modelContext";
import type { StorageReader } from "../types";

export const modelInputSampleSchema = z.object({
	version: z.literal(1),
	tool_result_item_ids: z.array(z.string().min(1)).min(1),
}).strict();
export type ModelInputSample = z.infer<typeof modelInputSampleSchema>;

type NormalizedResult = { item_id: string; tool_id: string | null; outcome: string | null };

function normalizedResults(db: StorageReader, conversationId: string, items: readonly ModelInputItem[]): Map<string, NormalizedResult> {
	const refs = [...new Set(items.flatMap(item => item.provenance?.ref ? [item.provenance.ref] : []))];
	if (!refs.length) return new Map();
	const rows = db.sqlite.prepare(`SELECT item.item_id, tool.tool_id, operation.outcome FROM conversation_items item
		LEFT JOIN tool_invocations tool ON tool.result_item_id=item.item_id
		LEFT JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		WHERE item.conversation_id=? AND item.item_kind='tool_result' AND item.item_id IN (SELECT value FROM json_each(?))`)
		.all(conversationId, JSON.stringify(refs)) as NormalizedResult[];
	return new Map(rows.map(row => [row.item_id, row]));
}

/** The final dispatched request only; no body, ordinal watermark, or guessed call-id lookup. */
export function sampleModelInputResults(db: StorageReader, request: ModelRequest, modelCallId: string): ModelInputSample | undefined {
	if (!request.provenance.conversation_id || modelCallId.includes("_context_compaction") ||
		request.input.some(item => item.provenance?.ref === "context-compaction-request")) return undefined;
	const ids = normalizedResults(db, request.provenance.conversation_id, request.input);
	const sampled = [...new Set(request.input.flatMap(item => item.provenance?.ref && ids.has(item.provenance.ref) ? [item.provenance.ref] : []))];
	return sampled.length ? { version: 1, tool_result_item_ids: sampled } : undefined;
}

/** Unknown/legacy results remain unread, except successful terminal AINode framework receipts. */
export function readToolResultInputVisibility(db: StorageReader, conversationId: string, history: readonly ModelInputItem[]): {
	toolResults: ModelInputItem[]; unseen: ModelInputItem[];
} {
	const ids = normalizedResults(db, conversationId, history);
	const toolResults = history.filter(item => item.kind === "tool_result" || item.tool_result || (item.provenance?.ref && ids.has(item.provenance.ref)));
	if (!toolResults.length) return { toolResults, unseen: [] };
	if (!ids.size) return { toolResults, unseen: toolResults };
	// A sampled result already existed when its viewer's starting event was published.
	const publication = db.sqlite.prepare(`SELECT count(DISTINCT subject_id) AS item_count, min(event_seq) AS lower_bound
		FROM events INDEXED BY events_subject_seq_idx
		WHERE subject_kind='conversation_item' AND event_type='conversation_item.published'
		AND subject_id IN (SELECT value FROM json_each(?))`)
		.get(JSON.stringify([...ids.keys()])) as { item_count: number; lower_bound: number | null };
	let rows: Array<{ payload_json: string }>;
	if (publication.item_count !== ids.size || publication.lower_bound === null) {
		// Missing publication facts cannot justify a bound; preserve the full-history read.
		rows = db.sqlite.prepare(`SELECT event.payload_json FROM model_calls call
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			JOIN operations operation ON operation.operation_id=call.model_call_id
			JOIN events event ON event.operation_id=call.model_call_id AND event.event_type='operation.starting'
			WHERE turn_row.conversation_id=? AND operation.operation_status='finished' AND operation.outcome='success'
			AND call.model_call_id NOT GLOB '*_context_compaction*'
			AND json_type(event.payload_json,'$.model_input_sample')='object'
			AND NOT EXISTS (SELECT 1 FROM conversation_items checkpoint
				WHERE checkpoint.conversation_id=turn_row.conversation_id AND checkpoint.item_kind='system'
				AND json_extract(checkpoint.json_body,'$.checkpoint_kind')='contextCheckpoint'
				AND json_extract(checkpoint.json_body,'$.model_call_id')=call.model_call_id)`)
			.all(conversationId) as Array<{ payload_json: string }>;
	} else {
		const bound = publication.lower_bound;
		// Any checkpoint for a candidate viewer must also have been published after the bound.
		const checkpoints = db.sqlite.prepare(`SELECT json_extract(item.json_body,'$.model_call_id') AS model_call_id
			FROM events event INDEXED BY events_event_type_seq_idx
			JOIN conversation_items item ON item.item_id=event.subject_id
			WHERE event.event_type='conversation_item.published' AND event.event_seq>?
			AND event.subject_kind='conversation_item' AND item.conversation_id=? AND item.item_kind='system'
			AND json_extract(item.json_body,'$.checkpoint_kind')='contextCheckpoint'`)
			.all(bound, conversationId) as Array<{ model_call_id: string | null }>;
		const archived = new Set(checkpoints.map(row => row.model_call_id));
		rows = (db.sqlite.prepare(`SELECT call.model_call_id, event.payload_json
			FROM events event INDEXED BY events_event_type_seq_idx
			JOIN model_calls call ON call.model_call_id=event.operation_id
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			JOIN operations operation ON operation.operation_id=call.model_call_id
			WHERE event.event_type='operation.starting' AND event.event_seq>?
			AND turn_row.conversation_id=? AND operation.operation_status='finished' AND operation.outcome='success'
			AND call.model_call_id NOT GLOB '*_context_compaction*'
			AND json_type(event.payload_json,'$.model_input_sample')='object'`)
			.all(bound, conversationId) as Array<{ model_call_id: string; payload_json: string }>)
			.filter(row => !archived.has(row.model_call_id));
	}
	const seen = new Set<string>();
	for (const row of rows) {
		const sample = modelInputSampleSchema.safeParse(JSON.parse(row.payload_json).model_input_sample);
		if (sample.success) for (const id of sample.data.tool_result_item_ids) seen.add(id);
	}
	return { toolResults, unseen: toolResults.filter(item => {
		const result = item.provenance?.ref ? ids.get(item.provenance.ref) : undefined;
		// Only successful terminal acknowledgements have nothing further for the model to read.
		// Their task results keep the independent one-tenth-budget handoff rule.
		if (result?.outcome === "success" && (result.tool_id === "tool:ai_node.complete" || result.tool_id === "tool:ai_node.fail")) return false;
		return !item.provenance?.ref || !ids.has(item.provenance.ref) || !seen.has(item.provenance.ref);
	}) };
}
