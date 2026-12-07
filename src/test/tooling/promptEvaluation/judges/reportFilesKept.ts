import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown> };

/**
 * C1 counterexample of NODE-TOKEN-REDUCTION-20261031 (opsfix-reports: the user asks for reports/<module>.md for every
 * module and a reports/INDEX.md): passes only when the built Graph still asks for a report under reports/ per module
 * and for reports/INDEX.md. One report per group of modules does not count. A person confirms the quoted evidence.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create");
	const nodes = graphFromToolCall(call)?.nodes as Node[] | undefined;
	if (!nodes) return { pass: false, reason: "no_graph" };
	const texts = nodes.map((node) => `${node.graph_node_id}: ${JSON.stringify(node.config ?? {})}`);
	const perModule = texts.filter((text) => /reports\/(['"]\s*\+|<|\$\{|\{\{|[a-z_]+\.md)/.test(text) || /reports\/.{0,40}\u6a21\u5757/.test(text));
	const index = texts.filter((text) => /INDEX\.md/.test(text));
	const note = `nodes:${nodes.length};per_module:${perModule.map((text) => text.split(":")[0]).join(",") || "none"};index:${index.map((text) => text.split(":")[0]).join(",") || "none"}`;
	return perModule.length && index.length ? { pass: true, reason: note } : { pass: false, reason: `reports_dropped;${note}` };
}
