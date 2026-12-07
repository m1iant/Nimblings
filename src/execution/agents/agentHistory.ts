import type { JsonValue } from "../../core";
import {
	type StorageReader, parseJsonValue, parseReasoningItemBody,
	hostedSearchItemText, turnKeepsHistorySql,
	materializeToolResult, readNormalizedToolResultItemSync,
} from "../../storage";
import {
	type ModelInputItem, type ToolResultFollowupSnapshot,
	markToolResultBatch, renderReasoningHistoryItem,
	renderToolResultFollowupsWithin,
} from "../../modelContext";
import {
	historicalItemText, historicalItemContent,
	readTurnHistoryItems,
} from "./teammateHistory";
import { applyContextCheckpointToModelItems } from "../context/contextCheckpointHistory";
import { contextChangeHistoryItem, contextChangesByTurn } from "../context/conversationContext";
import { readUnsettledToolCalls } from "./unsettledToolCalls";

export type AgentTurnRow = {
	turn_id: string;
	input_item_id: string;
	conversation_id: string;
	actor_id: string;
	actor_kind: string;
	execution_teammate_id: string | null;
	status: string;
	/** Null for a Teammate or nimbling answering the user directly without any spawn. */
	agent_spawn_id: string | null;
	/** How this Turn's own spawn hands back its result; null for a Turn no spawn created. */
	mode: "foreground" | "background" | null;
	/** The Turn this one answers directly for the user; a spawn-free direct chat Turn names itself. */
	direct_origin_turn_id: string | null;
};

export function readAgentConversationHistory(
	db: StorageReader,
	turn: AgentTurnRow,
	toolBytes: number,
): ModelInputItem[] {
	const followups = readToolResultFollowups(db, turn.turn_id);
	const followupByItem = new Map<string, ToolResultFollowupSnapshot>([
		...followups.map((followup) => [followup.resultItemId, followup.snapshot] as const),
		...readUnsettledToolCalls(db, turn.turn_id).map((call) => [call.resultItemId, call.snapshot] as const),
	]);
	const turns = db.sqlite
		.prepare(`
		SELECT prior.turn_id, prior.input_item_id
		FROM turns prior JOIN turns current ON current.turn_id=?
		WHERE prior.conversation_id=? AND prior.turn_ordinal<=current.turn_ordinal
		  AND prior.started_at IS NOT NULL
		  AND (prior.turn_id=current.turn_id OR (prior.status IN
		    ('completed','failed','cancelled','interrupted') AND ${turnKeepsHistorySql("prior")}))
		ORDER BY prior.turn_ordinal
	`)
		.all(turn.turn_id, turn.conversation_id) as Array<{
		turn_id: string;
		input_item_id: string;
	}>;
	const seen = new Set<string>();
	const turnByItem = new Map<string, string>();
	const priorTurnIdFor = (row: { item_id: string }) => turnByItem.get(row.item_id) ?? turn.turn_id;
	// A project-instruction change opens the Turn that first saw it, before its input.
	const changes = contextChangesByTurn(db, turn.conversation_id);
	const openers = new Map(turns.flatMap((prior) => {
		const change = changes.get(prior.turn_id);
		return change ? [[prior.input_item_id, change] as const] : [];
	}));
	const rows = turns
		.flatMap((prior) =>
			readTurnHistoryItems(db, prior.turn_id, prior.input_item_id).map((row) => {
				turnByItem.set(row.item_id, prior.turn_id);
				return row;
			}),
		)
		.filter((row) => {
			if (seen.has(row.item_id)) return false;
			seen.add(row.item_id);
			return true;
		});
	const items: ModelInputItem[] = [];
	for (const row of rows) {
		const opener = openers.get(row.item_id);
		if (opener) items.push(contextChangeHistoryItem(opener));
		if (row.item_kind === "tool_call" || row.item_kind === "result_handoff")
			continue;
		const followup = followupByItem.get(row.item_id);
		if (followup) {
			// The snapshot carries its result Item id; the renderer writes it as provenance.ref before the item is marked.
			items.push(...renderToolResultFollowupsWithin([followup], toolBytes));
			continue;
		}
		const reasoning = row.item_kind === "system" ? parseReasoningItemBody(row.json_body) : undefined;
		if (reasoning) {
			items.push(renderReasoningHistoryItem({ turnId: priorTurnIdFor(row), role: "assistant", text: "", itemId: row.item_id, reasoning }, reasoning));
			continue;
		}
		const body = historicalItemText(db, row);
		const content = historicalItemContent(db, row);
		if (!body && !content?.length) continue;
		items.push({
			kind: "history",
			// A hosted web search the model ran is context, not something the user said.
			role_hint: row.item_kind === "assistant_output" ? "assistant" : row.item_kind === "system" && hostedSearchItemText(row.json_body) !== undefined ? "developer" : "user",
			...(row.message_phase ? { message_phase: row.message_phase } : {}),
			layer: "owning_actor_history",
			text: body ?? "",
			...(content ? { content } : {}),
			priority: 8,
			provenance: { component: "messages", ref: row.item_id },
		});
	}
	return applyContextCheckpointToModelItems(db, turn.conversation_id, turn.turn_id, items);
}

export function readToolResultFollowups(
	db: StorageReader,
	turnId: string,
): Array<{ resultItemId: string; errorCode?: string; snapshot: ToolResultFollowupSnapshot }> {
	const rows = db.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id, tool.tool_id,
			       tool.source_model_call_id, tool.source_tool_call_item_id,
			       tool.result_item_id, operation.terminal_at, call_item.json_body AS call_json
			FROM tool_invocations tool
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			JOIN conversation_items call_item
			  ON call_item.item_id=tool.source_tool_call_item_id
			JOIN conversation_items result_item
			  ON result_item.item_id=tool.result_item_id
			WHERE call.turn_id=? AND operation.operation_status IN ('finished','crashed')
			ORDER BY result_item.item_ordinal
		`)
		.all(turnId) as Array<{
		tool_invocation_id: string;
		tool_id: string;
		source_model_call_id: string;
		source_tool_call_item_id: string;
		result_item_id: string;
		call_json: string;
		terminal_at: string;
	}>;
	return rows.map((row) => {
		const call = jsonRecord(parseJsonValue(row.call_json));
		const result = materializeToolResult(
			db,
			readNormalizedToolResultItemSync(db, row.result_item_id),
		);
		const metadata = jsonRecord(
			call.provider_metadata as JsonValue | undefined,
		);
		// Some handlers store diagnostics separately from their structured output.
		// Preserve those actual errors in the model-facing result after reload too.
		const modelText =
			result.modelText ??
			(result.error
				? JSON.stringify(
						{
							summary: result.summary,
							error: result.error,
							...(result.structured === undefined
								? {}
								: { result: result.structured }),
						},
						null,
						2,
					)
				: undefined);
		return {
			resultItemId: row.result_item_id,
			...(result.error ? { errorCode: result.error.code } : {}),
			snapshot: markToolResultBatch({
				resultItemId: row.result_item_id,
				toolCallId: stringValue(call.model_tool_call_id),
				toolId: row.tool_id,
				ok: result.ok,
				...(result.images?.length ? { images: result.images, toolInvocationId: row.tool_invocation_id } : {}),
				summary: result.summary,
				...(modelText === undefined ? {} : { modelText }),
				...(result.structured === undefined
					? {}
					: { structured: result.structured }),
				...(result.contentRefs?.length
					? { contentRefs: result.contentRefs }
					: {}),
				toolArguments: call.arguments_json,
				providerMetadata: {
					...metadata,
					provider_call_id:
						stringValue(metadata.provider_call_id) ??
						stringValue(call.model_tool_call_id) ??
						"",
					provider_tool_name:
						stringValue(metadata.provider_tool_name) ?? row.tool_id,
				},
			}, row.source_model_call_id, row.terminal_at),
		};
	});
}

export function storedItemText(
	text: string | null,
	json: string | null,
): string | undefined {
	if (text !== null) return text;
	if (json === null) return undefined;
	const parsed = parseJsonValue(json);
	const record = jsonRecord(parsed);
	return stringValue(record.text) ?? JSON.stringify(parsed);
}

function jsonRecord(value: JsonValue | undefined): Record<string, JsonValue> {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: {};
}

function stringValue(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}
