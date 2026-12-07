/** Error code returned when a model mixes `agent.spawn` calls with other tools in one response. */
export const AGENT_SPAWN_MIXED_BATCH_CODE = "agent_spawn_mixed_batch_invalid";

/** Model-visible text for that error; every caller builds its own error object with it. */
export const AGENT_SPAWN_MIXED_BATCH_MESSAGE = "No tool handlers ran. Send agent.spawn calls together in their own response; send other tools in a separate response.";
