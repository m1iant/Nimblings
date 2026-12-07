import type { z } from "zod";
import {
	isAlias,
	isMap,
	isPair,
	isScalar,
	isSeq,
	LineCounter,
	type Node as YamlNode,
	parseDocument,
	type Pair,
	Scalar,
	visit,
	type YAMLMap,
} from "yaml";
import { isGraphLocalId } from "../definition/localIds";
import { AuthoredGraphRevisionSchema } from "../definition/schema";
import type { AuthoredGraphRevision, GraphEdge, GraphNode } from "../definition/types";
import {
	EDGE_FIELDS,
	EDGE_KEY,
	GRAPH_SOURCE_CODE_FIELDS,
	GRAPH_SOURCE_CONFIG_FIELDS,
	GRAPH_SOURCE_FORMAT,
	GRAPH_SOURCE_NODE_ID_MAX_CHARS,
	GRAPH_SOURCE_NODE_ID_PATTERN,
	NODE_FIELDS,
	NODE_KINDS,
	PARAM_NAME,
	PLACEHOLDER,
	TOP_LEVEL_FIELDS,
	type SourceNodeKind,
} from "./format";

export type GraphSourceLocation = {
	line: number;
	column: number;
	/** Set for a node or edge written once in a template: which template and which of its uses (1-based). */
	template?: string;
	instance?: number;
};

export type GraphSourceDiagnostic = { code: string; message: string } & Partial<GraphSourceLocation>;

export type GraphSourceMap = {
	nodes: Map<string, GraphSourceLocation>;
	edges: Map<string, GraphSourceLocation>;
	variables: Map<string, GraphSourceLocation>;
};

export type GraphSourceParseResult =
	| { ok: true; revision: AuthoredGraphRevision; sourceMap: GraphSourceMap }
	| { ok: false; diagnostics: GraphSourceDiagnostic[] };

type Entry = { key: string; value: YamlNode | null; at: GraphSourceLocation };
type Instance = { template: string; instance: number; params: Record<string, string | number>; at: GraphSourceLocation };
type Fail = (code: string, message: string, where?: Partial<GraphSourceLocation>) => void;
type At = (node: { range?: [number, number, number] | null } | null | undefined, extra?: Partial<GraphSourceLocation>) => GraphSourceLocation;

/**
 * Parse Captain's YAML source into an authored revision. Templates are expanded here, so the revision holds only plain
 * nodes and edges; the source map gives each node, edge and variable the line it was written on.
 */
export function parseGraphSource(
	text: string,
	options: { retainedNodeIds?: ReadonlySet<string>; /** Resolved library fragments, keyed by the from reference. No filesystem access in the parser. */ templates?: ReadonlyMap<string, string> } = {},
): GraphSourceParseResult {
	const read = readYamlDocument(text);
	if (!read.ok) return { ok: false, diagnostics: read.diagnostics };
	const { root, reader } = read;
	const { diagnostics, at, fail, entries, plain, resolve } = reader;

	const top = new Map(entries(root, "the Graph source").map((entry) => [entry.key, entry]));
	for (const entry of top.values()) if (!(TOP_LEVEL_FIELDS as readonly string[]).includes(entry.key))
		fail("graph_source_unknown_field", `Unknown top-level field "${entry.key}". Allowed: ${TOP_LEVEL_FIELDS.join(", ")}.`, entry.at);
	const name = top.get("name");
	if (!name || !isScalar(name.value) || typeof name.value.value !== "string")
		fail("graph_source_name", "name is required: the Graph's name in a few words.", name?.at ?? at(root));
	const profile = top.get("execution_profile");
	if (!profile || !isMap(profile.value))
		fail("graph_source_execution_profile", "execution_profile is required: {rerun, recovery, reason}.", profile?.at ?? at(root));

	// Variables: name → {type, initial, description}.
	const variables: AuthoredGraphRevision["draft_graph"]["contract"]["variables"] = [];
	const variableLines = new Map<string, GraphSourceLocation>();
	const addVariable = (entry: Entry, instance?: Instance) => {
		const where = instance ? instanceLocation(entry, instance) : entry.at;
		const variableName = instance ? substitute(entry.key, instance, where, fail) : entry.key;
		if (variableLines.has(variableName)) { fail("graph_source_duplicate_variable", `Variable ${variableName} is defined twice; give each template use its own variable names.`, where); return; }
		variableLines.set(variableName, where);
		if (!isMap(entry.value)) { fail("graph_source_variable", `Variable ${variableName} needs {type, initial}.`, where); return; }
		const decl = resolve(plain(entry.value, `variable ${variableName}`), instance, where, `variable ${variableName}`) as Record<string, unknown>;
		const unknown = Object.keys(decl).filter((key) => !["type", "initial", "description"].includes(key));
		if (unknown.length) fail("graph_source_unknown_field", `Variable ${variableName} has unknown field ${unknown.join(", ")}; allowed: type, initial, description.`, where);
		variables.push({ name: variableName, ...decl } as (typeof variables)[number]);
	};
	const variablesEntry = top.get("variables");
	if (variablesEntry && variablesEntry.value !== null) {
		if (!isMap(variablesEntry.value)) fail("graph_source_variables", "variables maps each variable name to {type, initial}.", variablesEntry.at);
		else for (const entry of entries(variablesEntry.value, "variables")) addVariable(entry);
	}
	const extraTeammates: string[] = [];
	const teammatesEntry = top.get("teammates");
	if (teammatesEntry && teammatesEntry.value !== null) {
		const list = isSeq(teammatesEntry.value) ? (plain(teammatesEntry.value, "teammates") as unknown[]) : undefined;
		if (!list || list.some((item) => typeof item !== "string")) fail("graph_source_teammates", "teammates lists Teammate IDs the Graph refers to besides its nodes' teammate fields, such as [builder].", teammatesEntry.at);
		else extraTeammates.push(...(list as string[]));
	}

	// Templates and their uses.
	const templates = readTemplates(reader, top, options.templates);
	const instances = readTemplateUses(reader, top, templates);

	const instanceLocation = (entry: Entry, instance: Instance): GraphSourceLocation => ({
		...(templates.get(instance.template)?.external ? instance.at : entry.at), template: instance.template, instance: instance.instance,
	});
	for (const instance of instances) for (const entry of templates.get(instance.template)?.variables ?? []) addVariable(entry, instance);

	// Nodes: plain ones in the order written, then each use of each template.
	const nodes: Built[] = [];
	const nodeLines = new Map<string, GraphSourceLocation>();
	const addNode = (entry: Entry, instance?: Instance) => {
		const where: GraphSourceLocation = instance ? instanceLocation(entry, instance) : entry.at;
		const id = instance ? substitute(entry.key, instance, where, fail) : entry.key;
		const first = nodeLines.get(id);
		if (first) {
			fail("graph_source_duplicate_node", `Node ${id} is defined twice: line ${first.line}${first.template ? ` (template ${first.template}, use ${first.instance})` : ""} and line ${where.line}${where.template ? ` (template ${where.template}, use ${where.instance})` : ""}.`, where);
			return;
		}
		checkNodeId(id, options.retainedNodeIds, where, fail);
		nodeLines.set(id, where);
		if (!isMap(entry.value)) { fail("graph_source_node", `Node ${id} needs its fields, at least {kind: ...}.`, where); return; }
		checkCodeStyle(entry.value, id, instance && templates.get(instance.template)?.external ? () => where : at, where, fail);
		if (instance && templates.get(instance.template)?.external && ["StartNode", "EndNode"].includes(String(entry.value.get("kind")))) fail("graph_source_template_boundary", `Template ${instance.template} cannot contain StartNode or EndNode; connect its nodes from the surrounding Graph.`, where);
		const fields = resolve(plain(entry.value, `node ${id}`), instance, where, `node ${id}`) as Record<string, unknown>;
		const node = convertNode(id, fields, where, fail);
		if (node) nodes.push({ node, at: where, ...(instance ? { template: instance.template } : {}) });
	};
	const nodesEntry = top.get("nodes");
	if (!nodesEntry || !isMap(nodesEntry.value)) fail("graph_source_nodes", "nodes is required: each node ID mapped to its kind and fields.", nodesEntry?.at ?? at(root));
	else for (const entry of entries(nodesEntry.value, "nodes")) addNode(entry);
	const plainCount = nodes.length;
	for (const instance of instances) for (const entry of templates.get(instance.template)?.nodes ?? []) addNode(entry, instance);

	// Edges.
	const edges: GraphEdge[] = [];
	const edgeLines = new Map<string, GraphSourceLocation>();
	const addEdge = (entry: Entry, instance?: Instance) => {
		const where: GraphSourceLocation = instance ? instanceLocation(entry, instance) : entry.at;
		const key = instance ? substitute(entry.key, instance, where, fail) : entry.key;
		const match = EDGE_KEY.exec(key);
		if (!match) { fail("graph_source_edge_key", `Edge "${key}" must be written "from_node > to_node", one edge per entry (no chains).`, where); return; }
		const [, from, to] = match as unknown as [string, string, string];
		for (const end of [from, to]) if (!nodeLines.has(end)) fail("graph_source_edge_endpoint", `Edge ${key} names node ${end}, which is not defined.`, where);
		const edgeId = edgeIdFor(from, to);
		if (edgeLines.has(edgeId)) { fail("graph_source_duplicate_edge", `Edge ${key} is written twice${from.includes("-") || to.includes("-") ? " (or collides with another edge's ID)" : ""}; one edge per pair of nodes.`, where); return; }
		edgeLines.set(edgeId, where);
		const value = entry.value === null || (isScalar(entry.value) && entry.value.value === null) ? null
			: isScalar(entry.value) ? resolve(entry.value.value, instance, where, `edge ${key}`)
			: resolve(plain(entry.value, `edge ${key}`), instance, where, `edge ${key}`);
		const edge = convertEdge(edgeId, from, to, value, where, fail);
		if (edge) edges.push(edge);
	};
	const edgesEntry = top.get("edges");
	if (!edgesEntry || !isMap(edgesEntry.value)) fail("graph_source_edges", "edges is required: each \"from_node > to_node\" mapped to nothing, data, or {case, default, when, data, label}.", edgesEntry?.at ?? at(root));
	else for (const entry of entries(edgesEntry.value, "edges")) addEdge(entry);
	for (const instance of instances) for (const entry of templates.get(instance.template)?.edges ?? []) addEdge(entry, instance);
	if (diagnostics.length) return { ok: false, diagnostics };

	const ordered = orderTemplateNodes(nodes, plainCount, edges);

	const teammateRefs: { teammateId: string }[] = [];
	for (const teammateId of [...ordered.map((item) => (item.node as { teammate_ref?: { teammateId: string } }).teammate_ref?.teammateId), ...extraTeammates])
		if (teammateId && !teammateRefs.some((item) => item.teammateId === teammateId)) teammateRefs.push({ teammateId: teammateId });
	const revision = {
		name: (name!.value as Scalar).value as string,
		execution_profile: resolve(plain(profile!.value, "execution_profile"), undefined, profile!.at, "execution_profile"),
		draft_graph: {
			contract: { variables, teammate_refs: teammateRefs },
			nodes: ordered.map((item) => item.node),
			edges,
		},
	};
	if (diagnostics.length) return { ok: false, diagnostics };
	const parsed = AuthoredGraphRevisionSchema.safeParse(revision);
	if (!parsed.success) {
		return {
			ok: false,
			diagnostics: schemaIssueDiagnostics(parsed.error.issues, { name, profile, ordered, edges, variables, nodeLines, edgeLines, variableLines }),
		};
	}
	return {
		ok: true,
		revision: parsed.data as AuthoredGraphRevision,
		sourceMap: { nodes: nodeLines, edges: edgeLines, variables: variableLines },
	};
}

/** Each schema issue in the assembled revision, at the source line of the node, edge or variable it is about. */
function schemaIssueDiagnostics(
	issues: readonly z.ZodIssue[],
	written: {
		name: Entry | undefined;
		profile: Entry | undefined;
		ordered: readonly Built[];
		edges: readonly GraphEdge[];
		variables: readonly { name: string }[];
		nodeLines: ReadonlyMap<string, GraphSourceLocation>;
		edgeLines: ReadonlyMap<string, GraphSourceLocation>;
		variableLines: ReadonlyMap<string, GraphSourceLocation>;
	},
): GraphSourceDiagnostic[] {
	const { name, profile, ordered, edges, variables, nodeLines, edgeLines, variableLines } = written;
	return issues.map((issue) => {
		const [first, part, index] = issue.path as (string | number)[];
		const where = first === "name" ? name?.at
			: first === "execution_profile" ? profile?.at
			: part === "nodes" && typeof index === "number" ? nodeLines.get(ordered[index]?.node.graph_node_id ?? "")
			: part === "edges" && typeof index === "number" ? edgeLines.get(edges[index]?.edge_id ?? "")
			: part === "contract" && issue.path[2] === "variables" && typeof issue.path[3] === "number" ? variableLines.get(variables[issue.path[3]]?.name ?? "")
			: undefined;
		const field = issue.path.slice(part === "nodes" || part === "edges" ? 3 : 1).join(".");
		const subject = part === "nodes" && typeof index === "number" ? `Node ${ordered[index]?.node.graph_node_id}` : part === "edges" && typeof index === "number" ? `Edge ${edges[index]?.from.graph_node_id} > ${edges[index]?.to.graph_node_id}` : "";
		return { code: "graph_source_field", message: `${subject ? subject + ": " : ""}${field}: ${issue.message}`, ...(where ?? {}) };
	});
}

type Built = { node: GraphNode; at: GraphSourceLocation; template?: string };

/**
 * Each template's nodes go right after the last plain node that leads into them (its fork), in the order of its uses;
 * a template nothing leads into goes at the end. This keeps a readable order; it decides nothing about running.
 */
function orderTemplateNodes(nodes: readonly Built[], plainCount: number, edges: readonly GraphEdge[]): Built[] {
	const plainNodes = nodes.slice(0, plainCount);
	const plainIndex = new Map(plainNodes.map((item, index) => [item.node.graph_node_id, index]));
	const groups = new Map<string, Built[]>();
	for (const item of nodes.slice(plainCount)) groups.set(item.template!, [...(groups.get(item.template!) ?? []), item]);
	const placed = new Map<number, Built[]>();
	for (const group of groups.values()) {
		const ids = new Set(group.map((item) => item.node.graph_node_id));
		const leadIn = edges.filter((edge) => ids.has(edge.to.graph_node_id) && plainIndex.has(edge.from.graph_node_id)).map((edge) => plainIndex.get(edge.from.graph_node_id)!);
		const position = leadIn.length ? Math.max(...leadIn) : plainNodes.length - 1;
		placed.set(position, [...(placed.get(position) ?? []), ...group]);
	}
	const ordered: Built[] = [...(placed.get(-1) ?? [])];
	plainNodes.forEach((item, index) => ordered.push(item, ...(placed.get(index) ?? [])));
	return ordered;
}

type SourceTemplate = { params: string[]; variables: Entry[]; nodes: Entry[]; edges: Entry[]; at: GraphSourceLocation; external: boolean };

/** The templates section: each template's params and its variables, nodes and edges (a library template from its fragment). */
function readTemplates(
	reader: SourceReader,
	top: ReadonlyMap<string, Entry>,
	libraryFragments: ReadonlyMap<string, string> | undefined,
): Map<string, SourceTemplate> {
	const { fail, entries, plain } = reader;
	const templates = new Map<string, SourceTemplate>();
	const templatesEntry = top.get("templates");
	if (templatesEntry && templatesEntry.value !== null) {
		if (!isMap(templatesEntry.value)) fail("graph_source_templates", "templates maps each template name to {params, nodes, edges}.", templatesEntry.at);
		else for (const entry of entries(templatesEntry.value, "templates")) {
			if (!isMap(entry.value)) { fail("graph_source_template", `Template ${entry.key} needs {params, nodes, edges}.`, entry.at); continue; }
			let body = entry.value;
			const from = body.get("from", true);
			const external = from !== undefined;
			if (external) {
				if (body.items.length !== 1 || !isScalar(from) || typeof from.value !== "string") {
					fail("graph_source_template", `Template ${entry.key}: use {from: id[@version]} alone; define any other fields in an inline template.`, entry.at); continue;
				}
				const source = libraryFragments?.get(from.value);
				if (source === undefined) { fail("graph_source_template", `Template ${entry.key}: library reference ${from.value} was not resolved.`, entry.at); continue; }
				const fragment = parseDocument(source, { uniqueKeys: true });
				if (fragment.errors.length || !isMap(fragment.contents)) { fail("graph_source_template", `Template ${entry.key}: invalid library fragment.`, entry.at); continue; }
				body = fragment.contents;
			}
			const parts = new Map(entries(body, `template ${entry.key}`).map((part) => [part.key, part]));
			for (const part of parts.values()) if (!["params", "variables", "nodes", "edges"].includes(part.key))
				fail("graph_source_unknown_field", `Template ${entry.key} has unknown field ${part.key}; allowed: params, variables, nodes, edges.`, part.at);
			const params: string[] = [];
			const paramsEntry = parts.get("params");
			if (paramsEntry && paramsEntry.value !== null) {
				const list = isSeq(paramsEntry.value) ? plain(paramsEntry.value, "params") as unknown[] : undefined;
				if (!list) fail("graph_source_template", `Template ${entry.key}: params is a list of names, such as [dir].`, paramsEntry.at);
				else for (const param of list) {
					if (typeof param !== "string" || !PARAM_NAME.test(param)) fail("graph_source_template", `Template ${entry.key}: param ${String(param)} must be a name of letters, digits and underscores that starts with a letter and does not end with an underscore.`, paramsEntry.at);
					else if (param === "n") fail("graph_source_template", `Template ${entry.key}: n is given by the platform (the use's number); do not list it in params.`, paramsEntry.at);
					else if (params.includes(param)) fail("graph_source_template", `Template ${entry.key} lists param ${param} twice.`, paramsEntry.at);
					else params.push(param);
				}
			}
			const section = (field: "variables" | "nodes" | "edges") => {
				const part = parts.get(field);
				if (!part || part.value === null) return [];
				if (!isMap(part.value)) { fail("graph_source_template", `Template ${entry.key}: ${field} is a mapping like the Graph's own ${field}.`, part.at); return []; }
				return entries(part.value, `template ${entry.key} ${field}`);
			};
			templates.set(entry.key, { params, variables: section("variables"), nodes: section("nodes"), edges: section("edges"), at: entry.at, external });
		}
	}
	return templates;
}

/** The uses section: one instance per use with its param values; then each template that is never used. */
function readTemplateUses(
	reader: SourceReader,
	top: ReadonlyMap<string, Entry>,
	templates: ReadonlyMap<string, SourceTemplate>,
): Instance[] {
	const { at, fail, entries, plain } = reader;
	const instances: Instance[] = [];
	const usesEntry = top.get("uses");
	if (usesEntry && usesEntry.value !== null) {
		if (!isMap(usesEntry.value)) fail("graph_source_uses", "uses maps a template name to the list of its uses, such as lane: [{dir: a}, {dir: b}].", usesEntry.at);
		else for (const entry of entries(usesEntry.value, "uses")) {
			const template = templates.get(entry.key);
			if (!template) { fail("graph_source_uses", `uses names template ${entry.key}, which templates does not define.`, entry.at); continue; }
			if (!isSeq(entry.value)) { fail("graph_source_uses", `uses.${entry.key} is a list with one entry per use, such as [{dir: a}, {dir: b}] or [{}, {}].`, entry.at); continue; }
			entry.value.items.forEach((item, index) => {
				const where = at(item as YamlNode, { template: entry.key, instance: index + 1 });
				const raw = item === null || (isScalar(item) && item.value === null) ? {} : isMap(item) ? plain(item as YamlNode, `use ${index + 1} of ${entry.key}`) as Record<string, unknown> : undefined;
				if (!raw) { fail("graph_source_uses", `Each use of ${entry.key} is a mapping of its params.`, where); return; }
				const params: Record<string, string | number> = { n: String(index + 1) };
				for (const param of template.params) {
					const value = raw[param];
					if (typeof value !== "string" && typeof value !== "number") fail("graph_source_uses", `Use ${index + 1} of ${entry.key} needs a one-line value for ${param}.`, where);
					else if (String(value).includes("\n")) fail("graph_source_uses", `Use ${index + 1} of ${entry.key}: ${param} must be one line.`, where);
					else params[param] = value;
				}
				for (const key of Object.keys(raw)) if (!template.params.includes(key))
					fail("graph_source_uses", `Use ${index + 1} of ${entry.key} sets ${key}, which is not one of its params (${template.params.join(", ") || "none"}).`, where);
				instances.push({ template: entry.key, instance: index + 1, params, at: where });
			});
		}
	}
	for (const [templateName, template] of templates) if (!instances.some((use) => use.template === templateName))
		fail("graph_source_template", `Template ${templateName} is never used; list its uses under uses.${templateName}.`, template.at);
	return instances;
}

/** What every step of reading the source shares: the diagnostics so far, and how to locate, report and read YAML values. */
type SourceReader = {
	diagnostics: GraphSourceDiagnostic[];
	at: At;
	fail: Fail;
	entries: (map: YAMLMap, where: string) => Entry[];
	plain: (node: YamlNode | null, where: string) => unknown;
	resolve: (value: unknown, instance: Instance | undefined, where: GraphSourceLocation, context: string) => unknown;
};

/** Parse the YAML and refuse duplicate keys, anchors, aliases and tags, and a document that is not a mapping. */
function readYamlDocument(
	text: string,
): { ok: true; root: YAMLMap; reader: SourceReader } | { ok: false; diagnostics: GraphSourceDiagnostic[] } {
	const lineCounter = new LineCounter();
	const doc = parseDocument(text, { lineCounter, uniqueKeys: true, prettyErrors: true });
	const diagnostics: GraphSourceDiagnostic[] = [];
	const at: At = (node, extra) => {
		const pos = lineCounter.linePos(node?.range?.[0] ?? 0);
		return { line: pos.line, column: pos.col, ...extra };
	};
	const fail: Fail = (code, message, where) => diagnostics.push({ code, message, ...(where ?? {}) });
	const lines = text.split("\n");
	for (const problem of [...doc.errors, ...doc.warnings]) {
		const pos = problem.linePos?.[0];
		const where = pos ? { line: pos.line, column: pos.col } : undefined;
		// A repeated key is most often two edges between the same nodes; name it and say what to do.
		const key = problem.code === "DUPLICATE_KEY" && pos ? /^\s*(?:"([^"]*)"|'([^']*)'|([^:#]+?))\s*:/.exec(lines[pos.line - 1] ?? "") : null;
		const written = key ? (key[1] ?? key[2] ?? key[3] ?? "").trim() : "";
		if (written && EDGE_KEY.test(written))
			fail("graph_source_duplicate_edge", `Edge ${written} is written twice. One edge per pair of nodes: when two outcomes of a DecisionNode lead to the same node, its code returns one case for both.`, where);
		else if (written) fail("graph_source_key", `The key ${written} is written twice in the same mapping.`, where);
		else fail("graph_source_yaml", problem.message.split("\n")[0] ?? problem.message, where);
	}
	// Anchors, aliases and tags would add a second way to repeat or retype text; repeated parts are templates.
	visit(doc, {
		Node(_, node) {
			if (isAlias(node)) fail("graph_source_alias", "YAML anchors and aliases (&name, *name) are not used in a Graph source; write a template for parts that repeat.", at(node));
			else if ((node as { anchor?: string }).anchor) fail("graph_source_alias", `YAML anchor &${(node as { anchor?: string }).anchor} is not used in a Graph source; write a template for parts that repeat.`, at(node));
			else if ((node as { tag?: string }).tag) fail("graph_source_tag", `YAML tag ${(node as { tag?: string }).tag} is not used in a Graph source; write the value plainly or quote it.`, at(node));
		},
	});
	if (diagnostics.length) return { ok: false, diagnostics };
	const root = doc.contents;
	if (!isMap(root)) return { ok: false, diagnostics: [{ code: "graph_source_shape", message: "The Graph source is a YAML mapping with name, execution_profile, nodes and edges.", line: 1, column: 1 }] };
	return { ok: true, root, reader: createSourceReader(diagnostics, at, fail) };
}

function createSourceReader(diagnostics: GraphSourceDiagnostic[], at: At, fail: Fail): SourceReader {
	/** A mapping's entries by key; every key is text and appears once. */
	const entries = (map: YAMLMap, where: string): Entry[] => {
		const seen = new Set<string>();
		const list: Entry[] = [];
		for (const item of map.items as Pair<unknown, unknown>[]) {
			if (!isPair(item)) continue;
			const keyNode = item.key as YamlNode | null;
			if (!isScalar(keyNode) || typeof keyNode.value !== "string") {
				fail("graph_source_key", `A key in ${where} is ${isScalar(keyNode) ? String(keyNode.value) : "not text"}; keys are text: quote it.`, at(keyNode));
				continue;
			}
			const key = keyNode.value;
			if (seen.has(key)) fail("graph_source_key", `${where} has the key ${key} twice.`, at(keyNode));
			seen.add(key);
			list.push({ key, value: (item.value as YamlNode | null) ?? null, at: at(keyNode) });
		}
		return list;
	};
	/** A YAML value as plain data, with every mapping key checked to be text and unique. */
	const plain = (node: YamlNode | null, where: string): unknown => {
		if (node === null) return null;
		if (isScalar(node)) return node.value;
		if (isSeq(node)) return node.items.map((item) => plain(item as YamlNode, where));
		if (isMap(node)) return Object.fromEntries(entries(node, where).map((entry) => [entry.key, plain(entry.value, where)]));
		return null;
	};
	/** Plain data, with a template's placeholders replaced by this use's values (outside templates text stays as written). */
	const resolve = (value: unknown, instance: Instance | undefined, where: GraphSourceLocation, context: string): unknown => {
		if (typeof value === "string") {
			const exact = instance && /^<%_([A-Za-z][A-Za-z0-9_]*?)_%>$/.exec(value);
			if (exact && typeof instance.params[exact[1]!] === "number") return instance.params[exact[1]!]!;
			return instance ? substitute(value, instance, where, fail) : value;
		}
		if (Array.isArray(value)) return value.map((item) => resolve(item, instance, where, context));
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(value)) {
				const resolved = resolve(key, instance, where, context) as string;
				if (Object.hasOwn(out, resolved)) fail("graph_source_key", `${context} has the key ${resolved} twice after its placeholders are filled in.`, where);
				// Report the unexpected source field at its exact location before internal schema parsing.
				if (resolved === "__proto__") fail("graph_source_key", `${context} uses the key __proto__, which a Graph cannot keep; rename it.`, where);
				// Defined, not assigned: a key such as __proto__ is ordinary data here.
				Object.defineProperty(out, resolved, { value: resolve(item, instance, where, context), enumerable: true, writable: true, configurable: true });
			}
			return out;
		}
		return value;
	};
	return { diagnostics, at, fail, entries, plain, resolve };
}

/**
 * The internal edge_id of the edge written "from > to". New node IDs hold no hyphen, so "from-to" reads back
 * unambiguously; with an older ID that has one, a hash of the pair is used instead.
 */
export function edgeIdFor(from: string, to: string): string {
	const id = `${from}-${to}`;
	return !from.includes("-") && !to.includes("-") && isGraphLocalId(id) ? id : `e_${shortHash(`${from}\u0000${to}`)}`;
}

function shortHash(text: string): string {
	let a = 2166136261;
	let b = 5381;
	for (let index = 0; index < text.length; index += 1) {
		a = Math.imul(a ^ text.charCodeAt(index), 16777619);
		b = Math.imul(b, 33) ^ text.charCodeAt(index);
	}
	return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

function checkNodeId(id: string, retained: ReadonlySet<string> | undefined, where: GraphSourceLocation, fail: Fail) {
	if (retained?.has(id)) return;
	if (!GRAPH_SOURCE_NODE_ID_PATTERN.test(id) || id.length > GRAPH_SOURCE_NODE_ID_MAX_CHARS)
		fail("graph_source_node_id", `Node ID ${id} must be one or two lowercase words and a number, such as program_1, research_2 or public_check_1 (letters, digits and underscores, at most ${GRAPH_SOURCE_NODE_ID_MAX_CHARS} characters).`, where);
}

/** Replace a template's placeholders once, with the values as given; an escaped one becomes a literal placeholder. */
function substitute(text: string, instance: Instance, where: GraphSourceLocation, fail: Fail): string {
	return text.replace(PLACEHOLDER, (whole: string, escape: string, name: string) => {
		if (escape) return `<%_${name}_%>`;
		// Own keys only: a name such as constructor must not reach an inherited property.
		if (Object.hasOwn(instance.params, name)) return String(instance.params[name]!);
		const params = Object.keys(instance.params).filter((key) => key !== "n");
		fail("graph_source_placeholder", `${whole} is not a param of template ${instance.template} (params: n${params.map((key) => ", " + key).join("")}). Write <%%_${name}_%> for a literal one.`, where);
		return whole;
	});
}

/** A code, command or task written as a plain or folded scalar may have been changed by YAML; ask for a | block. */
function checkCodeStyle(value: YamlNode, nodeId: string, at: At, where: GraphSourceLocation, fail: Fail) {
	const walk = (node: YamlNode | null, field: string | undefined) => {
		if (isMap(node)) for (const item of node.items as Pair<unknown, unknown>[]) {
			const key = isScalar(item.key) ? String((item.key as Scalar).value) : "";
			walk(item.value as YamlNode | null, key);
		}
		else if (isSeq(node)) for (const item of node.items) walk(item as YamlNode, undefined);
		else if (isScalar(node) && field && GRAPH_SOURCE_CODE_FIELDS.has(field) && typeof node.value === "string" &&
			(node.type === Scalar.PLAIN || node.type === Scalar.BLOCK_FOLDED))
			fail("graph_source_code_style", `${nodeId}.${field} must be a | block (or a quoted string): written plainly, YAML may drop a " #..." part or split it at a comma. Write\n  ${field}: |\n    <the text, indented>`,
				at(node, where.template ? { template: where.template, instance: where.instance } : {}));
	};
	walk(value, undefined);
}

function convertNode(id: string, fields: Record<string, unknown>, where: GraphSourceLocation, fail: Fail): GraphNode | undefined {
	const kind = fields.kind as SourceNodeKind;
	if (!(NODE_KINDS as readonly string[]).includes(String(kind))) {
		fail("graph_source_node_kind", fields.kind === undefined ? `Node ${id} needs kind: one of ${NODE_KINDS.join(", ")}.` : `Node ${id} has kind ${String(fields.kind)}; use one of ${NODE_KINDS.join(", ")}.`, where);
		return undefined;
	}
	const node: Record<string, unknown> = { graph_node_id: id, kind };
	const config: Record<string, unknown> = {};
	for (const [field, value] of Object.entries(fields)) {
		if (field === "kind") continue;
		if (field === "teammate") {
			if (kind !== "AINode" || typeof value !== "string") fail("graph_source_field", `Node ${id}: teammate names a Teammate for an AINode, such as teammate: builder.`, where);
			else node.teammate_ref = { teammateId: value };
		} else if ((NODE_FIELDS as readonly string[]).includes(field)) node[field] = value;
		else if (GRAPH_SOURCE_CONFIG_FIELDS[kind].includes(field)) config[field] = value;
		else fail("graph_source_unknown_field", `Node ${id} (${kind}) has unknown field ${field}; its fields: ${[...NODE_FIELDS.filter((name) => name !== "teammate" || kind === "AINode"), ...GRAPH_SOURCE_CONFIG_FIELDS[kind]].join(", ")}.`, where);
	}
	if (kind === "AINode" && config.context_mode === undefined) config.context_mode = "fresh";
	node.config = config;
	return node as GraphNode;
}

function convertEdge(edgeId: string, from: string, to: string, value: unknown, where: GraphSourceLocation, fail: Fail): GraphEdge | undefined {
	const ends = { from: { graph_node_id: from }, to: { graph_node_id: to } };
	const key = `${from} > ${to}`;
	if (value === null) return { edge_id: edgeId, kind: "execution", ...ends };
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		fail("graph_source_edge_value", `Edge ${key}: write nothing after the colon for an execution handoff, or {input: name}, {case: ...}, {default: true}, {when: true}. An input name and label may accompany a condition.`, where);
		return undefined;
	}
	const fields = value as Record<string, unknown>;
	for (const field of Object.keys(fields)) if (!(EDGE_FIELDS as readonly string[]).includes(field))
		fail("graph_source_unknown_field", `Edge ${key} has unknown field ${field}; allowed: ${EDGE_FIELDS.join(", ")}.`, where);
	const routes = ["case", "default", "when"].filter((field) => field in fields);
	if (routes.length > 1) fail("graph_source_edge_value", `Edge ${key} sets ${routes.join(" and ")}; an edge is one case, default or when condition, not several.`, where);
	const label = fields.label;
	if (label !== undefined && (typeof label !== "string" || !label)) fail("graph_source_edge_value", `Edge ${key}: label is a short text.`, where);
	const labelled = typeof label === "string" && label ? { label } : {};
	const name = fields.input;
	if (name !== undefined && (typeof name !== "string" || !isGraphLocalId(name))) {
		fail("graph_source_edge_value", `Edge ${key}: input names the receiver's input, such as {input: message}.`, where);
		return undefined;
	}
	const named = typeof name === "string" ? { input_name: name } : {};
	if ("case" in fields) {
		const caseValue = fields.case;
		if (typeof caseValue !== "string" || !caseValue) {
			fail("graph_source_edge_value", `Edge ${key}: case is the string the DecisionNode returns, such as {case: retry}; quote it when it looks like a number or true/false.`, where);
			return undefined;
		}
		return { edge_id: edgeId, kind: "execution", ...ends, ...labelled, ...named, condition: { kind: "decision_case", value: caseValue } };
	}
	if ("default" in fields) {
		if (fields.default !== true) { fail("graph_source_edge_value", `Edge ${key}: write {default: true} for the branch taken when no case matches.`, where); return undefined; }
		return { edge_id: edgeId, kind: "execution", ...ends, ...labelled, ...named, condition: { kind: "default" } };
	}
	if ("when" in fields) {
		if (fields.when !== true) { fail("graph_source_edge_value", `Edge ${key}: write {when: true} for the branch a DecisionNode takes when it returns true.`, where); return undefined; }
		return { edge_id: edgeId, kind: "execution", ...ends, ...labelled, ...named, condition: { kind: "boolean", expected: true } };
	}
	return { edge_id: edgeId, kind: "execution", ...ends, ...labelled, ...named };
}
