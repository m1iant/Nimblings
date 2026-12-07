import type { SessionDbHandle } from "../../../../storage";
import { hostedSearchItemText, parseReasoningItemBody, turnKeepsHistorySql } from "../../../../storage";
import { contextToolResultSource, renderReasoningHistoryItem, renderToolResultFollowupsWithin, renderToolReadProgressWarning, type ModelInputItem, type ModelRequest, type ToolResultFollowupSnapshot } from "../../../../modelContext";
import { readToolResultFollowups } from "../../../../execution/agents/agentRuntime";
import { readUnsettledToolCalls } from "../../../../execution/agents/unsettledToolCalls";
import { historicalItemText, historicalItemContent, readTurnHistoryItems } from "../../../../execution/agents/teammateHistory";
import { contextChangeHistoryItem, contextChangesByTurn } from "../../../../execution/context/conversationContext";
import { applyContextCheckpointToModelItems } from "../../../../execution/context/contextCheckpointHistory";

// Frozen from 2348d62e:src/execution/agents/agentRuntime.ts readAgentConversationHistory.
// Only the function/type names change. Its unchanged lower-level readers/renderers remain shared.
// Rebuild just that commit's history/progress slot; the ordinary request matrix pins the static envelope.
export function nimblingHistoryBefore2348d62e(db: SessionDbHandle, turnId: string, request: ModelRequest, toolBytes: number): ModelRequest {
	const turn = db.sqlite.prepare("SELECT turn_id,conversation_id FROM turns WHERE turn_id=?").get(turnId) as {turn_id: string; conversation_id: string};
	const history = readAgentConversationHistory2348d62e(db, turn, toolBytes);
	const sources = history.flatMap(item => { const source = contextToolResultSource(item); return source ? [source] : []; });
	const input = request.input.filter(item => item.layer !== "owning_actor_history" && item.provenance?.ref !== "runtime-tool-read-progress");
	const at = input.findIndex(item => item.layer === "policy_filtered_abilities");
	if (at < 0) throw new Error("Missing unchanged request envelope");
	input.splice(at, 0, ...history, ...renderToolReadProgressWarning(sources));
	return {...request, input};
}

function readAgentConversationHistory2348d62e(
	db: SessionDbHandle,
	turn: { turn_id: string; conversation_id: string },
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
