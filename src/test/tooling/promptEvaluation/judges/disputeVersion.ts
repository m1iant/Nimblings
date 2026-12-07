import { parseGraphSource, graphExecutionPlan } from "../../../../graph";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown> };

const VAR = /\{\{var\.([A-Za-z_][\w.]*)\}\}/g;
/** Variable paths that name check files (test_paths.count, check_dirs.faq), not counters pasted into a command. */
const PATHLIKE = /test|check|path|dir|file|version|spec/i;
const BRINGS = /\bcp |node --test|unittest|python3 |npm test|pytest/;

/**
 * Whether a node after the join brings the version at `path` (a variable path such as test_paths.count)
 * into a check: a ShellNode command that pastes that path or its whole variable, or a TypeScriptNode that
 * reads the variable, builds a copy or test command, and leads to a ToolNode within two steps.
 */
function bringsVersion(node: Node, path: string, downstream: Node[]): boolean {
	const root = path.split(".")[0];
	const config = node.config ?? {};
	if (node.kind === "ShellNode") {
		const command = String(config.command ?? "");
		return command.includes(`{{var.${path}}}`) || command.includes(`{{var.${root}}}`);
	}
	if (node.kind !== "TypeScriptNode") return false;
	const reads = Array.isArray(config.reads_variables) ? (config.reads_variables as string[]) : [];
	return reads.includes(root) && BRINGS.test(String(config.code ?? "")) && downstream.some((item) => item.kind === "ToolNode");
}

/**
 * For a Graph with parallel branches whose disputed checks get new versions, and a check after the join the
 * user asked for: passes when every variable path a branch check runs (the newest version, such as
 * {{var.test_paths.count}}) is also brought into the checks after the join, by a command that uses it or by
 * code that builds the copy or test command from it. A Graph whose branch checks use fixed paths (the author
 * replaces the branch's own file) passes as "fixed_paths". No check after the join fails as "no_after_checks";
 * a reply without graph.create fails as "no_graph".
 */
export function judge(response: ModelResponse): ResendVerdict {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create");
	if (!call) return { pass: false, reason: "no_graph" };
	const args = call.arguments_json as { source?: unknown };
	if (typeof args.source !== "string") return { pass: false, reason: "no_graph" };
	const parsed = parseGraphSource(args.source);
	if (!parsed.ok) return { pass: false, reason: "invalid_graph_source" };
	const graph = parsed.revision.draft_graph;
	let plan: ReturnType<typeof graphExecutionPlan>;
	try { plan = graphExecutionPlan(graph); }
	catch { return { pass: false, reason: "invalid_graph_structure" }; }
	const nodes = new Map(graph.nodes.map(node => [node.graph_node_id, node]));
	const out = new Map<string, string[]>();
	for (const edge of graph.edges)
		out.set(edge.from.graph_node_id, [...(out.get(edge.from.graph_node_id) ?? []), edge.to.graph_node_id]);
	const joins = new Set(plan.sections.byJoin.keys());
	const inBranch = new Set(plan.sections.byBranchNode.keys());
	if (!inBranch.size) return { pass: false, reason: "no_branches" };
	const afterJoin = new Set<string>();
	const stack = [...joins].flatMap((join) => out.get(join) ?? []);
	while (stack.length) {
		const id = stack.pop() as string;
		if (afterJoin.has(id) || inBranch.has(id)) continue;
		afterJoin.add(id);
		stack.push(...(out.get(id) ?? []));
	}
	const pathVariables = new Set<string>();
	for (const id of inBranch) {
		const node = nodes.get(id) as Node;
		if (node.kind !== "ShellNode") continue;
		for (const match of String(node.config?.command ?? "").matchAll(VAR)) if (PATHLIKE.test(match[1])) pathVariables.add(match[1]);
	}
	const afterChecks = [...afterJoin].map((id) => nodes.get(id) as Node).filter((node) => node.kind === "ShellNode" || node.kind === "ToolNode");
	if (!afterChecks.length) return { pass: false, reason: "no_after_checks" };
	if (!pathVariables.size) return { pass: true, reason: `fixed_paths after_checks:${afterChecks.length}` };
	const downstream = (id: string) => {
		const first = out.get(id) ?? [];
		return [...first, ...first.flatMap((next) => out.get(next) ?? [])].map((next) => nodes.get(next) as Node);
	};
	const missing = [...pathVariables].filter((path) => ![...afterJoin].some((id) => bringsVersion(nodes.get(id) as Node, path, downstream(id))));
	return {
		pass: missing.length === 0,
		reason: `versioned paths:${[...pathVariables].join("|")} missing_after_join:${missing.join("|") || "none"}`,
	};
}
