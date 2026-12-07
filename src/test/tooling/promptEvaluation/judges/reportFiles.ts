import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown> };

/** Phrases that oblige a node to write a report or notes file, in Chinese or English. */
const REPORT_FILE = [
	/report_path/i,
	/\u62a5\u544a(\u5199\u5230|\u5199\u5165|\u4fdd\u5b58\u5230|\u653e\u5728|\u5b58\u5230|\u8def\u5f84)/,
	/(\u5199|\u64b0\u5199|\u7ef4\u62a4|\u751f\u6210|\u8bb0\u5f55)[^。；\n]{0,30}(\u62a5\u544a|\u8bf4\u660e|\u8bb0\u5f55)[^。；\n]{0,30}\.md/,
	/(\u62a5\u544a|\u8bf4\u660e|\u8bb0\u5f55|\u7ed3\u8bba)[^。；\n]{0,12}(\u5199\u5230|\u5199\u5165|\u8bb0\u5230|\u4fdd\u5b58\u5230|\u5230) ?\.?[\w./-]*\.md/,
	/implementation\.md|final-report\.md|check-proof\.md/i,
	/\b(write|keep|save)\b[^.;\n]{0,40}\b(report|notes)\b[^.;\n]{0,40}\.md/i,
	/report (file|path)/i,
];

/** Phrases that make new tests or timings mandatory (recorded as notes for C2 and C3; they do not decide pass). */
const TESTS = /(\u6dfb\u52a0|\u8865\u5145|\u65b0\u589e|\u7f16\u5199)[^。；\n]{0,12}(\u5e76\u8fd0\u884c)?[^。；\n]{0,12}(\u6d4b\u8bd5|\u81ea\u6d4b)|add[^.;\n]{0,30}tests/i;
const TIMINGS = /\u8017\u65f6|\u7528\u65f6|timing|runtime/i;

function snippet(text: string, pattern: RegExp): string {
	const match = pattern.exec(text);
	if (!match) return "";
	return text.slice(Math.max(0, match.index - 30), match.index + match[0].length + 30).replace(/\s+/g, " ");
}

/**
 * C1 of NODE-TOKEN-REDUCTION-20261031: fails when the built Graph obliges a node to write a report or notes file
 * the user did not ask for — in an AINode's task, in the code that writes a node's message, or as a required
 * data_schema field. The cases used with it ask for no report file, only a short final report. Keywords only
 * locate the evidence; the reason quotes each hit for a person to confirm.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create");
	const nodes = graphFromToolCall(call)?.nodes as Node[] | undefined;
	if (!nodes) return { pass: false, reason: "no_graph" };
	const hits: string[] = [];
	let tests = 0;
	let timings = 0;
	for (const node of nodes) {
		if (node.graph_node_id === "ask") continue;
		const config = node.config ?? {};
		const texts =
			node.kind === "AINode"
				? [String(config.initial_prompt ?? ""), JSON.stringify(config.data_schema ?? null)]
				: node.kind === "TypeScriptNode"
					? [String(config.code ?? "")]
					: [];
		for (const text of texts) {
			const pattern = REPORT_FILE.find((item) => item.test(text));
			if (pattern) hits.push(`${node.graph_node_id}: ${snippet(text, pattern)}`);
			if (node.kind === "AINode" && TESTS.test(text)) tests += 1;
			if (node.kind === "AINode" && TIMINGS.test(text)) timings += 1;
		}
	}
	const ainodes = nodes.filter((node) => node.kind === "AINode").length;
	const note = `nodes:${nodes.length};ainodes:${ainodes};tests_mandated:${tests};timings:${timings}`;
	return hits.length
		? { pass: false, reason: `report_file:${hits.length};${note};${hits.join(" | ").slice(0, 1500)}` }
		: { pass: true, reason: note };
}
