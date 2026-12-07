import type {
	AssistantOutputPart,
	ModelResponse,
	ModelToolCall,
} from "../../model";
import type { JsonValue } from "../../core";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { parseJsonValue } from "../utils";
import { readAssistantMessagePhase, readAssistantMessageRefusal } from "../conversations/messagePhase";
import { parseReasoningItemBody } from "../conversations/reasoningItem";

export type DurableModelResponse = {
	modelCallId: string;
	response: ModelResponse;
	toolCalls: readonly ModelToolCall[];
	pendingToolCalls: readonly ModelToolCall[];
	responseItemIds: readonly string[];
};

/**
 * Rebuilds the latest successful response for one live Turn solely from the
 * normalized ModelCall response range. A pending call is an exact tool_call
 * Item that has no ToolInvocation child; callers may admit only that subset.
 */
export type ReadLatestDurableModelResponseOptions = {
	/**
	 * Context-compaction calls answer an internal summarisation request, never the
	 * Turn's work. Recovery skips them by default so a restart right after a
	 * compaction does not replay the checkpoint text as the model's reply; Captain
	 * opts in because it republishes a missing checkpoint from that call itself.
	 */
	includeContextCompaction?: boolean;
};

export function readLatestDurableModelResponse(
	db: StorageReader,
	turnId: string,
	options: ReadLatestDurableModelResponseOptions = {},
): DurableModelResponse | undefined {
	return readLatestDurableModelResponseInTx(db, turnId, options);
}

/** Compaction calls are named `…_context_compaction[_N][.retry_K]` or referenced by a published checkpoint Item. */
const CONTEXT_COMPACTION_CALL_FILTER_SQL = `
			  AND call.model_call_id NOT GLOB '*_context_compaction*'
			  AND NOT EXISTS (
			    SELECT 1 FROM conversation_items checkpoint
			    WHERE checkpoint.conversation_id=turn_row.conversation_id AND checkpoint.item_kind='system'
			      AND json_extract(checkpoint.json_body, '$.model_call_id')=call.model_call_id
			      AND json_extract(checkpoint.json_body, '$.checkpoint_kind') ='contextCheckpoint'
			  )`;

export function readLatestDurableModelResponseInTx(
	tx: StorageReader,
	turnId: string,
	options: ReadLatestDurableModelResponseOptions = {},
): DurableModelResponse | undefined {
	const call = tx.sqlite
		.prepare(`
			SELECT call.model_call_id, call.usage_json, call.stop_reason,
			       first_item.item_ordinal AS first_ordinal,
			       last_item.item_ordinal AS last_ordinal,
			       turn_row.conversation_id
			FROM model_calls call
			JOIN operations operation ON operation.operation_id=call.model_call_id
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			JOIN conversation_items first_item
			  ON first_item.item_id=call.response_first_item_id
			JOIN conversation_items last_item
			  ON last_item.item_id=call.response_last_item_id
			WHERE call.turn_id=? AND operation.operation_status='finished'
			  AND operation.outcome='success'${options.includeContextCompaction ? "" : CONTEXT_COMPACTION_CALL_FILTER_SQL}
			ORDER BY call.call_ordinal DESC LIMIT 1
		`)
		.get(turnId) as
		| {
				model_call_id: string;
				usage_json: string | null;
				stop_reason: string | null;
				first_ordinal: number;
				last_ordinal: number;
				conversation_id: string;
		  }
		| undefined;
	if (!call) return undefined;

	const rows = tx.sqlite
		.prepare(`
			SELECT item.item_id, item.item_kind, item.text_body, item.json_body,
			       tool.tool_invocation_id
			FROM conversation_items item
			LEFT JOIN tool_invocations tool
			  ON tool.source_tool_call_item_id=item.item_id
			WHERE item.conversation_id=?
			  AND item.item_ordinal BETWEEN ? AND ?
			  AND item.producer_turn_id=?
			ORDER BY item.item_ordinal
		`)
		.all(
			call.conversation_id,
			call.first_ordinal,
			call.last_ordinal,
			turnId,
		) as Array<{
		item_id: string;
		item_kind: string;
		text_body: string | null;
		json_body: string | null;
		tool_invocation_id: string | null;
	}>;
	if (rows.length === 0) {
		throw new Error(`durable_model_response_empty: ${call.model_call_id}`);
	}

	const outputParts: AssistantOutputPart[] = [];
	const toolCalls: ModelToolCall[] = [];
	const pendingToolCallIds = new Set<string>();
	for (const row of rows) {
		if (row.item_kind === "assistant_output") {
			const messagePhase = readAssistantMessagePhase(tx, row.item_id);
			const refusal = readAssistantMessageRefusal(tx, row.item_id);
			outputParts.push({ kind: "assistant_text", text: row.text_body ?? "",
				...(messagePhase ? { message_phase: messagePhase } : {}), ...(refusal ? { refusal: true } : {}) });
			continue;
		}
		if (row.item_kind === "system") {
			// A stored provider reasoning item is part of the durable response, in its original position.
			const reasoning = parseReasoningItemBody(row.json_body);
			if (!reasoning) throw new Error(`durable_model_response_item_invalid: ${call.model_call_id}/${row.item_id}`);
			outputParts.push({ kind: "reasoning", item_id: reasoning.item_id, summary: reasoning.summary,
				...(reasoning.encrypted_content ? { encrypted_content: reasoning.encrypted_content } : {}) });
			continue;
		}
		if (row.item_kind !== "tool_call" || row.json_body === null) {
			throw new Error(
				`durable_model_response_item_invalid: ${call.model_call_id}/${row.item_id}`,
			);
		}
		const body = asRecord(parseJsonValue(row.json_body));
		const modelToolCallId = nonemptyString(body.model_tool_call_id);
		const toolId = nonemptyString(body.tool_id);
		if (!modelToolCallId || !toolId || body.arguments_json === undefined) {
			throw new Error(
				`durable_model_tool_call_invalid: ${call.model_call_id}/${row.item_id}`,
			);
		}
		const toolCall: ModelToolCall = {
			tool_call_id: modelToolCallId,
			tool_id: toolId,
			arguments_json: body.arguments_json as JsonValue,
			...(isRecord(body.provider_metadata)
				? {
						provider_metadata: body.provider_metadata as Record<
							string,
							JsonValue
						>,
					}
				: {}),
		};
		toolCalls.push(toolCall);
		outputParts.push({ kind: "tool_call", tool_call: toolCall });
		if (!row.tool_invocation_id) pendingToolCallIds.add(modelToolCallId);
	}
	const assistantText = outputParts
		.flatMap((part) => (part.kind === "assistant_text" && part.message_phase !== "commentary" ? [part.text] : []))
		.join("");
	const response: ModelResponse = {
		status: "completed",
		...(assistantText.length > 0 ? { assistant_text: assistantText } : {}),
		output_parts: outputParts,
		...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
		...(call.usage_json
			? {
					usage: parseJsonValue(
						call.usage_json,
					) as NonNullable<ModelResponse["usage"]>,
				}
			: {}),
		...(call.stop_reason
			? { stop_reason: call.stop_reason as ModelResponse["stop_reason"] }
			: {}),
	};
	return {
		modelCallId: call.model_call_id,
		response,
		toolCalls,
		pendingToolCalls: toolCalls.filter((call) =>
			pendingToolCallIds.has(call.tool_call_id),
		),
		responseItemIds: rows.map((row) => row.item_id),
	};
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Durable Model response body is invalid.");
	return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonemptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}
