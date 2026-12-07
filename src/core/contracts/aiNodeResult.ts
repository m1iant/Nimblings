import { assertJsonSafe, type JsonValue } from "../util/jsonValue";
import { validateJsonSchemaLite } from "../util/jsonSchemaLite";

/**
 * What an AINode hands over when it finishes: `text` for people and for the
 * next AINode, optional `data` for TypeScriptNodes and Decisions.
 */
export type AINodeResult = { text: string; data?: JsonValue };

export type AINodeResultDecode =
	| { ok: true; value: AINodeResult }
	| { ok: false; message: string };

/** Decode the `ai_node.complete` arguments: `text` must be a non-blank string; `data`, when present, any JSON value. */
export function decodeAINodeResult(input: unknown): AINodeResultDecode {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return { ok: false, message: "tool:ai_node.complete requires an object with a non-empty text field." };
	}
	const record = input as Record<string, unknown>;
	const text = record.text;
	if (typeof text !== "string" || text.trim().length === 0) {
		return { ok: false, message: "tool:ai_node.complete requires non-empty text." };
	}
	if (!("data" in record) || record.data === undefined) return { ok: true, value: { text } };
	try {
		return { ok: true, value: { text, data: assertJsonSafe(record.data, "data") } };
	} catch {
		return { ok: false, message: "tool:ai_node.complete data must be a JSON value." };
	}
}

/** The structured ToolResult written by the complete handler. */
export function aiNodeResultFromToolStructured(structured: JsonValue | undefined): AINodeResult | undefined {
	if (!structured || typeof structured !== "object" || Array.isArray(structured)) return undefined;
	if (structured.kind !== "ai_node.complete") return undefined;
	const decoded = decodeAINodeResult({ text: structured.text, ...("data" in structured ? { data: structured.data } : {}) });
	return decoded.ok ? decoded.value : undefined;
}

/** The NodeResult value an AINode publishes: always one object, even without data. */
export function aiNodeResultNodeValue(result: AINodeResult): { kind: "json"; value: JsonValue } {
	return { kind: "json", value: { text: result.text, ...(result.data !== undefined ? { data: result.data } : {}) } };
}

/** Read a published AINode result back; a bare text value is a plain-text result. */
export function aiNodeResultFromNodeValue(
	value: { kind: "text"; text: string } | { kind: "json"; value: JsonValue } | { kind: "artifact"; artifact_id: string },
): AINodeResult | undefined {
	if (value.kind === "text") return { text: value.text };
	if (value.kind !== "json") return undefined;
	const decoded = decodeAINodeResult(value.value);
	return decoded.ok ? decoded.value : undefined;
}

/**
 * A readable reason when the complete call's `data` is missing or does not satisfy the node's `data_schema`;
 * undefined when it does (or when the node declares no schema). A node with a schema is read by code, so
 * completing it without data would hand that code nothing to check.
 */
export function aiNodeDataSchemaViolation(schema: JsonValue | undefined, args: unknown): string | undefined {
	if (schema === undefined || !args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const data = (args as Record<string, unknown>).data;
	if (data === undefined) return "tool:ai_node.complete needs data: this node declares a data schema (given with its task). Call it again with data that satisfies the schema and text as a short summary.";
	let json: JsonValue;
	try {
		json = assertJsonSafe(data, "data");
	} catch {
		return "tool:ai_node.complete data must be a JSON value.";
	}
	const failure = validateJsonSchemaLite(json, schema, "data");
	return failure ? `tool:ai_node.complete data does not match this node's data_schema: ${failure}` : undefined;
}

/**
 * The readable text of a `{ text, data? }` NodeResult (AINode, ShellNode,
 * ToolNode): `text` is what people and the next AINode read. Any other JSON
 * value has no readable text of its own.
 */
export function resultObjectReadableText(value: JsonValue | undefined): string | undefined {
	if (!isResultObjectShape(value)) return undefined;
	const decoded = decodeAINodeResult(value);
	return decoded.ok ? decoded.value.text : undefined;
}

export function isResultObjectShape(value: JsonValue | undefined): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.keys(value).every((key) => key === "text" || key === "data");
}
