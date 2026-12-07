import type { InvokeModelToolCallInput, ToolError, ToolInvocationService } from "../tools";

export type TurnToolCallScope = Pick<InvokeModelToolCallInput,
	"surface" | "provenance" | "effectivePolicy" | "cancellation" | "refusalContext" | "visible_tool_ids"
> & { service: ToolInvocationService };

type TurnToolCall = InvokeModelToolCallInput["tool_call"];
type TurnToolRefusal = { deny: ToolError } | { invalid: ToolError };

/** Owners supply provenance at its original evaluation point. */
export function turnToolCallRequest(scope: TurnToolCallScope, toolCall: TurnToolCall): InvokeModelToolCallInput {
	return {
		tool_call: toolCall,
		surface: scope.surface,
		visible_tool_ids: scope.visible_tool_ids,
		provenance: scope.provenance,
		effectivePolicy: scope.effectivePolicy,
		refusalContext: scope.refusalContext,
		cancellation: scope.cancellation,
	};
}

/** The invocation service captures fields in a fixed order before persistence. */
export function refuseTurnToolCall(
	scope: TurnToolCallScope,
	toolCall: TurnToolCall,
	refusal: () => TurnToolRefusal,
	options: { withCancellation: boolean },
) {
	return scope.service.execute({
		tool_id: toolCall.tool_id,
		input: toolCall.arguments_json,
		surface: scope.surface,
		visible_tool_ids: scope.visible_tool_ids,
		provenance: scope.provenance,
		effectivePolicy: scope.effectivePolicy,
		refusalContext: scope.refusalContext,
		model_tool_call_id: toolCall.tool_call_id,
		...(options.withCancellation ? { cancellation: scope.cancellation } : {}),
		...refusal(),
	});
}

export function invokeTurnToolCall(scope: TurnToolCallScope, toolCall: TurnToolCall) {
	return scope.service.invokeModelToolCall(turnToolCallRequest(scope, toolCall));
}

/** The owner builds the batch synchronously at the original service-call boundary. */
export function invokeTurnSpawnBatch(
	scope: Pick<TurnToolCallScope, "service">,
	requests: () => readonly InvokeModelToolCallInput[],
) {
	return scope.service.invokeModelToolCallBatch(requests());
}
