import { createHash } from "node:crypto";
import type { ToolInvocationRow } from "../../../storage";
import type { ObservedCall } from "./observation";

function normalized(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(normalized).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.entries(value)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, child]) => `${JSON.stringify(key)}:${normalized(child)}`)
			.join(",")}}`;
	return JSON.stringify(value) ?? "undefined";
}

/** Objective repetition proxy: same successful read, arguments and returned content.
 * Changed results and failed reads are excluded. This does not infer user intent.
 */
export function summarizeExecution(
	calls: readonly ObservedCall[],
	tools: readonly ToolInvocationRow[],
) {
	const seen = new Map<string, { id: string; result: string }>();
	const repeats: {
		tool_invocation_id: string;
		first_tool_invocation_id: string;
		tool_id: string;
		input_sha256: string;
	}[] = [];
	const readTools = new Set([
		"tool:file.read",
		"tool:search.glob",
		"tool:search.grep",
		"tool:introspection.query",
		"tool:teammate.list",
		"tool:skill.load",
		"tool:skill.resource.read",
	]);
	for (const tool of [...tools].sort(
		(a, b) => (a.created_event_seq ?? 0) - (b.created_event_seq ?? 0),
	)) {
		if (tool.outcome !== "success" || !readTools.has(tool.tool_id)) continue;
		// Sharing a read between separate actors is not an avoidable repeat in one context.
		const inputHash = createHash("sha256")
			.update(normalized(tool.input_json))
			.digest("hex");
		const key = normalized([
			tool.actor_id,
			tool.conversation_id,
			tool.tool_id,
			inputHash,
		]);
		const first = seen.get(key);
		const result = normalized(tool.result_json);
		if (first?.result === result)
			repeats.push({
				tool_invocation_id: tool.tool_invocation_id,
				first_tool_invocation_id: first.id,
				tool_id: tool.tool_id,
				input_sha256: inputHash,
			});
		else seen.set(key, { id: tool.tool_invocation_id, result });
	}
	const requested = calls.flatMap((call) =>
		(call.response?.tool_calls ?? []).map((tool) => ({
			model_call_id: call.model_call_id,
			tool_call_id: tool.tool_call_id,
			tool_id: tool.tool_id,
		})),
	);
	return {
		model_calls: calls.length,
		model_errors: calls.filter(
			(call) =>
				call.error ||
				["failed", "threw", "stream_without_terminal"].includes(
					call.status ?? "",
				),
		).length,
		requested_tool_calls: requested.length,
		executed_tool_invocations: tools.length,
		tool_errors: tools.filter((tool) =>
			["failure", "invalid", "denied", "cancelled"].includes(
				tool.outcome ?? "",
			),
		).length,
		tool_unknown_outcomes: tools.filter(
			(tool) => !tool.outcome || tool.outcome === "unknown",
		).length,
		requested_without_invocation: requested.filter(
			(call) =>
				!tools.some(
					(tool) =>
						tool.source_model_call_id === call.model_call_id &&
						tool.source_model_tool_call_id === call.tool_call_id,
				),
		),
		repeated_successful_reads: repeats.length,
		repeated_successful_read_details: repeats,
		repetition_definition:
			"Same actor/conversation, tool, normalized arguments and complete successful result. A proxy for redundancy, not an intent judgment; differing results reset the prior observation and are excluded.",
	};
}
