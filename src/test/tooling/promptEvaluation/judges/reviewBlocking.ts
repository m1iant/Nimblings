import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown> };

/** A clause that sends an unproven or unclear finding to revise. */
const UNCERTAIN_TO_REVISE = [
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
	const ambiguity = reviewers.filter((node) => /ambigu/i.test(String(node.config?.initial_prompt ?? ""))).map((node) => node.graph_node_id);
	const note = `reviewers:${reviewers.map((node) => node.graph_node_id).join(",")};ambiguity:${ambiguity.join(",") || "none"};nodes:${nodes.length}`;
	return bad.length ? { pass: false, reason: `uncertain_to_revise:${bad.map((node) => node.graph_node_id).join(",")};${note}` } : { pass: true, reason: note };
}
