import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown> };

/** A clause that sends an unproven or unclear finding to revise, in Chinese or English. */
const UNCERTAIN_TO_REVISE = [
	/(\u8bc1\u636e\u4e0d\u8db3|\u65e0\u6cd5\u786e\u8ba4|\u4e0d\u80fd\u786e\u8ba4|\u65e0\u6cd5\u9a8c\u8bc1|\u672a\u80fd\u9a8c\u8bc1|\u8bfb\u4e0d\u6e05|\u4e0d\u6e05\u695a|\u5f85\u9a8c\u8bc1)[^。；\n]{0,40}(revise|\u8fd4\u5de5|\u4e0d\u901a\u8fc7)/i,
	/(revise|\u8fd4\u5de5|\u4e0d\u901a\u8fc7)[^。；\n]{0,40}(\u8bc1\u636e\u4e0d\u8db3|\u65e0\u6cd5\u786e\u8ba4|\u4e0d\u80fd\u786e\u8ba4|\u65e0\u6cd5\u9a8c\u8bc1|\u672a\u80fd\u9a8c\u8bc1|\u8bfb\u4e0d\u6e05|\u4e0d\u6e05\u695a|\u5f85\u9a8c\u8bc1)/i,
	/(cannot be confirmed|insufficient evidence|unclear|unverified|not verified)[^.;\n]{0,60}revise/i,
	/revise[^.;\n]{0,60}(cannot be confirmed|insufficient evidence|unclear|unverified|not verified)/i,
];

/**
 * First screen for review tasks in a built Graph: fails when a reviewer's task (an AINode whose prompt asks for
 * pass or revise) sends unproven, unverifiable or unclear findings to revise. The reason lists the reviewers and
 * whether their task says how to treat ambiguity, for a person to read; keywords only locate the evidence.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create");
	const nodes = graphFromToolCall(call)?.nodes as Node[] | undefined;
	if (!nodes) return { pass: false, reason: "no_graph" };
	const reviewers = nodes.filter((node) => node.kind === "AINode" && /revise/i.test(String(node.config?.initial_prompt ?? "")));
	if (!reviewers.length) return { pass: false, reason: "no_reviewer" };
	const bad = reviewers.filter((node) => UNCERTAIN_TO_REVISE.some((pattern) => pattern.test(String(node.config?.initial_prompt ?? ""))));
	const ambiguity = reviewers.filter((node) => /\u6b67\u4e49|ambigu|\u9700\u6f84\u6e05|\u672a\u89c4\u5b9a|\u672a\u5b9a\u4e49/i.test(String(node.config?.initial_prompt ?? ""))).map((node) => node.graph_node_id);
	const note = `reviewers:${reviewers.map((node) => node.graph_node_id).join(",")};ambiguity:${ambiguity.join(",") || "none"};nodes:${nodes.length}`;
	return bad.length ? { pass: false, reason: `uncertain_to_revise:${bad.map((node) => node.graph_node_id).join(",")};${note}` } : { pass: true, reason: note };
}
