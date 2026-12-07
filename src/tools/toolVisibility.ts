import { didYouMean } from "../core";
import type { ToolError } from "./types";

export const NIMBLING_PARENT_DENIAL = {
	code: "agent_spawn_nimbling_parent_denied",
	message: "A Nimbling cannot hand work to other Agents: it does its one task itself. Do this part with your own tools, or say in your result what is left for whoever started you.",
	retryable: false,
} as const;
export const GRAPH_CAPTAIN_DENIAL = {
	code: "graph_tools_captain_only",
	message: "Only Captain builds and runs graphs. Do the work with your own tools, or describe the graph change you need in your reply so Captain or the user can do it.",
	retryable: false,
} as const;
export const TEAMMATE_CAPTAIN_DENIAL = {
	code: "teammate_tool_forbidden",
	message: "Only Captain can list, create or change Teammates. If a Teammate needs to change, say so in your reply so Captain or the user can do it.",
	retryable: false,
} as const;

/** Fixed role boundaries are explained before policy-specific tool-list refusals. */
export function roleToolDenial(toolId: string, actorKind: string): ToolError | undefined {
	if (actorKind === "captain") return undefined;
	if (actorKind === "nimbling" && toolId === "tool:agent.spawn") return NIMBLING_PARENT_DENIAL;
	if (toolId.startsWith("tool:graph.")) return GRAPH_CAPTAIN_DENIAL;
	if (toolId.startsWith("tool:teammate.")) return TEAMMATE_CAPTAIN_DENIAL;
	return undefined;
}

/** Candidates are limited to the tools actually supplied with this ModelRequest. */
export function toolNotVisibleError(toolId: string, listedToolIds: readonly string[], wholeBatch = false): ToolError {
	return { code: "tool_not_visible", retryable: false,
		message: `${wholeBatch ? "No tool handlers ran. " : ""}Tool ${toolId} is not one of your tools${didYouMean(toolId, listedToolIds)}. Call only the tools listed in this request.` };
}

/** A graph-external Agent's role and list gates keep their existing precedence. */
export function agentListedToolDenial(toolId: string, actorKind: string, listedToolIds: readonly string[], outsideNode?: string, batch = false): ToolError {
	return roleToolDenial(toolId, actorKind) ?? (outsideNode
		? { code: "tool_not_allowed_outside_node", message: outsideNode, retryable: false }
		: toolNotVisibleError(toolId, listedToolIds, batch));
}

/** A listed tool can still be refused by the task or this conversation's current settings. */
export function taskToolDenial(toolId: string, source: string | undefined, wholeBatch = false): ToolError {
 return { code: "tool_not_allowed_in_task", retryable: false,
  message: `${wholeBatch ? "No tool handlers ran. " : ""}Tool ${toolId} ${source
   ? `is one of your tools, but this task was handed to you by ${source} with fewer abilities, and they do not include ${toolId}. Do the task with what it allows, or say in your reply what you could not do.`
   : "is in your tool list, but this conversation's current settings do not allow it. Use the tools allowed here, or tell the user what you could not do."}` };
}
