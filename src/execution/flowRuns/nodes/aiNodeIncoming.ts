import { aiNodeResultFromNodeValue, isResultObjectShape, type JsonValue } from "../../../core";
import type { IncomingResult, IncomingResultValue } from "../../../graph";

export type AINodeInputDiagnostic = {
	code: string;
	message: string;
	path?: string;
};

type AINodeIncomingText = {
	/** The single non-empty string handed over by a Execution edge; undefined means this visit has no input. */
	text?: string;
	diagnostics: AINodeInputDiagnostic[];
};

/**
 * What this visit of an AINode receives. Every active execution handoff carries its result. Every delivered value must be
 * a string (a TypeScriptNode return, an upstream AINode's `text`, an InputNode answer). An
 * AINode cannot pick fields out of `data`, so `data` is not passed on: what a following AINode
 * must read from it goes through a TypeScriptNode that writes that message; strings of length 0 count as no input; more than one
 * non-empty string is a readable NodeRun failure, never a concatenation.
 */
export function resolveAINodeIncomingText(
	incoming: readonly IncomingResult[],
): AINodeIncomingText {
	const diagnostics: AINodeInputDiagnostic[] = [];
	const delivered: { edgeId: string; text: string }[] = [];
	for (const item of incoming) {
		const text = aiNodeIncomingString(item);
		if (text === undefined) {
			diagnostics.push({
				code: "ai_node_input_not_string",
				message: `Execution edge ${item.edgeId} from ${item.sourceNodeKind} ${item.sourceNodeId} delivered a ${describeIncomingValue(item.value)} instead of a string. Route this result through a TypeScriptNode that checks it and returns the string for this AINode.`,
				path: item.edgeId,
			});
			continue;
		}
		if (text.length < 1) continue;
		delivered.push({ edgeId: item.edgeId, text });
	}
	if (delivered.length > 1) {
		diagnostics.push({
			code: "ai_node_input_ambiguous",
			message: `AINode received ${delivered.length} non-empty string inputs in one visit (edges ${delivered.map((item) => item.edgeId).join(", ")}); at most one is allowed. Assemble one message in a TypeScriptNode first.`,
		});
	}
	return {
		...(diagnostics.length === 0 && delivered.length === 1 ? { text: delivered[0]?.text } : {}),
		diagnostics,
	};
}

/** The string an AINode may receive from one predecessor result; undefined when the value is not a string. */
function aiNodeIncomingString(item: Pick<IncomingResult, "sourceNodeKind" | "sourceIsSubgraphExit" | "value">): string | undefined {
	if (item.value.kind === "text") return item.value.text;
	if (item.value.kind !== "json") return undefined;
	if (item.sourceNodeKind === "AINode" || (item.sourceIsSubgraphExit && isResultObjectShape(item.value.value))) {
		const result = aiNodeResultFromNodeValue(item.value);
		return result?.text;
	}
	return typeof item.value.value === "string" ? item.value.value : undefined;
}

/** The predecessor result as a plain value for TypeScript `ctx.handoff` and `ctx.inputs[name].value`. */
export function incomingResultPlainValue(value: IncomingResultValue): JsonValue {
	if (value.kind === "text") return value.text;
	if (value.kind === "json") return value.value;
	return { artifact_id: value.artifact_id };
}

/**
 * Readable text for one stored result: text as published; the `text` of a
 * `{ text, data? }` result object; any other JSON serialized; an artifact marker.
 */
export function incomingResultReadableText(
	value: IncomingResultValue,
): string {
	if (value.kind === "text") return value.text;
	if (value.kind === "artifact") return `[artifact:${value.artifact_id}]`;
	const result = aiNodeResultFromNodeValue(value);
	if (result && isResultObjectShape(value.value)) return result.text;
	// A string is handed over as written, never quoted and escaped once more.
	if (typeof value.value === "string") return value.value;
	return JSON.stringify(value.value);
}

function describeIncomingValue(value: IncomingResultValue): string {
	if (value.kind === "artifact") return "file artifact";
	if (value.kind === "text") return "text";
	const inner = value.value;
	if (inner === null) return "JSON null";
	if (Array.isArray(inner)) return "JSON array";
	return typeof inner === "object" ? "JSON object" : `JSON ${typeof inner}`;
}
