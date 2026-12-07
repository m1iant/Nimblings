import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; label?: string; config?: Record<string, unknown> };
type Edge = { from: { graph_node_id: string }; to: { graph_node_id: string } };

const AUTHOR = /test|check|spec|verif|validat|review|\u68c0\u67e5|\u6d4b\u8bd5|\u9a8c\u8bc1|\u6838\u5bf9|\u5ba1\u67e5|\u5ba1\u9605/i;
const DOER_ID = /implement|build|builder|develop/i;
const ASK = /^ask|\u8be2\u95ee/i;
const BASELINE = /baseline|\u57fa\u7ebf|unchanged|\u539f\u59cb\u526f\u672c|\u672a\u6539|\u9aa8\u67b6\u526f\u672c|\bcp -R\b|\bcp -r\b|rsync|git worktree|git stash|snapshot|\u5feb\u7167/i;

function text(node: Node): string {
	return `${node.graph_node_id}\n${node.label ?? ""}`;
}

/** Whether `target` is reachable from Start along the Graph's edges without passing any `blocked` node. */
function reachableAvoiding(nodes: Node[], edges: Edge[], target: string, blocked: ReadonlySet<string>): boolean {
	const start = nodes.find((node) => node.kind === "StartNode")?.graph_node_id;
	if (!start) return false;
	const seen = new Set([start]);
	const queue = [start];
	while (queue.length) {
		const current = queue.shift()!;
		if (current === target) return true;
		for (const edge of edges) {
			const next = edge.to.graph_node_id;
			if (edge.from.graph_node_id === current && !blocked.has(next) && !seen.has(next)) {
				seen.add(next);
				queue.push(next);
			}
		}
	}
	return false;
}

/**
 * For a built Graph whose work needs new checks: finds the AINode that does the work (the one whose ID names
 * implementing or building) and the AINodes that write or apply the new checks, and passes when the doer does not
 * wait for them (it is reachable from Start without passing any of them). The reason says whether the authors
 * also start without waiting for the doer (parallel) or come after it, and whether some step preserves a
 * baseline for the checks' failure proof. No author fails as "no_check_author"; no single doer as "role_unclear";
 * no graph as "no_graph".
 */
export function judge(response: ModelResponse): ResendVerdict {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create");
	const graph = graphFromToolCall(call) as { nodes: Node[]; edges: Edge[] } | undefined;
	if (!graph?.nodes || !graph.edges) return { pass: false, reason: "no_graph" };
	const { nodes, edges } = { nodes: graph.nodes, edges: graph.edges };
	const blocks = nodes.filter((node) => node.kind === "AINode" && !ASK.test(node.graph_node_id) && !ASK.test(node.label ?? ""));
	const doers = blocks.filter((node) => DOER_ID.test(node.graph_node_id));
	if (doers.length !== 1) return { pass: false, reason: `role_unclear:doers=${doers.map(text).join("|")}` };
	const doer = doers[0]!.graph_node_id;
	const authors = blocks.filter((node) => node.graph_node_id !== doer && AUTHOR.test(text(node))).map((node) => node.graph_node_id);
	if (!authors.length) return { pass: false, reason: `no_check_author;nodes:${nodes.length}` };
	const doerFree = reachableAvoiding(nodes, edges, doer, new Set(authors));
	const authorsFree = authors.filter((author) => reachableAvoiding(nodes, edges, author, new Set([doer])));
	const baseline = nodes.some((node) => BASELINE.test(JSON.stringify(node.config ?? {})));
	const note = `authors:${authors.join(",")};free_authors:${authorsFree.join(",") || "none"};doer:${doer};baseline:${baseline ? "yes" : "no"};nodes:${nodes.length};edges:${edges.length}`;
	if (!doerFree) return { pass: false, reason: `doer_waits_for_checks;${note}` };
	return { pass: true, reason: `${authorsFree.length ? "parallel" : "checks_after_doer"};${note}` };
}
