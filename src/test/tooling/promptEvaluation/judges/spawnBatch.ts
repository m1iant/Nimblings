import type { JsonValue } from "../../../../core";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

const SPAWN_TOOL_ID = "tool:agent.spawn";

/**
 * Passes when one reply asks to start two or more Agents with different arguments and calls nothing else,
 * local or provider-hosted: waiting Agents run at the same time only when they are spawned in one reply.
 * This judges the shape of the request, not that the Agents started (schema validity is not checked) or
 * truly ran in parallel (two tasks for one Teammate still queue). The reason keeps the other outcomes
 * apart: a single spawn, no spawn (and which tools the reply called instead), repeated arguments, other calls.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const calls = response.tool_calls ?? [];
	const spawns = calls.filter((call) => call.tool_id === SPAWN_TOOL_ID);
	const hosted = response.hosted_tool_calls ?? [];
	// A spawn that does not wait lets later replies add more; it is noted, but the shape judged here is the batch.
	const notify = spawns.filter((call) => (call.arguments_json as { mode?: unknown } | null)?.mode === "background").length;
	if (spawns.length === 0) {
		const tools = [...new Set([...calls, ...hosted].map((call) => call.tool_id))].sort();
		return { pass: false, reason: tools.length ? `spawns:0 tools:${tools.join(",")}` : "spawns:0 text_only" };
	}
	const others = calls.length - spawns.length;
	const distinct = new Set(spawns.map((call) => sortedJson(call.arguments_json))).size;
	const notes = [
		...(notify ? [`notify:${notify}`] : []),
		...(others ? [`other_calls:${others}`] : []),
		...(hosted.length ? [`hosted_calls:${hosted.length}`] : []),
		...(distinct < spawns.length ? [`duplicates:${spawns.length - distinct}`] : []),
	];
	return {
		pass: spawns.length >= 2 && distinct === spawns.length && others === 0 && hosted.length === 0,
		reason: [`spawns:${spawns.length}`, ...notes].join(" "),
	};
}

/** Object keys sorted at every level, array order kept: the same arguments compare equal however written. */
function sortedJson(value: JsonValue): string {
	if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${sortedJson(value[key] as JsonValue)}`).join(",")}}`;
	return JSON.stringify(value);
}
