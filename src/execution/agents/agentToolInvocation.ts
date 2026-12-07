import { agentToolCallScope } from "./agentToolCallScope";
import type { StorageReader } from "../../storage";
import { turnTaskSource } from "../context/turnRefusalContext";
import type { EffectiveAbilityPolicy } from "../../core";
import type { ModelToolCall } from "../../model";
import { toolCallArgumentDenial } from "../../abilityPolicy";
import {
	turnToolCallRequest, refuseTurnToolCall, invokeTurnToolCall, invokeTurnSpawnBatch,
} from "../../turnLoop";
import {
	type ToolInvocationService, type ToolInvocationExecution, type ToolCancellationToken,
	roleToolDenial, agentListedToolDenial, taskToolDenial, rejectModelToolCalls, AGENT_SPAWN_TOOL_ID,
	INPUT_REQUEST_MIXED_BATCH_CODE, INPUT_REQUEST_MIXED_BATCH_MESSAGE,
} from "../../tools";
import { nodeOnlyToolRefusal } from "./teammateConversationRequest";

type AgentToolTurn = { actor_id: string; actor_kind: string; conversation_id: string; turn_id: string };

function agentToolProvenance(input: Pick<Parameters<typeof invokeAgentTool>[0], "sessionId" | "turn" | "modelCallId">) {
	return {
		session_id: input.sessionId,
		actor_id: input.turn.actor_id,
		conversation_id: input.turn.conversation_id,
		turn_id: input.turn.turn_id,
		model_call_id: input.modelCallId,
	};
}

export async function invokeAgentTool(input: {
	refusalContext?: string;
	db: StorageReader;
	service: ToolInvocationService;
	cancellation: ToolCancellationToken;
	toolCall: ModelToolCall;
	turn: AgentToolTurn;
	sessionId: string;
	effectivePolicy: EffectiveAbilityPolicy;
	visibleToolIds: ReadonlySet<string>;
	listedToolIds: readonly string[];
	modelCallId: string;
	mixedQuestionnaire: boolean;
}): Promise<ToolInvocationExecution> {
	const provenance = agentToolProvenance(input);
	const roleDenied = roleToolDenial(input.toolCall.tool_id, input.turn.actor_kind);
	if (roleDenied || !input.visibleToolIds.has(input.toolCall.tool_id)) {
		return refuseTurnToolCall(agentToolCallScope(input, provenance), input.toolCall, () => ({
			deny: agentCallListDenial(input, input.toolCall.tool_id),
		}), { withCancellation: true });
	}
	const denied = toolCallArgumentDenial(input.toolCall, input.service.getSpec(input.toolCall.tool_id), {
		refusalContext: input.refusalContext,
		effectivePolicy: input.effectivePolicy,
		surface: "model_tool_call",
		actorId: input.turn.actor_id,
		conversationId: input.turn.conversation_id,
		turnId: input.turn.turn_id,
		modelCallId: input.modelCallId,
	});
	// Per-call argument denials precede the mixed-questionnaire rule.
	if (denied || input.mixedQuestionnaire) return refuseTurnToolCall(agentToolCallScope(input, provenance), input.toolCall, () => ({
		...(denied ? { deny: denied } : { invalid: {
			code: INPUT_REQUEST_MIXED_BATCH_CODE,
			message: INPUT_REQUEST_MIXED_BATCH_MESSAGE,
			retryable: false,
		} }),
	}), { withCancellation: true });
	return invokeTurnToolCall(agentToolCallScope(input, provenance), input.toolCall);
}

export async function invokeAgentToolBatch(input: {
	refusalContext?: string;
	db: StorageReader;
	service: ToolInvocationService;
	cancellation: ToolCancellationToken;
	toolCalls: readonly ModelToolCall[];
	batchToolCalls: readonly ModelToolCall[];
	turn: AgentToolTurn;
	sessionId: string;
	effectivePolicy: EffectiveAbilityPolicy;
	visibleToolIds: ReadonlySet<string>;
	listedToolIds: readonly string[];
	modelCallId: string;
}): Promise<readonly ToolInvocationExecution[]> {
	const invisible = input.batchToolCalls.find(
		(toolCall) => roleToolDenial(toolCall.tool_id, input.turn.actor_kind) || !input.visibleToolIds.has(toolCall.tool_id),
	);
	const provenance = agentToolProvenance(input);
	const calls = input.toolCalls.map(toolCall => turnToolCallRequest(agentToolCallScope(input, provenance), toolCall));
	if (invisible) return rejectModelToolCalls({
		service: input.service, calls: calls.slice(0, 1),
		rejection: { deny: agentCallListDenial(input, invisible.tool_id, true) },
	});
	// Settle one pending call per lane acquisition; recheck the complete durable batch on resume.
	if (input.batchToolCalls.some(call => call.tool_id !== AGENT_SPAWN_TOOL_ID)) return rejectModelToolCalls({
		service: input.service, calls: calls.slice(0, 1),
		rejection: { invalid: {
			code: "agent_spawn_mixed_batch_invalid",
			message: "No tool handlers ran. Send agent.spawn calls together in their own response; send other tools in a separate response.",
			retryable: false,
		} },
	});
	return invokeTurnSpawnBatch(input, () => calls);
}


function agentCallListDenial(input: {
	db: StorageReader; turn: AgentToolTurn; listedToolIds: readonly string[]; visibleToolIds: ReadonlySet<string>;
}, toolId: string, batch = false) {
	const outsideNode = nodeOnlyToolRefusal(toolId);
	if (!roleToolDenial(toolId, input.turn.actor_kind) && !outsideNode && input.listedToolIds.includes(toolId)) {
		return taskToolDenial(toolId, turnTaskSource(input.db, input.turn.turn_id, input.turn.conversation_id), batch);
	}
	return agentListedToolDenial(toolId, input.turn.actor_kind, input.listedToolIds, outsideNode, batch);
}
