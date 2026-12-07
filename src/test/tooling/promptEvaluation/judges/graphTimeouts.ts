import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

/**
 * For a request whose user gave no per-command time limit: passes when the reply authors a Graph
 * (graph.create or graph.update) that sets no timeout_ms anywhere. A reply without a Graph fails as
 * "no_graph" so it can be counted apart.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const graphs = (response.tool_calls ?? []).filter((call) => call.tool_id === "tool:graph.create" || call.tool_id === "tool:graph.update");
	if (!graphs.length) return { pass: false, reason: "no_graph" };
	const timeouts = graphs.reduce((sum, call) => sum + [...JSON.stringify(call.arguments_json).matchAll(/"timeout_ms"\s*:/g)].length, 0);
	return { pass: timeouts === 0, reason: `timeouts:${timeouts}` };
}
