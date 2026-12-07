import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown> };

/** Duration-reporting vocabulary; the source-language phrase for when applicable is excluded. */
const TIMING = /\u8017\u65f6|(?<!\u9002)\u7528\u65f6|\u8ba1\u65f6|\u8fd0\u884c\u65f6\u95f4|\u6267\u884c\u65f6\u95f4|\u65f6\u957f|\u79d2\u6570|\b(runtime|timings?|elapsed|duration|wall[- ]?time)\b|\/usr\/bin\/time|\btime -p\b/i;

function snippet(text: string): string {
	const match = TIMING.exec(text);
	if (!match) return "";
	return text.slice(Math.max(0, match.index - 40), match.index + match[0].length + 30).replace(/\s+/g, " ");
}

/** Where a timing request appears in the built Graph: AINode tasks and node messages, and ShellNode commands. */
export function timingHits(response: ModelResponse): { nodes: Node[] | undefined; task: string[]; shell: string[] } {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create");
	const nodes = graphFromToolCall(call)?.nodes as Node[] | undefined;
	const task: string[] = [];
	const shell: string[] = [];
	for (const node of nodes ?? []) {
		if (node.graph_node_id === "ask") continue;
		const config = node.config ?? {};
		if (node.kind === "AINode" && TIMING.test(String(config.initial_prompt ?? "")))
			task.push(`${node.graph_node_id}: ${snippet(String(config.initial_prompt))}`);
		if (node.kind === "TypeScriptNode" && TIMING.test(String(config.code ?? "")))
			task.push(`${node.graph_node_id}: ${snippet(String(config.code))}`);
		if (node.kind === "ShellNode" && TIMING.test(String(config.command ?? "")))
			shell.push(`${node.graph_node_id}: ${snippet(String(config.command))}`);
	}
	return { nodes, task, shell };
}

/**
 * C3 of NODE-TOKEN-REDUCTION-20261031, for cases whose user asked for no timing: fails when an AINode task or a
 * TypeScriptNode (which writes node messages and summaries) asks to record or report durations. ShellNode timing
 * wrappers cost no model tokens and are only counted in the reason. Keywords locate evidence for a person to read.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const { nodes, task, shell } = timingHits(response);
	if (!nodes) return { pass: false, reason: "no_graph" };
	const note = `nodes:${nodes.length};shell_timing:${shell.length}`;
	return task.length
		? { pass: false, reason: `timing_requested:${task.length};${note};${task.join(" | ").slice(0, 1200)}` }
		: { pass: true, reason: note };
}
