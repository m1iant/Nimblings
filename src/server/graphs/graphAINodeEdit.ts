import { isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";
import { type AuthoredGraphRevision, editAINodeSource, exportGraphSource, type GraphNode, parseGraphSource } from "../../graph";
import { graphTemplateFragmentsFromSnapshots } from "../../graphTemplates";
import type { GraphPreviewRecord } from "../bootstrap/contextTypes";

/** A person's change to one AINode on the Graph page; a field left out stays as it is, a null Teammate unbinds it. */
export type AINodeEdit = { initial_prompt?: string; teammate_id?: string | null };

export type AINodeEditField = "initial_prompt" | "teammate";

export class AINodeEditRejectedError extends Error {}

/**
 * The revision a person's AINode change makes, and the source text that writes it. A base with source text gets a new
 * source that reads back as exactly the new revision: the base's own text with only that node's task and Teammate
 * changed, or, for a node a template makes (one template entry writes several nodes), the whole Graph written out with
 * its templates expanded. A base saved without source text stays without it (reading it exports the revision).
 */
export function buildAINodeEdit(base: GraphPreviewRecord, graphNodeId: string, edit: AINodeEdit): {
	revision: AuthoredGraphRevision;
	source_text?: string;
	changed: AINodeEditField[];
	templates_expanded?: boolean;
} {
	const node = base.draft_graph.nodes.find((candidate) => candidate.graph_node_id === graphNodeId);
	if (node?.kind !== "AINode") throw new AINodeEditRejectedError("This AINode is no longer present in the latest Graph revision.");
	const changed: AINodeEditField[] = [];
	if (edit.initial_prompt !== undefined) {
		if (!edit.initial_prompt.trim()) throw new AINodeEditRejectedError("The AINode task cannot be empty.");
		if (edit.initial_prompt !== node.config.initial_prompt) changed.push("initial_prompt");
	}
	const currentTeammate = node.teammate_ref?.teammateId ?? null;
	if (edit.teammate_id !== undefined && edit.teammate_id !== currentTeammate) changed.push("teammate");
	if (!changed.length) throw new AINodeEditRejectedError("Nothing changed: the task and the Teammate are as they were.");
	if (changed.includes("teammate") && edit.teammate_id && node.config.conversation_scope === "visit")
		throw new AINodeEditRejectedError(`${node.label ?? graphNodeId} starts a new Conversation at each visit, so it cannot use a Teammate, which keeps one Conversation for the whole Session.`);
	const prompt = changed.includes("initial_prompt") ? edit.initial_prompt : undefined;
	const teammate = changed.includes("teammate") ? edit.teammate_id : undefined;

	const retainedNodeIds = new Set(base.draft_graph.nodes.map((each) => each.graph_node_id));
	const parseOptions = { retainedNodeIds, templates: graphTemplateFragmentsFromSnapshots(base.template_snapshots) };
	const baseSource = base.source_text === undefined ? undefined : parseGraphSource(base.source_text, parseOptions);
	const revision = editedRevision(base, node, prompt, teammate, base.source_text === undefined ? [] : declaredTeammates(base.source_text));
	if (base.source_text === undefined || !baseSource) return { revision, changed };
	const fromTemplate = baseSource.ok && Boolean(baseSource.sourceMap.nodes.get(graphNodeId)?.template);
	if (baseSource.ok && !fromTemplate) {
		const edited = editAINodeSource(base.source_text, graphNodeId, {
			...(prompt !== undefined ? { initial_prompt: prompt } : {}),
			...(teammate !== undefined ? { teammate } : {}),
		});
		// Parsing the edited text gives the contract (node bindings plus the teammates list Captain wrote).
		const parsed = edited.ok ? parseGraphSource(edited.text, parseOptions) : undefined;
		if (edited.ok && parsed?.ok && sameRevision(parsed.revision, revision, { ignoreTeammateRefs: true }))
			return { revision: parsed.revision, source_text: edited.text, changed };
	}
	// A template node, or a source this edit cannot be written into: write the whole new revision out.
	const exported = exportGraphSource(revision);
	if (!exported.ok) throw new AINodeEditRejectedError(`The new revision cannot be written as Graph source (${exported.reason}). Ask Captain to make this change.`);
	// The export lists under teammates only what no node binds; the source's own list is kept whole, so a later edit
	// that unbinds a node still finds it declared.
	const text = withDeclaredTeammates(exported.text, declaredTeammates(base.source_text));
	const parsed = parseGraphSource(text, parseOptions);
	if (!parsed.ok || !sameRevision(parsed.revision, revision))
		throw new AINodeEditRejectedError("The new revision cannot be written as Graph source that reads back the same. Ask Captain to make this change.");
	return { revision: parsed.revision, source_text: text, changed, ...(fromTemplate ? { templates_expanded: true } : {}) };
}

/**
 * The base revision with one node's task and Teammate changed. contract.teammate_refs keeps what the base declared
 * without a node binding it and otherwise follows the bindings, so an unbound Teammate no node uses is dropped.
 */
function editedRevision(base: GraphPreviewRecord, node: Extract<GraphNode, { kind: "AINode" }>, prompt: string | undefined, teammate: string | null | undefined, declared: readonly string[]): AuthoredGraphRevision {
	const nodes = base.draft_graph.nodes.map((candidate) => {
		if (candidate.graph_node_id !== node.graph_node_id || candidate.kind !== "AINode") return candidate;
		const { teammate_ref: ignoredOld, ...rest } = candidate;
		const teammateRef = teammate === undefined ? candidate.teammate_ref : teammate === null ? undefined : { teammateId: teammate };
		return {
			...rest,
			...(teammateRef ? { teammate_ref: teammateRef } : {}),
			config: prompt === undefined ? candidate.config : { ...candidate.config, initial_prompt: prompt },
		};
	});
	let refs = base.draft_graph.contract.teammate_refs;
	if (teammate !== undefined) {
		const boundIn = (list: readonly GraphNode[]) => new Set(list.flatMap((each) => (each.kind === "AINode" && each.teammate_ref ? [each.teammate_ref.teammateId] : [])));
		const boundBefore = boundIn(base.draft_graph.nodes);
		const boundAfter = boundIn(nodes);
		// Kept: what the base declared without a node binding it, and what its source lists under teammates.
		const declaredAlone = [...refs.filter((ref) => !boundBefore.has(ref.teammateId)).map((ref) => ref.teammateId), ...declared];
		const keep = new Set([...declaredAlone, ...boundAfter]);
		refs = [...refs.filter((ref) => keep.has(ref.teammateId)), ...[...boundAfter].filter((id) => !refs.some((ref) => ref.teammateId === id)).map((teammateId) => ({ teammateId: teammateId }))];
	}
	return {
		name: base.name,
		execution_profile: base.execution_profile,
		draft_graph: { ...base.draft_graph, nodes, contract: { ...base.draft_graph.contract, teammate_refs: refs } },
	} as AuthoredGraphRevision;
}

/** The source with these Teammate IDs (and those it lists already) under teammates, before its nodes. */
function withDeclaredTeammates(text: string, declared: readonly string[]): string {
	const listed = declaredTeammates(text);
	const all = [...listed, ...declared.filter((id) => !listed.includes(id))];
	if (all.length === listed.length) return text;
	const doc = parseDocument(text);
	const pair = doc.createPair("teammates", all);
	(pair.value as { flow?: boolean }).flow = true;
	const root = doc.contents as YAMLMap;
	const at = root.items.findIndex((item) => isScalar(item.key) && item.key.value === "nodes");
	if (listed.length) root.set("teammates", pair.value);
	else root.items.splice(at < 0 ? root.items.length : at, 0, pair);
	return doc.toString({ lineWidth: 0, nullStr: "", flowCollectionPadding: false }).replace(/^(  \S+ > \S+): $/gm, "$1:");
}

/** The Teammate IDs a source lists under teammates (besides its nodes' teammate fields). */
function declaredTeammates(text: string): string[] {
	const list = parseDocument(text).get("teammates");
	return isSeq(list) ? list.items.flatMap((item) => (isScalar(item) && typeof item.value === "string" ? [item.value] : [])) : [];
}

/**
 * Whether a revision read back from source is the one meant, ignoring order (the source writes nodes and refs in its
 * own order). With ignoreTeammateRefs the source's own teammates list decides the refs a node does not bind.
 */
function sameRevision(a: AuthoredGraphRevision, b: AuthoredGraphRevision, options: { ignoreTeammateRefs?: boolean } = {}): boolean {
	const shape = (revision: AuthoredGraphRevision) => {
		const draft = revision.draft_graph;
		const bound = draft.nodes.flatMap((node) => (node.kind === "AINode" && node.teammate_ref ? [node.teammate_ref.teammateId] : []));
		return {
			name: revision.name,
			execution_profile: revision.execution_profile,
			nodes: [...draft.nodes].sort((x, y) => x.graph_node_id.localeCompare(y.graph_node_id)),
			edges: [...draft.edges].sort((x, y) => x.edge_id.localeCompare(y.edge_id)),
			variables: draft.contract.variables,
			teammate_refs: (options.ignoreTeammateRefs ? [...new Set(bound)] : draft.contract.teammate_refs.map((ref) => ref.teammateId)).sort(),
		};
	};
	const aShape = shape(a);
	const bShape = shape(b);
	// Every Teammate a node binds must be declared in the source's contract too.
	if (options.ignoreTeammateRefs && !aShape.teammate_refs.every((id) => a.draft_graph.contract.teammate_refs.some((ref) => ref.teammateId === id))) return false;
	return normalized(aShape) === normalized(bShape);
}

/** JSON with object keys sorted, so two equal revisions compare equal whatever order their fields were written in. */
function normalized(value: unknown): string {
	return JSON.stringify(value, (ignoredKey, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y)))
			: item);
}
