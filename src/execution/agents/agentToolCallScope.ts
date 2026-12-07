import type { TurnToolCallScope } from "../../turnLoop";

export function agentToolCallScope(
	input: Pick<TurnToolCallScope, "service" | "effectivePolicy" | "cancellation" | "refusalContext"> & { listedToolIds: readonly string[] },
	provenance: TurnToolCallScope["provenance"],
): TurnToolCallScope {
	return {
		service: input.service,
		surface: "agent_tool_call",
		visible_tool_ids: input.listedToolIds,
		provenance,
		get effectivePolicy() { return input.effectivePolicy; },
		get cancellation() { return input.cancellation; },
		get refusalContext() { return input.refusalContext; },
	};
}
