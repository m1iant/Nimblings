import { isJsonObject, safeStringPrefix, type JsonValue } from "../../core";
import type { ConversationItemRow } from "../../storage";
import { parseCurrentModelToolCallItem } from "../../storage";
import { readAgentSourceToolCallsSync, readAgentSpawnSummariesSync } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { ConversationAgentSummaryDTO } from "./conversationContracts";
import type { OperationDTO } from "../operations/operationRouteContracts";
import { materializeUserVisibleToolText } from "../operations/toolDetailMaterialization";

/** Only admitted operations from this transcript may gain delegation summaries.
 * Full prompts continue to use the existing on-demand Operation detail read. */
export function readConversationAgentSummaries(
	context: AppServerContext,
	conversationId: string,
	turns: readonly { turnId: string; items: readonly ConversationItemRow[]; actorId?: string }[],
	operations: Map<string, Map<string, OperationDTO>>,
): Map<string, ConversationAgentSummaryDTO> {
	const summaries = new Map<string, ConversationAgentSummaryDTO>();
	const visibleSourceCalls = new Set<string>();
	for (const turn of turns) {
		const admitted = operations.get(turn.turnId);
		for (const item of turn.items) {
			const tool = item.tool;
			if (tool?.tool_id !== "tool:agent.spawn" ||
				item.conversation_id !== conversationId || item.producer_turn_id !== turn.turnId) continue;
			const operation = admitted?.get(tool.tool_invocation_id);
			if (operation?.operation_kind !== "tool" || operation.tool_id !== "tool:agent.spawn" ||
				operation.operation_id !== tool.tool_invocation_id) continue;
			let summary = summaries.get(tool.tool_invocation_id);
			if (!summary) {
				summary = {
					task_label: "Delegated task",
					prompt_available: false,
					spawn_state: "not_created",
					parent_actor_id: turn.actorId,
					parent_conversation_id: conversationId,
					parent_turn_id: turn.turnId,
				};
				summaries.set(tool.tool_invocation_id, summary);
			}
			if (item.item_kind === "tool_call") visibleSourceCalls.add(tool.tool_invocation_id);
			const call = parseCurrentModelToolCallItem(item);
			if (call?.tool_id !== "tool:agent.spawn") continue;
			applyTaskLabel(summary, call.arguments_json);
		}
	}
	if (summaries.size === 0) return summaries;
	const spawns = context.db.transaction((tx) => {
		const ids = [...summaries.keys()];
		const missing = ids.filter((id) => !visibleSourceCalls.has(id));
		for (const [id, call] of readAgentSourceToolCallsSync(tx, missing, { parent_conversation_id: conversationId })) {
			const summary = summaries.get(id);
			if (summary?.parent_turn_id === call.producer_turn_id) applyTaskLabel(summary, call.arguments_json);
		}
		return readAgentSpawnSummariesSync(tx, ids, { parent_conversation_id: conversationId });
	});
	for (const spawn of spawns) {
		const summary = summaries.get(spawn.agent_spawn_id);
		if (!summary || summary.parent_turn_id !== spawn.parent_turn_id) continue;
		Object.assign(summary, {
			spawn_state: "created",
			parent_actor_id: spawn.parent_actor_id,
			child_actor_id: spawn.child_actor_id,
			child_actor_kind: spawn.child_actor_kind,
			child_teammate_id: spawn.child_teammate_id ?? undefined,
			child_conversation_id: spawn.child_conversation_id,
			child_turn_id: spawn.child_turn_id,
			child_turn_status: spawn.child_turn_status,
			child_started_at: spawn.child_started_at,
			child_terminal_at: spawn.child_terminal_at,
			...(spawn.mode === "background" ? { mode: "background" as const } : {}),
			...(spawn.result_delivered ? { result_delivered: true as const } : {}),
			...(spawn.result_delivery_exhausted ? { result_delivery_exhausted: true as const } : {}),
		});
	}
	return summaries;
}

function applyTaskLabel(summary: ConversationAgentSummaryDTO, value: JsonValue): void {
	if (!isJsonObject(value) || typeof value.prompt !== "string") return;
	const text = materializeUserVisibleToolText(value.prompt).text.trim().replace(/\s+/g, " ");
	summary.prompt_available = true;
	summary.task_label = text.length > 160 ? `${safeStringPrefix(text, 159)}…` : text || "Delegated task";
}
