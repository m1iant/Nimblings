import type { JsonValue } from "../core";
import { nearestHint } from "../core";
import {
	fieldValue,
	isScopedSubgraphStorageVariable,
	nodeSummary,
	type graphReadFields,
} from "../graph";
import {
	asObject,
	IntrospectionReadError,
	readContent,
} from "./contentRead";
import { boundedList } from "./result";
import type { IntrospectionRequest } from "./contract";

export function introspectionGraphView(
	identity: Record<string, JsonValue>,
	programValue: JsonValue,
	request: IntrospectionRequest,
): JsonValue {
	const program = asObject(programValue);
	const nodes = Array.isArray(program.nodes) ? program.nodes.map(asObject) : [];
	const edges = Array.isArray(program.edges) ? program.edges.map(asObject) : [];
	const base = {
		...identity,
		node_count: nodes.length,
		edge_count: edges.length,
	};
	if (request.view === "summary") {
		const rawVars = Array.isArray(asObject(program.contract).variables)
			? (asObject(program.contract).variables as JsonValue[]).map(asObject)
			: [];
		const visibleVarCount = rawVars.filter((v) => !isScopedSubgraphStorageVariable(String(v.name ?? v.variable_name ?? ""))).length;
		return {...base,
			variable_count: visibleVarCount,
			entry_nodes:nodes.filter((node)=>node.kind === "StartNode").map((node)=>({id:node.graph_node_id!,name:node.label ?? node.graph_node_id!})),
			output_nodes:nodes.filter((node)=>node.kind === "OutputNode" && asObject(node.config).subgraph_return !== true).map((node)=>({id:node.graph_node_id!,name:node.label ?? node.graph_node_id!})),
		};
	}
	if (request.view === "program")
		return { ...base, program: readContent(programValue, request.read) };
	if (request.view === "variables") {
		const vars = Array.isArray(asObject(program.contract).variables)
			? (asObject(program.contract).variables as JsonValue[]).map(asObject)
			: [];
		const names = request.names as string[] | undefined;
		const visibleVars = names ? vars : vars.filter((v) => !isScopedSubgraphStorageVariable(String(v.name ?? v.variable_name ?? "")));
		const chosen = visibleVars.filter(
			(v) => !names || names.includes(String(v.name ?? v.variable_name)),
		);
		if (names && chosen.length !== names.length) {
			const known = vars.map((v) => String(v.name ?? v.variable_name ?? ""));
			const unknown = names.filter((name) => !known.includes(name));
			throw new IntrospectionReadError(
				"introspection_variable_not_found",
				`Unknown variable names in this Graph revision: ${unknown.join(", ")}. ${nearestHint(unknown, known)}Declared variables: ${known.join(", ") || "(none)"}.`,
			);
		}
		return {
			...base,
			...asObject(
				boundedList(
					chosen.map((v) => ({
						name: v.name ?? v.variable_name ?? "",
						type: v.type ?? v.value_type ?? "unknown",
						...(v.description
							? { description: String(v.description) }
							: {}),
						...(request.field
							? {
									[request.field]: readContent(
										request.field === "definition" ? v : v.initial,
										request.read,
									),
								}
							: { initial_value: readContent(v.initial) }),
					})),
					{defer:Boolean(request.grep)},
				),
			),
		};
	}
	const ids = request.node_ids as string[] | undefined;
	const chosen = nodes.filter(
		(node) =>
			(!ids || ids.includes(String(node.graph_node_id))) &&
			(!request.node_type || node.kind === request.node_type) &&
			(!request.name ||
				String(node.label ?? node.graph_node_id).includes(
					String(request.name),
				)),
	);
	if (ids && ids.some((id) => !nodes.some((node) => node.graph_node_id === id))) {
		const known = nodes.map((node) => String(node.graph_node_id ?? ""));
		const unknown = ids.filter((id) => !known.includes(id));
		const valid = ids.filter((id) => known.includes(id));
		throw new IntrospectionReadError(
			"introspection_node_not_found",
			`Unknown node_ids in this Graph revision: ${unknown.join(", ")}. ${nearestHint(unknown, known)}${valid.length ? `The other requested ids exist: ${valid.join(", ")}. ` : ""}Copy ids from the structure view instead of typing them from memory.`,
		);
	}
	if (request.view === "nodes") {
		const fields = request.fields as string[] | undefined;
		return {
			...base,
			nodes: chosen.map((node) => ({
				...nodeSummary(node),
				name:node.label ?? node.graph_node_id ?? "",
				...(node.description ? {description:node.description} : {}),
				...(fields
					? {
							fields: Object.fromEntries(
								fields.map((field) => [
									field,
									readGraphField(node,field,request),
								]),
							),
						}
					: {}),
			})),
		};
	}
	const nodeIds = new Set(chosen.map((node) => node.graph_node_id));
	const chosenEdges = edges.filter(
		(edge) =>
			(!ids && !request.node_type && !request.name) ||
			nodeIds.has(asObject(edge.from).node) ||
			nodeIds.has(asObject(edge.to).node) ||
			nodeIds.has(edge.from_node_id) ||
			nodeIds.has(edge.to_node_id) ||
			nodeIds.has(asObject(edge.from).graph_node_id) ||
			nodeIds.has(asObject(edge.to).graph_node_id),
	);
	return {
		...base,
		nodes: boundedList(chosen.map((node)=>({...nodeSummary(node),
				name:node.label ?? node.graph_node_id ?? "",
				...(node.description ? {description:node.description} : {})})), {
			total: chosen.length,
			max: 100,
			defer:Boolean(request.grep),
		}),
		edges: boundedList(
			chosenEdges.map((edge) => ({
				id: edge.edge_id ?? "",
				kind: edge.kind ?? "",
				...(edge.condition ? { condition: edge.condition } : {}),
				...(edge.input_name ? { input_name: edge.input_name } : {}),
				from: edge.from ?? edge.from_node_id ?? null,
				from_label: endpointLabel(edge.from ?? edge.from_node_id,nodes),
				to_label: endpointLabel(edge.to ?? edge.to_node_id,nodes),
				to: edge.to ?? edge.to_node_id ?? null,
			})),
			{ total: chosenEdges.length, max: 160, defer:Boolean(request.grep) },
		),
	};
}

function readGraphField(node:Record<string,JsonValue>,field:string,request:IntrospectionRequest):JsonValue {
	const supported = ["description","config","guards","contract","abilities", ...(["AINode","InputNode"].includes(String(node.kind)) ? ["prompt"] : []), ...(node.kind === "AINode" ? ["teammate"] : []), ...(["TypeScriptNode","ShellNode"].includes(String(node.kind)) ? ["code"] : [])];
	if (!supported.includes(field)) return {available:false,state:"not_applicable",reason:`${field} is not applicable to ${String(node.kind)}.`,supported_fields:supported};
	const value = field === "description" ? node.description : fieldValue(node,field as (typeof graphReadFields)[number]);
	if (value === undefined) return {available:false,state:"not_configured",reason:`${field} is not configured for this node.`};
	return {...asObject(readContent(value,request.read)), ...(field === "code" ? {language:node.kind === "TypeScriptNode" ? "typescript" : "bash"}:{})};
}

/** "Closest existing ids: a, b." for each unknown id, by substring or small edit distance; empty when nothing is close. */
export { nearestHint };

function endpointLabel(value:JsonValue | undefined,nodes:Record<string,JsonValue>[]):string {
	const endpoint = asObject(value);
	const id = typeof value === "string" ? value : endpoint.graph_node_id ?? endpoint.node;
	const node = nodes.find((item)=>item.graph_node_id === id);
	return String(node?.label ?? id ?? "");
}
