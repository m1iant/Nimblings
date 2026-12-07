/**
 * The model writes the mode of shell.exec, graph.run and agent.spawn as "foreground" or "background", and nothing else. Leaving it out
 * means foreground. A shell call and an agent spawn are stored as the model wrote them (agent_spawns.mode).
 */

/** "foreground" or "background"; foreground when the mode is left out; undefined for anything else (the tool refuses it). */
export function parseCallMode(value: unknown): "foreground" | "background" | undefined {
	if (value === undefined || value === "foreground") return "foreground";
	if (value === "background") return "background";
	return undefined;
}

/**
 * SQL for "this recorded call asked for a background command", over the call Item (`callItem`, its json_body holds the
 * model's arguments) or, for a direct invocation, the tool row's own input (`toolRow`.direct_input_json). The notice
 * delivery trigger writes the same literal; a test keeps the two equal. A call the user moved to the
 * background (a row in tool_invocation_detachments) counts as well: from then on it is a background command.
 */
export function shellBackgroundCallSql(callItem: string, toolRow: string): string {
	return `(COALESCE(json_extract(${callItem}.json_body, '$.arguments_json.mode'), json_extract(${toolRow}.direct_input_json, '$.mode'))='background'`
		+ ` OR EXISTS (SELECT 1 FROM tool_invocation_detachments moved WHERE moved.tool_invocation_id=${toolRow}.tool_invocation_id))`;
}

/**
 * SQL for "this agent spawn row is a background spawn" (its call ended at admission and its result comes later as a runtime notice),
 * over the agent_spawns row under `spawnAlias`. The delivery trigger in the schema writes the same literal; a test keeps them equal.
 */
export function agentSpawnBackgroundSql(spawnAlias: string): string {
	return `${spawnAlias}.mode='background'`;
}

/** SQL for "this agent spawn row is a foreground spawn": its call ends with the child's result. */
export function agentSpawnForegroundSql(spawnAlias: string): string {
	return `${spawnAlias}.mode='foreground'`;
}
