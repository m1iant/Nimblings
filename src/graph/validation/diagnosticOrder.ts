import { withoutClosingPeriod } from "../../core";
import type { GraphDiagnostic, GraphDiagnosticCode } from "../definition/diagnostics";
import type { DraftGraph } from "../definition/types";

/**
 * Errors that name a misdrawn parallel section precisely: the edge that leaves
 * or enters a branch, the node two branches share, the branch with several
 * exits. They come first; fixing one usually removes the errors that follow
 * from it at the same nodes and edges. (A fork that is not a TypeScriptNode is
 * reported too but keeps its place: it is often only a sign of another error.)
 */
const PARALLEL_STRUCTURE_CODES = new Set<GraphDiagnosticCode>([
	"GRAPH_PARALLEL_NO_JOIN",
	"GRAPH_PARALLEL_JOIN_KIND",
	"GRAPH_PARALLEL_JOIN_INPUT",
	"GRAPH_PARALLEL_BRANCH_START",
	"GRAPH_PARALLEL_BRANCH_SHARED",
	"GRAPH_PARALLEL_BRANCH_LEAVES",
	"GRAPH_PARALLEL_BRANCH_ENTERED",
	"GRAPH_PARALLEL_BRANCH_END",
	"GRAPH_PARALLEL_BRANCH_NESTED",
	"GRAPH_PARALLEL_BRANCH_EXIT",
]);

/**
 * General structure errors that a misdrawn parallel section also produces at the
 * same nodes and edges: a merge of steps that run together, a loop the stray
 * edge creates, a node whose edges became mixed. Shown after the parallel error
 * they come from.
 */
const FOLLOW_ON_CODES = new Set<GraphDiagnosticCode>([
	"GRAPH_INPUT_NAME_INVALID",
	"GRAPH_LOOP_MULTIPLE_ENTRIES",
	"GRAPH_LOOP_EXIT_INVALID",
	"GRAPH_JOIN_MIXED",
	"GRAPH_FLOW_JOIN_STUCK",
	"GRAPH_FLOW_DOUBLE_START",
	"GRAPH_FLOW_END_WHILE_RUNNING",
]);

/** Detail keys that only say which section an error belongs to, not where it is. */
const SECTION_KEYS = new Set(["fork", "join"]);

type Place = { nodes: Set<string>; edges: Set<string> };

/** The nodes and edges a diagnostic points at: its ref and the IDs in its details. */
function place(diagnostic: GraphDiagnostic, nodeIds: ReadonlySet<string>, edgeIds: ReadonlySet<string>): Place {
	const found: Place = { nodes: new Set(), edges: new Set() };
	const add = (value: string) => {
		if (nodeIds.has(value)) found.nodes.add(value);
		if (edgeIds.has(value)) found.edges.add(value);
	};
	const collect = (value: unknown) => {
		if (typeof value === "string") add(value);
		else if (Array.isArray(value)) for (const item of value) collect(item);
		else if (value && typeof value === "object")
			for (const [key, item] of Object.entries(value)) {
				// Maps keyed by node ID (a loop's entries, a branch's edges) name nodes by their keys too.
				add(key);
				collect(item);
			}
	};
	if (diagnostic.ref?.graph_node_id) found.nodes.add(diagnostic.ref.graph_node_id);
	if (diagnostic.ref?.edge_id) found.edges.add(diagnostic.ref.edge_id);
	for (const [key, value] of Object.entries(diagnostic.details ?? {})) {
		if (!SECTION_KEYS.has(key)) collect(value);
	}
	return found;
}

function overlaps(left: Place, right: Place): boolean {
	return [...left.nodes].some((id) => right.nodes.has(id)) || [...left.edges].some((id) => right.edges.has(id));
}

function where(diagnostic: GraphDiagnostic): string {
	const ref = diagnostic.ref;
	if (ref?.edge_id) return `edge ${ref.edge_id}`;
	if (ref?.graph_node_id) return `node ${ref.graph_node_id}`;
	return diagnostic.path;
}

/**
 * Lists first the parallel-structure errors that say what to change, then the
 * other diagnostics in their order, then the general structure errors found at
 * the same nodes or edges as one of those parallel errors, each saying which it
 * probably follows from. Nothing is dropped and no diagnostic changes its level;
 * a warning is never marked as following from anything and keeps its wording.
 */
export function orderGraphDiagnostics(diagnostics: readonly GraphDiagnostic[], draft?: DraftGraph): GraphDiagnostic[] {
	const isCause = (diagnostic: GraphDiagnostic) => diagnostic.severity === "error" && PARALLEL_STRUCTURE_CODES.has(diagnostic.code);
	if (!draft || !diagnostics.some(isCause)) return [...diagnostics];
	const nodeIds = new Set(draft.nodes.map((node) => node.graph_node_id));
	const edgeIds = new Set(draft.edges.map((edge) => edge.edge_id));
	const causes = diagnostics.filter(isCause).map((diagnostic) => ({ diagnostic, at: place(diagnostic, nodeIds, edgeIds) }));
	const others: GraphDiagnostic[] = [];
	const after: GraphDiagnostic[] = [];
	for (const diagnostic of diagnostics) {
		if (isCause(diagnostic)) continue;
		if (diagnostic.severity !== "error" || !FOLLOW_ON_CODES.has(diagnostic.code)) {
			others.push(diagnostic);
			continue;
		}
		const at = place(diagnostic, nodeIds, edgeIds);
		const cause = causes.find((candidate) => overlaps(at, candidate.at));
		if (!cause) {
			others.push(diagnostic);
			continue;
		}
		after.push({
			...diagnostic,
			message: `${withoutClosingPeriod(diagnostic.message)}. This probably follows from ${cause.diagnostic.code} at ${where(cause.diagnostic)} above: fix that first, and this error may go away with it`,
			details: { ...diagnostic.details, probably_caused_by: { code: cause.diagnostic.code, ...cause.diagnostic.ref } },
		});
	}
	return [...causes.map((cause) => cause.diagnostic), ...others, ...after];
}
