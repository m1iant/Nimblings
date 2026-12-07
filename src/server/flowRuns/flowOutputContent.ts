import { matchesContentSession, textContentResponse } from "../readModel/textContentResponse";
import {
	isResultObjectShape,
	type JsonValue,
	aiNodeResultFromNodeValue,
	safeStringPrefix,
	USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
	wellFormedJson,
	wellFormedText,
} from "../../core";
import {
	listNodeResultsSync,
	readOutputNodeEmissionSync,
	type NodeResultRow,
	type OutputNodeEmissionRow,
	listFlowRunVariables,
	readFlowRun,
} from "../../storage";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { publicFlowRunVariableText } from "./flowRunPageDtos";


export async function prepareFlowRunVariableContentResponse(
	context: AppServerContext,
	input: { sessionId: string; flowRunId: string; variableName: string },
): Promise<{ status_code: 200 | 404; headers: Record<string, string>; body: string }> {
	const notFound = () => textContentResponse(404, "Variable value not found.");
	if (!matchesContentSession(context, input.sessionId)) return notFound();
	const flowRun = await readFlowRun(context.db, input.flowRunId);
	// FlowRun rows are scoped to this session's database.
	if (!flowRun) return notFound();
	const row = (await listFlowRunVariables(context.db, input.flowRunId)).find((item) => item.variable_name === input.variableName);
	if (!row?.is_set || row.value_json === undefined || row.graph_version_id !== flowRun.graph_version_id) return notFound();
	return textContentResponse(200, publicFlowRunVariableText(row.value_json));
}


/** Read the recorded result from one exact FlowRun, without a preview limit. */
export async function prepareFlowRunNodeResultContentResponse(
	context: AppServerContext,
	input: { sessionId: string; flowRunId: string; nodeResultId: string },
): Promise<{ status_code: 200 | 404; headers: Record<string, string>; body: string }> {
	const notFound = () => textContentResponse(404, "Node result not found.");
	if (!matchesContentSession(context, input.sessionId)) return notFound();
	const result = (await listNodeResultsSync(context.db, input.flowRunId)).find(
		(row) => row.node_result_id === input.nodeResultId && row.flow_run_id === input.flowRunId,
	);
	if (!result) return notFound();
	return textContentResponse(200, readableFlowRunOutputContent(nodeResultContentSource(result), result.value_kind));
}



type FlowRunOutputContentResponse = {
	status_code: 200 | 404;
	headers: Record<string, string>;
	body: string;
};

export async function prepareFlowRunOutputContentResponse(
	context: AppServerContext,
	input: {
		sessionId: string;
		flowRunId: string;
		outputEmissionId: string;
	},
): Promise<FlowRunOutputContentResponse> {
	if (!matchesContentSession(context, input.sessionId)) {
		return textContentResponse(404, "Output not found.");
	}
	const output = await readOutputNodeEmissionSync(context.db, input.outputEmissionId);
	if (!output || output.flow_run_id !== input.flowRunId) {
		return textContentResponse(404, "Output not found.");
	}
	const source = (await listNodeResultsSync(context.db, input.flowRunId)).find(
		(result) => result.node_result_id === output.source_node_result_id,
	);
	return textContentResponse(
		200,
		readableFlowRunOutputContent(outputEmissionContentSource(output, source), source?.value_kind),
	);
}

type FlowRunOutputValueKind = "text" | "json" | "artifact";

/**
 * What a NodeResult's readable content is built from: a structured result's
 * stored JSON (its `result_text` holds only the readable `text` of a
 * `{ text, data }` result), otherwise its text.
 */
/** A published output shows its source NodeResult whole; without that row, its stored text. */
export function outputEmissionContentSource(
	output: Pick<OutputNodeEmissionRow, "output_text">,
	source?: Pick<NodeResultRow, "value_kind" | "json_body" | "text_body" | "result_text">,
): string {
	return source ? nodeResultContentSource(source) : output.output_text;
}

export function nodeResultContentSource(result: Pick<NodeResultRow, "value_kind" | "json_body" | "text_body" | "result_text">): string {
	return result.value_kind === "json" && result.json_body !== undefined
		? JSON.stringify(result.json_body)
		: result.text_body ?? result.result_text;
}

/** The readable content cut to the inline preview budget. */
export function previewFlowRunOutputContent(outputText: string, valueKind?: FlowRunOutputValueKind) {
	const visible = readableFlowRunOutputContent(outputText, valueKind);
	const text = safeStringPrefix(visible, USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS);
	const omittedChars = Math.max(0, visible.length - text.length);
	return { text, omitted: omittedChars > 0, omittedChars };
}

/** Complete business output, as written; only the inline presentation owns a preview budget. */
export function readableFlowRunOutputContent(
	outputText: string,
	valueKind: FlowRunOutputValueKind = "text",
): string {
	if (valueKind !== "json") return wellFormedText(outputText);
	let value: JsonValue;
	try {
		value = JSON.parse(outputText) as JsonValue;
	} catch {
		return wellFormedText(outputText);
	}
	if (typeof value === "string") return wellFormedText(value);
	// A `{ text, data? }` result (AINode, ShellNode, ToolNode): its readable
	// text, then the complete `data` as one JSON block.
	const result = aiNodeResultFromNodeValue({ kind: "json", value });
	if (result && isResultObjectShape(value)) {
		const text = wellFormedText(result.text);
		return result.data === undefined ? text : `${text}\n\n\`\`\`json\n${JSON.stringify(wellFormedJson(result.data), null, 2)}\n\`\`\``;
	}
	// Preserve business JSON types and keys so the UI can format the result.
	return JSON.stringify(wellFormedJson(value), null, 2);
}

