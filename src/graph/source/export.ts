import { Document, isMap, isScalar, Pair, Scalar, type YAMLMap } from "yaml";
import type { AuthoredGraphRevision, GraphEdge, GraphNode } from "../definition/types";
import { CONFIG_ORDER, GRAPH_SOURCE_CODE_FIELDS, GRAPH_SOURCE_YAML_WRITE_OPTIONS, tidyEmptyEdgeValues } from "./format";

/** One-line nodes and edges up to this many characters; longer ones and every code field get their own lines. */
const FLOW_MAX_CHARS = 150;

export type GraphSourceExportResult = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Write a revision in the Graph source format, for an internally constructed or restored Graph without source text, or
 * for reading. Node IDs are kept as they are; edge IDs are not written, since the source names an edge by its ends.
 */
export function exportGraphSource(revision: AuthoredGraphRevision): GraphSourceExportResult {
	const draft = revision.draft_graph;
	const nodes: Record<string, unknown> = {};
	for (const node of draft.nodes) {
		const written = nodeFields(node);
		if (!written.ok) return written;
		nodes[node.graph_node_id] = written.fields;
	}
	const edges: Record<string, unknown> = {};
	for (const edge of draft.edges) {
		const written = edgeValue(edge);
		if (!written.ok) return written;
		const key = `${edge.from.graph_node_id} > ${edge.to.graph_node_id}`;
		if (key in edges) return { ok: false, reason: `Two edges join ${key}; the source format holds one edge per pair of nodes.` };
		edges[key] = written.value;
	}
	const variables: Record<string, unknown> = {};
	for (const variable of draft.contract.variables) {
		const { name, ...rest } = variable;
		variables[name] = rest;
	}
	// Teammate refs no node binds are listed on their own, so reading the source back keeps them.
	const bound = new Set(draft.nodes.map((node) => (node as { teammate_ref?: { teammateId: string } }).teammate_ref?.teammateId));
	const teammates = draft.contract.teammate_refs.map((ref) => ref.teammateId).filter((id) => !bound.has(id));
	const doc = new Document({
		name: revision.name,
		execution_profile: revision.execution_profile,
		...(draft.contract.variables.length ? { variables } : {}),
		...(teammates.length ? { teammates: teammates } : {}),
		nodes,
		edges,
	});
	const root = doc.contents as YAMLMap;
	for (const pair of root.items as Pair<Scalar, unknown>[]) {
		const key = String(pair.key.value);
		if (key === "execution_profile") (pair.value as YAMLMap).flow = true;
		if (key === "variables" || key === "nodes" || key === "edges")
			for (const item of (pair.value as YAMLMap).items as Pair<Scalar, unknown>[]) styleEntry(item);
	}
	// An unnamed, unconditional edge has no value: its line ends at the colon. Only top-level entries of edges are two spaces in, so no
	// line of a block text (indented further) is touched.
	return { ok: true, text: tidyEmptyEdgeValues(doc.toString(GRAPH_SOURCE_YAML_WRITE_OPTIONS)) };
}

function styleEntry(pair: Pair<Scalar, unknown>) {
	const value = pair.value;
	if (!isMap(value)) return;
	let multiline = false;
	const visit = (node: unknown, field?: string) => {
		if (isMap(node)) for (const item of node.items as Pair<Scalar, unknown>[]) visit(item.value, String(item.key.value));
		else if (isScalar(node) && typeof node.value === "string") {
			if (field && GRAPH_SOURCE_CODE_FIELDS.has(field)) {
				multiline = true;
				node.type = node.value.includes("\r") ? Scalar.QUOTE_DOUBLE : Scalar.BLOCK_LITERAL;
			} else if (node.value.includes("\n")) multiline = true;
		}
	};
	visit(value);
	const oneLine = JSON.stringify(value.toJSON());
	if (!multiline && oneLine.length <= FLOW_MAX_CHARS) value.flow = true;
	else for (const item of value.items as Pair<Scalar, unknown>[]) if (isMap(item.value) && JSON.stringify(item.value.toJSON()).length <= FLOW_MAX_CHARS) item.value.flow = true;
}

function nodeFields(node: GraphNode): { ok: true; fields: Record<string, unknown> } | { ok: false; reason: string } {
	const { graph_node_id: graphNodeId, kind, config, ...rest } = node as GraphNode & { config?: Record<string, unknown>; teammate_ref?: { teammateId: string } };
	const fields: Record<string, unknown> = { kind };
	for (const field of ["label", "description", "loop_label"] as const) if (rest[field] !== undefined) fields[field] = rest[field];
	if (rest.teammate_ref) fields.teammate = rest.teammate_ref.teammateId;
	const entries = Object.entries(config ?? {}).filter(
		([field]) => !(kind === "OutputNode" && field === "subgraph_return"),
	);
	for (const [field] of entries) if (!CONFIG_ORDER.includes(field)) return { ok: false, reason: `Node ${graphNodeId} sets config.${field}, which the source format does not hold.` };
	for (const field of CONFIG_ORDER) {
		const value = (config as Record<string, unknown> | undefined)?.[field];
		if (value === undefined || (kind === "AINode" && field === "context_mode" && value === "fresh")) continue;
		fields[field] = value;
	}
	for (const field of ["incoming_contract", "input_guard", "output_guard", "ability_request"] as const) if (rest[field] !== undefined) fields[field] = rest[field];
	return { ok: true, fields };
}

function edgeValue(edge: GraphEdge): { ok: true; value: unknown } | { ok: false; reason: string } {
	const condition = edge.condition;
	const fields = {
		...(edge.input_name && edge.input_name !== edge.from.graph_node_id ? { input: edge.input_name } : {}),
		...(condition?.kind === "decision_case" ? { case: condition.value } : {}),
		...(condition?.kind === "default" ? { default: true } : {}),
		...(condition?.kind === "boolean" ? { when: true } : {}),
		...(edge.label !== undefined && !(condition?.kind === "decision_case" && edge.label === condition.value) ? { label: edge.label } : {}),
	};
	return { ok: true, value: Object.keys(fields).length ? fields : null };
}
