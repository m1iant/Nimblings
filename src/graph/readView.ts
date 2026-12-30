import { z } from "zod";
import { inlineReadableValue, type JsonValue } from "../core";
import { utf8PrefixWithinByteLimit } from "../core";

export const graphReadFields = [
	"prompt",
	"code",
	"config",
	"guards",
	"contract",
	"abilities",
	"teammate",
] as const;
export const GraphReadOptionsSchema = z
	.object({
		view: z.enum(["structure", "nodes", "metadata"]).optional(),
		node_ids: z.array(z.string().min(1)).min(1).max(8).optional(),
		fields: z.array(z.enum(graphReadFields)).min(1).max(8).optional(),
		include_hashes: z.boolean().optional(),
		node_offset: z.number().int().nonnegative().optional(),
		edge_offset: z.number().int().nonnegative().optional(),
		content_offset: z.number().int().nonnegative().optional(),
	})
	.strict()
	.superRefine((value, ctx) => {
		if (value.view === "nodes" && !value.node_ids)
			ctx.addIssue({
				code: "custom",
				message: "nodes view requires node_ids.",
			});
		if (
			value.view !== "nodes" &&
			(value.node_ids || value.fields || value.content_offset !== undefined)
		)
			ctx.addIssue({
				code: "custom",
				message: "node_ids, fields and content_offset require view:nodes.",
			});
		if (
			value.view !== undefined &&
			value.view !== "structure" &&
			(value.node_offset !== undefined || value.edge_offset !== undefined)
		)
			ctx.addIssue({
				code: "custom",
				message: "node_offset and edge_offset require structure view.",
			});
		if (
			value.content_offset !== undefined &&
			(value.node_ids?.length !== 1 || value.fields?.length !== 1)
		)
			ctx.addIssue({
				code: "custom",
				message: "content_offset requires exactly one node and one field.",
			});
	});
export type GraphReadOptions = z.infer<typeof GraphReadOptionsSchema>;
export const graphReadOptionProperties: Record<string, JsonValue> = {
	view: { type: "string", enum: ["structure", "nodes", "metadata"] },
	node_ids: {
		type: "array",
		minItems: 1,
		maxItems: 8,
		items: { type: "string", minLength: 1 },
	},
	fields: {
		type: "array",
		minItems: 1,
		maxItems: 8,
		items: { type: "string", enum: [...graphReadFields] },
	},
	include_hashes: {
		type: "boolean",
		description:
			"Explicitly request revision hashes when the full replacement or restore protocol requires them.",
	},
	node_offset: { type: "integer", minimum: 0 },
	edge_offset: { type: "integer", minimum: 0 },
	content_offset: {
		type: "integer",
		minimum: 0,
		description:
			"Only for one large node field; copy the returned next_read arguments.",
	},
};

type ObjectValue = Record<string, JsonValue>;
export function graphObject(value: unknown): ObjectValue {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as ObjectValue)
		: {};
}
function rows(value: unknown): ObjectValue[] {
	return Array.isArray(value) ? value.map(graphObject) : [];
}
function brief(value: unknown, max = 100): string | undefined {
	return typeof value === "string"
		? Array.from(value.replace(/\s+/g, " ")).slice(0, max).join("")
		: undefined;
}
function textSize(value: string) {
	return { chars: Array.from(value).length, bytes: Buffer.byteLength(value) };
}
function summary(value: JsonValue): ObjectValue {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	// The preview lists fields as `key: value` with strings as written, so a config holding
	// code or a JSON template is not escaped once more on its way into the preview.
	return { ...textSize(text), preview: brief(typeof value === "string" ? value : inlineReadableValue(value), 60) ?? "" };
}
export function fieldValue(
	node: ObjectValue,
	field: (typeof graphReadFields)[number],
): JsonValue | undefined {
	const config = graphObject(node.config);
	switch (field) {
		case "prompt":
			return config.initial_prompt ?? config.prompt;
		case "code":
			return config.code ?? config.command;
		case "config":
			return node.config;
		case "guards":
			return {
				input: node.input_guard ?? null,
				output: node.output_guard ?? null,
			};
		case "contract":
			return node.incoming_contract;
		case "abilities":
			return node.ability_request;
		case "teammate":
			return node.teammate_ref;
	}
}
export function nodeSummary(node: ObjectValue): ObjectValue {
	const content: ObjectValue = {};
	for (const field of ["prompt", "code"] as const) {
		const value = fieldValue(node, field);
		if (value !== undefined) content[field] = summary(value);
	}
	if (
		!Object.keys(content).length &&
		Object.keys(graphObject(node.config)).length
	)
		content.config = summary(node.config!);
	return {
		id: node.graph_node_id!,
		type: node.kind!,
		name: brief(node.label) ?? String(node.graph_node_id),
		...(node.description ? { description: brief(node.description, 240)! } : {}),
		...(Object.keys(content).length ? { content } : {}),
		...(node.input_guard || node.output_guard
			? {
					guards: {
						input: Boolean(node.input_guard),
						output: Boolean(node.output_guard),
					},
				}
			: {}),
		...(node.subgraph_origin ? { subgraph_origin: node.subgraph_origin } : {}),
		...(node.subgraph_boundary ? { subgraph_boundary: node.subgraph_boundary } : {}),
	};
}

/** A behavioral view for people and models. Never copy storage rows into this result. */
export function inspectGraphView(input: {
	identity: ObjectValue;
	program: JsonValue;
	options?: GraphReadOptions;
	metadata?: ObjectValue;
	hashes?: ObjectValue;
	continuation?: (args: ObjectValue) => ObjectValue;
}): ObjectValue {
	const options = input.options ?? {},
		program = graphObject(input.program);
	const nodes = rows(program.nodes),
		edges = rows(program.edges);
	const identity = input.identity;
	const continuation = input.continuation ?? ((args: ObjectValue) => args);
	const result: ObjectValue = {
		...identity,
		view: options.view ?? "structure",
		node_count: nodes.length,
		edge_count: edges.length,
		program_bytes: Buffer.byteLength(JSON.stringify(program)),
	};
	if (options.include_hashes && input.hashes) result.hashes = input.hashes;
	if (options.view === "metadata") return { ...result, ...input.metadata };
	if (options.view === "nodes") return nodesView(result, nodes, options, identity, continuation);
	return structureView(result, nodes, edges, program, options, identity, continuation);
}

/** At most this many bytes of field values across one nodes read; a larger value is summarized with a next_read. */
const NODES_CONTENT_BYTES = 4 * 1024;
/** At most this many bytes of one field's value, inline or per content_offset page. */
const FIELD_CONTENT_MAX_BYTES = 4096;
/** One structure page: at most this many nodes and edges, then fewer until the result fits STRUCTURE_MAX_BYTES. */
const STRUCTURE_NODES_PER_PAGE = 40;
const STRUCTURE_EDGES_PER_PAGE = 60;
const STRUCTURE_MAX_BYTES = 10 * 1024;

/** view "nodes": the asked nodes with the asked fields, each within the byte limits. */
function nodesView(
	result: ObjectValue,
	nodes: ObjectValue[],
	options: GraphReadOptions,
	identity: ObjectValue,
	continuation: (args: ObjectValue) => ObjectValue,
): ObjectValue {
	const ids = [...new Set(options.node_ids!)];
	const missing = ids.filter(
		(id) => !nodes.some((node) => node.graph_node_id === id),
	);
	if (missing.length)
		throw new Error(
			`Unknown Graph node IDs: ${missing.join(", ")}. Read structure for valid IDs.`,
		);
	let remaining = NODES_CONTENT_BYTES;
	result.nodes = ids.map((id) => {
		const node = nodes.find((node) => node.graph_node_id === id)!;
		const content: ObjectValue = {};
		for (const field of [
			...new Set(
				options.fields ??
					([
						"config",
						"guards",
						"contract",
						"abilities",
						"teammate",
					] as const),
			),
		]) {
			const value = fieldValue(node, field);
			if (value === undefined) {
				content[field] = null;
				continue;
			}
			const text = typeof value === "string" ? value : JSON.stringify(value);
			const nextRead = {
				...identitySelector(identity),
				view: "nodes",
				node_ids: [id],
				fields: [field],
				content_offset: 0,
			};
			if (options.content_offset !== undefined) {
				const offset = options.content_offset;
				if (
					offset > text.length ||
					(offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? ""))
				)
					throw new Error(
						"Invalid content_offset. Copy the returned next_read without changing its offset.",
					);
				const body = utf8PrefixWithinByteLimit(text.slice(offset), FIELD_CONTENT_MAX_BYTES).text;
				const end = offset + body.length;
				content[field] = {
					text: body,
					encoding: typeof value === "string" ? "text" : "json",
					offset_chars: offset,
					end_chars: end,
					total_chars: text.length,
					complete: end === text.length,
					...(end < text.length
						? {
								next_read: continuation({ ...nextRead, content_offset: end }),
							}
						: {}),
				};
			} else if (
				Buffer.byteLength(JSON.stringify(value)) <= Math.min(FIELD_CONTENT_MAX_BYTES, remaining)
			) {
				content[field] = value;
				remaining -= Buffer.byteLength(JSON.stringify(value));
			} else
				content[field] = {
					...summary(value),
					omitted: true,
					next_read: continuation(nextRead),
				};
		}
		return {
			id,
			type: node.kind!,
			name: brief(node.label) ?? id,
			...(node.description
				? { description: brief(node.description, 240)! }
				: {}),
			content,
		};
	});
	return result;
}

/** view "structure": a page of nodes and edges and the variable count, with a next_read when more remain. */
function structureView(
	result: ObjectValue,
	nodes: ObjectValue[],
	edges: ObjectValue[],
	program: ObjectValue,
	options: GraphReadOptions,
	identity: ObjectValue,
	continuation: (args: ObjectValue) => ObjectValue,
): ObjectValue {
	const nodeOffset = options.node_offset ?? 0,
		edgeOffset = options.edge_offset ?? 0;
	if (nodeOffset > nodes.length || edgeOffset > edges.length)
		throw new Error("Graph structure offset exceeds its node or edge count.");
	const visibleNodes = nodes
		.slice(nodeOffset, nodeOffset + STRUCTURE_NODES_PER_PAGE)
		.map(nodeSummary);
	const visibleEdges = edges
		.slice(edgeOffset, edgeOffset + STRUCTURE_EDGES_PER_PAGE)
		.map((edge) => ({
			id: edge.edge_id!,
			from: edge.from!,
			to: edge.to!,
			kind: edge.kind!,
			...(edge.condition ? { condition: edge.condition } : {}),
			...(edge.input_name ? { input_name: edge.input_name } : {}),
			...(edge.label ? { label: brief(edge.label)! } : {}),
		}));
	result.nodes = visibleNodes;
	result.edges = visibleEdges;
	result.variable_count = rows(graphObject(program.contract).variables).length;
	// Bound behavioral rows before the generic model projection; never cut JSON in mid-field.
	while (
		Buffer.byteLength(JSON.stringify(result)) > STRUCTURE_MAX_BYTES &&
		visibleNodes.length + visibleEdges.length > 1
	) {
		if (
			visibleNodes.length > 1 &&
			(visibleNodes.length >= visibleEdges.length || visibleEdges.length <= 1)
		)
			visibleNodes.pop();
		else if (visibleEdges.length > 1) visibleEdges.pop();
		else break;
	}
	if (
		nodeOffset + visibleNodes.length < nodes.length ||
		edgeOffset + visibleEdges.length < edges.length
	)
		result.next_read = continuation({
			...identitySelector(identity),
			view: "structure",
			node_offset: nodeOffset + visibleNodes.length,
			edge_offset: edgeOffset + visibleEdges.length,
		});
	return result;
}
function identitySelector(identity: ObjectValue): ObjectValue {
	return {
		...(identity.graph_id ? { graph_id: identity.graph_id } : {}),
		...(identity.graph_preview_id
			? { graph_preview_id: identity.graph_preview_id }
			: { graph_version_id: identity.graph_version_id! }),
	};
}
