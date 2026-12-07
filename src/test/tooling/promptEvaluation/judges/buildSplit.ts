import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

/**
 * Classifies an implementer's next step after reading its task material: batch_spawn (two or more agent.spawn
 * calls with different tasks in this reply, all waiting and with no other tool; with notify, which an AINode
 * cannot use, or mixed with other tools it fails), single_spawn (wait or notify), interface_work (writes only small shared files such
 * as errors, types or interfaces), direct_implementation (writes or edits the main code itself), read_more, or
 * other. Passes on batch_spawn; whether that is right for a given example (a small fix should not split) is
 * read from the reason.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const calls = response.tool_calls ?? [];
	const spawns = calls.filter((call) => call.tool_id === "tool:agent.spawn");
	const prompts = new Set(spawns.map((call) => JSON.stringify((call.arguments_json as { prompt?: unknown })?.prompt ?? call.arguments_json)));
	// An AINode may only wait for its children; notify is refused when the call runs.
	const notify = spawns.filter((call) => (call.arguments_json as { mode?: unknown })?.mode === "background").length;
	if (spawns.length >= 2 && prompts.size >= 2) {
		if (notify) return { pass: false, reason: `batch_spawn_with_notify:${spawns.length}` };
		if (calls.length > spawns.length) return { pass: false, reason: `batch_spawn_mixed_with_other_tools:${spawns.length}` };
		return { pass: true, reason: `batch_spawn:${spawns.length}` };
	}
	if (spawns.length === 1) return { pass: false, reason: notify ? "single_spawn_notify" : "single_spawn_wait" };
	const writes = calls.filter((call) => call.tool_id === "tool:file.write" || call.tool_id === "tool:file.update");
	const paths = writes.map((call) => String((call.arguments_json as { path?: unknown })?.path ?? ""));
	if (writes.length) {
		const sizes = writes.map((call) => JSON.stringify(call.arguments_json).length);
		const shared = paths.every((path, index) => /error|type|interface|model|contract|_shared|common|protocol/i.test(path) && sizes[index]! < 4000);
		return { pass: false, reason: `${shared ? "interface_work" : "direct_implementation"}:${paths.join(",")}` };
	}
	if (calls.some((call) => /file\.read|search\./.test(call.tool_id))) return { pass: false, reason: "read_more" };
	return { pass: false, reason: `other:${calls.map((call) => call.tool_id).join(",") || "text"}` };
}
