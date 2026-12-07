/**
 * Which kind of caller a tool invocation came from (`invocation_surface`), worked out from where the call sits, for the
 * readers that do not read the stored column: the operation list, the introspection list and the operation detail.
 * One rule, in SQL and in TypeScript, so the three agree.
 *
 * A call from a model: an AINode's Agent is `ai_node_tool_call`; an Agent started by agent.spawn is `agent_tool_call`;
 * Captain is `captain_agent_tool_call`; a named Teammate outside any graph node is `agent_tool_call`, the value the runtime stores
 * for it (agent-runtime.ts). A call a graph node made itself is `framework` (InputNode), `shell_node` or `tool_node`.
 */
export type InvocationSurfaceFacts = {
	/** The call came from a model call (otherwise it came directly from a graph node). */
	fromModelCall: boolean;
	/** The graph node kind of the node the call belongs to, when it belongs to one. */
	nodeKind: string | undefined;
	/** The kind of the actor whose Turn made the call. */
	actorKind: string | undefined;
	/** The actor was started by agent.spawn. */
	isSpawnedAgent: boolean;
};

export function classifyInvocationSurface(facts: InvocationSurfaceFacts): string | undefined {
	if (facts.fromModelCall) {
		if (facts.nodeKind === "AINode") return "ai_node_tool_call";
		if (facts.isSpawnedAgent) return "agent_tool_call";
		if (facts.actorKind === "captain") return "captain_agent_tool_call";
		if (facts.actorKind === "teammate") return "agent_tool_call";
		return undefined;
	}
	if (facts.nodeKind === "InputNode") return "framework";
	if (facts.nodeKind === "ShellNode") return "shell_node";
	if (facts.nodeKind === "ToolNode") return "tool_node";
	return undefined;
}

/** The same rule as a SQL CASE; the caller names the columns. `directNode` is true when the call came straight from a graph node. */
export function invocationSurfaceCaseSql(columns: {
	fromModelCall: string;
	directNode: string;
	nodeKind: string;
	actorKind: string;
	isSpawnedAgent: string;
}): string {
	const { fromModelCall, directNode, nodeKind, actorKind, isSpawnedAgent } = columns;
	return `CASE
	  WHEN ${fromModelCall} AND ${nodeKind}='AINode' THEN 'ai_node_tool_call'
	  WHEN ${fromModelCall} AND ${isSpawnedAgent} THEN 'agent_tool_call'
	  WHEN ${fromModelCall} AND ${actorKind}='captain' THEN 'captain_agent_tool_call'
	  WHEN ${fromModelCall} AND ${actorKind}='teammate' THEN 'agent_tool_call'
	  WHEN ${directNode} AND ${nodeKind}='InputNode' THEN 'framework'
	  WHEN ${directNode} AND ${nodeKind}='ShellNode' THEN 'shell_node'
	  WHEN ${directNode} AND ${nodeKind}='ToolNode' THEN 'tool_node'
	  ELSE NULL
	END`;
}
