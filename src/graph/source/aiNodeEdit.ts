import { isMap, isScalar, parseDocument, Scalar, type YAMLMap } from "yaml";
import { GRAPH_SOURCE_YAML_WRITE_OPTIONS, tidyEmptyEdgeValues } from "./format";

/** What a person changed on one AINode in the Graph page; a field left out stays as it is, a null teammate unbinds. */
export type AINodeSourceChange = { initial_prompt?: string; teammate?: string | null };

export type AINodeSourceEditResult = { ok: true; text: string } | { ok: false; reason: "not_found" | "unreadable" };

/** Fields written before a node's teammate, as Captain writes them: the node's name comes first. */
const HEADING_FIELDS = ["kind", "label", "description", "loop_label"];

/**
 * Write a person's change to one plain node (an entry of nodes, not of a template) into the Graph's source text: only
 * that node's initial_prompt and teammate change; comments and the rest of the layout stay as Captain wrote them.
 */
export function editAINodeSource(text: string, nodeId: string, change: AINodeSourceChange): AINodeSourceEditResult {
	const doc = parseDocument(text, { uniqueKeys: true });
	if (doc.errors.length) return { ok: false, reason: "unreadable" };
	const nodes = doc.get("nodes", true);
	const entry = isMap(nodes) ? nodes.get(nodeId, true) : undefined;
	if (!isMap(entry)) return { ok: false, reason: "not_found" };
	const node = entry as YAMLMap;
	if (change.initial_prompt !== undefined) {
		// The parser asks for a | block (or a quoted string) for a task, as the export writes it. The existing scalar is
		// changed in place so a comment on it stays.
		const style = change.initial_prompt.includes("\r") ? Scalar.QUOTE_DOUBLE : Scalar.BLOCK_LITERAL;
		const current = node.get("initial_prompt", true);
		if (isScalar(current)) {
			current.value = change.initial_prompt;
			current.type = style;
		} else {
			const prompt = new Scalar(change.initial_prompt);
			prompt.type = style;
			node.set("initial_prompt", prompt);
		}
		// A block text cannot sit inside a one-line {…} node.
		node.flow = false;
	}
	if (change.teammate !== undefined) {
		if (change.teammate === null) node.delete("teammate");
		else if (node.has("teammate")) node.set("teammate", change.teammate);
		else {
			const last = node.items.reduce((found, item, index) => (isScalar(item.key) && HEADING_FIELDS.includes(String(item.key.value)) ? index : found), -1);
			node.items.splice(last + 1, 0, doc.createPair("teammate", change.teammate));
		}
	}
	// The same writing options as the export, so lines this edit does not touch come out as they were.
	return { ok: true, text: tidyEmptyEdgeValues(doc.toString({ ...GRAPH_SOURCE_YAML_WRITE_OPTIONS, flowCollectionPadding: false })) };
}
