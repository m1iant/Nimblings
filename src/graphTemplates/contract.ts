import type { JsonValue } from "../core";

const text = { type: "string" };
export const GRAPH_TEMPLATE_LIST_SCHEMA: JsonValue = {
	type: "object", additionalProperties: false,
	properties: { query: text, limit: { type: "integer", minimum: 1, maximum: 100 } },
};
export const GRAPH_TEMPLATE_GET_SCHEMA: JsonValue = {
	type: "object", additionalProperties: false, required: ["id"],
	properties: { id: { type: "string", description: "Template id or id@version." }, include_source: { type: "boolean" } },
};
const templateId = { type: "string", pattern: "^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$" };
export const GRAPH_TEMPLATE_DELETE_SCHEMA: JsonValue = {
	type: "object", additionalProperties: false, required: ["id"], properties: { id: templateId },
};
export const GRAPH_TEMPLATE_SAVE_SCHEMA: JsonValue = {
	type: "object", additionalProperties: false, required: ["id", "title", "summary", "use_when", "avoid_when"],
	properties: {
		id: templateId,
		title: text, summary: text, use_when: text, avoid_when: text, cost: text, guide: text,
		pros: { anyOf: [text, { type: "array", items: text }] }, cons: { anyOf: [text, { type: "array", items: text }] },
		tags: { type: "array", items: text },
		params: { type: "object", additionalProperties: { type: "object", required: ["description"], additionalProperties: false, properties: { description: text } } },
		variables: { type: "object", additionalProperties: true }, nodes: { type: "object", additionalProperties: true }, edges: { type: "object", additionalProperties: true },
		origin: { type: "object", additionalProperties: false, required: ["graph_preview_id", "node_ids"], properties: {
			graph_preview_id: text, node_ids: { type: "array", minItems: 1, items: text },
		} },
	},
};
