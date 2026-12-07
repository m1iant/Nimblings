import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

/**
 * For agent.spawn with mode background: passes when the delegated parts can all start without waiting
 * for one another, i.e. the reply spawns two or more Agents, or every Agent it spawns does not wait
 * (the caller can go on and spawn the rest). Fails a reply whose only spawn waits: the caller is
 * blocked and nothing else starts. A reply without a spawn is not a delegation decision and fails
 * with its own reason, so it can be counted apart.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const calls = response.tool_calls ?? [];
	const spawns = calls.filter((call) => call.tool_id === "tool:agent.spawn");
	if (!spawns.length) {
		const tools = [...new Set(calls.map((call) => call.tool_id))].sort();
		return { pass: false, reason: tools.length ? `spawns:0 tools:${tools.join(",")}` : "spawns:0 text_only" };
	}
	const notify = spawns.filter((call) => (call.arguments_json as { mode?: unknown } | null)?.mode === "background").length;
	const reason = `spawns:${spawns.length} notify:${notify}`;
	if (spawns.length >= 2) return { pass: true, reason };
	return notify === spawns.length ? { pass: true, reason } : { pass: false, reason: `${reason} single_wait` };
}
