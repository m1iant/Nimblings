import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	parseJsonValue,
	stableJson,
} from "../utils";
import {
	stringArray,
	grepMatchLine,
	inputRequestQuestion,
	parseToolResultImages,
	type JsonObject,
	type JsonValue,
} from "../../core";
import type {
	ToolError,
	ToolResult,
} from "../../tools";

export const TOOL_RESULT_RENDER_PROFILE = "toolResult";
export const INPUT_ANSWER_TOOL_RESULT_CODEC = "inputAnswer";

export type NormalizedToolResult = {
	tool_invocation_id: string;
	ok: boolean;
	payload_kind: "tool_result";
	payload: JsonObject;
	render_profile: typeof TOOL_RESULT_RENDER_PROFILE;
	error: ToolError | null;
};

export type PreparedToolResultItem = {
	item_id: string;
	conversation_id: string;
	producer_turn_id: string;
	item_kind: "tool_result";
	json_body?: JsonValue;
	artifact_id?: string;
};

type ModelOriginToolInvocationOwner = {
	tool_invocation_id: string;
	conversation_id: string;
	turn_id: string;
	tool_id: string;
	source_model_call_id: string;
	source_tool_call_item_id: string;
	result_item_id: string | null;
	call_json: string;
};

export function readModelOriginToolInvocationOwner(
	tx: StorageReader,
	toolInvocationId: string,
): ModelOriginToolInvocationOwner {
	const invocation = tx.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id, turn_row.conversation_id,
			       turn_row.turn_id, tool.tool_id,
			       tool.source_model_call_id, tool.source_tool_call_item_id,
			       tool.result_item_id, call_item.json_body AS call_json
			FROM tool_invocations tool
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			JOIN conversation_items call_item
			  ON call_item.item_id=tool.source_tool_call_item_id
			WHERE tool.tool_invocation_id = ?
    `)
		.get(toolInvocationId) as ModelOriginToolInvocationOwner | undefined;
	if (!invocation) {
		throw new Error(
			`Missing started model-origin ToolInvocation ${toolInvocationId}.`,
		);
	}
	return invocation;
}

export function normalizeToolResult(
	tx: StorageReader,
	toolInvocationId: string,
	result: ToolResult,
): NormalizedToolResult {
	const specialized = normalizeSpecializedToolResult(
		tx,
		toolInvocationId,
		result,
	);
	if (specialized) return specialized;
	const payload: Record<string, JsonValue> = { summary: result.summary };
	if (result.images?.length) {
		const images = parseToolResultImages(result.images);
		if (images.some((image) => image.source_tool_invocation_id !== toolInvocationId ||
			!result.contentRefs?.includes(image.artifact_id)))
			throw new Error("Tool image does not belong to its result.");
		payload.images = images;
	}
	if (result.structured !== undefined) payload.structured = result.structured;
	if (result.modelText !== undefined) {
		const source = equivalentModelTextSource(result.modelText, result);
		if (source) payload.model_text_source = source;
		else payload.model_text = result.modelText;
	}
	if (result.uiText !== undefined) {
		if (result.uiText === result.summary) payload.ui_text_source = "summary";
		else if (
			result.modelText !== undefined &&
			result.uiText === result.modelText
		) {
			payload.ui_text_source = "model_text";
		} else payload.ui_text = result.uiText;
	}
	if (result.contentRefs && result.contentRefs.length > 0) {
		payload.artifact_ids = [...new Set(result.contentRefs)];
	}
	const normalized: NormalizedToolResult = {
		tool_invocation_id: toolInvocationId,
		ok: result.ok,
		payload_kind: "tool_result",
		payload,
		render_profile: TOOL_RESULT_RENDER_PROFILE,
		error: result.error ?? null,
	};
	return normalized;
}

export function materializeToolResult(
	tx: StorageReader,
	normalized: NormalizedToolResult,
): ToolResult {
	assertNormalizedToolResult(normalized);
	const payload = normalized.payload;
	const specialized = materializeSpecializedToolResult(tx, normalized);
	if (specialized) return specialized;
	const summary = requiredString(payload.summary, "Tool result summary");
	const structured = payload.structured as JsonValue | undefined;
	const modelText = materializeEquivalentModelText(
		payload,
		summary,
		structured,
	);
	const uiText = materializeEquivalentUiText(payload, summary, modelText);
	const contentRefs = stringArray(payload.artifact_ids);
	const images = parseToolResultImages(payload.images);
	return {
		ok: normalized.ok,
		summary,
		...(modelText !== undefined ? { modelText } : {}),
		...(uiText ? { uiText } : {}),
		...(structured !== undefined ? { structured } : {}),
		...(contentRefs.length > 0 ? { contentRefs } : {}),
		...(images.length > 0 ? { images } : {}),
		...(normalized.error ? { error: normalized.error } : {}),
	};
}

function normalizeSpecializedToolResult(
	tx: StorageReader,
	toolInvocationId: string,
	result: ToolResult,
): NormalizedToolResult | undefined {
	const row = tx.sqlite
		.prepare(
			"SELECT tool_id FROM tool_invocations WHERE tool_invocation_id = ?",
		)
		.get(toolInvocationId) as { tool_id: string } | undefined;
	if (!row)
		throw new Error(`Missing started ToolInvocation ${toolInvocationId}.`);
	if (!result.ok) return undefined;
	const boundedStructured = normalizeBoundedStructuredToolResult(
		toolInvocationId,
		row.tool_id,
		result,
	);
	if (boundedStructured) return boundedStructured;
	if (row.tool_id.startsWith("tool:introspection.") && result.structured && typeof result.structured === "object" && !Array.isArray(result.structured) && result.structured.kind === "introspection.result") {
		return { tool_invocation_id: toolInvocationId, ok: true, payload_kind: "tool_result", payload: { codec: "boundedStructured", summary: result.summary, model_render: "introspection.result", model_text: result.modelText ?? result.summary, structured: result.structured }, render_profile: TOOL_RESULT_RENDER_PROFILE, error: null };
	}
	if (row.tool_id !== "tool:graph.inspect") return undefined;
	const structured = requiredObject(result.structured, "Graph inspect result");
	const payload: Record<string, JsonValue> = {
		summary: result.summary,
		codec: "graphInspectEvidence",
		structured,
	};
	if (result.modelText !== undefined) payload.model_text = result.modelText;
	if (result.uiText) payload.ui_text = result.uiText;
	if (result.contentRefs && result.contentRefs.length > 0) {
		payload.artifact_ids = [...new Set(result.contentRefs)];
	}
	const normalized: NormalizedToolResult = {
		tool_invocation_id: toolInvocationId,
		ok: true,
		payload_kind: "tool_result",
		payload,
		render_profile: TOOL_RESULT_RENDER_PROFILE,
		error: null,
	};
	materializeSpecializedToolResult(tx, normalized);
	return normalized;
}

function materializeSpecializedToolResult(
	tx: StorageReader,
	normalized: NormalizedToolResult,
): ToolResult | undefined {
	const payload = normalized.payload;
	if (payload.codec === INPUT_ANSWER_TOOL_RESULT_CODEC) {
		return materializeInputAnswerToolResult(tx, normalized);
	}
	if (payload.codec === "boundedStructured") {
		return materializeBoundedStructuredToolResult(normalized);
	}
	if (payload.codec !== "graphInspectEvidence") return undefined;
	const structured = requiredObject(
		payload.structured,
		"Graph inspect retained evidence",
	);
	const summary = requiredString(payload.summary, "Tool result summary");
	const contentRefs = stringArray(payload.artifact_ids);
	const orderedStructured = requiredObject(
		parseJsonValue(stableJson(structured)),
		"Graph inspect materialized result",
	);
	return {
		ok: normalized.ok,
		summary,
		modelText:
			optionalString(payload.model_text) ?? JSON.stringify(orderedStructured),
		...(optionalString(payload.ui_text)
			? { uiText: optionalString(payload.ui_text) }
			: {}),
		structured: orderedStructured,
		...(contentRefs.length > 0 ? { contentRefs } : {}),
		...(normalized.error ? { error: normalized.error } : {}),
	};
}

export function materializeInputAnswerToolResult(
	tx: StorageReader,
	normalized: NormalizedToolResult,
): ToolResult {
	if (!normalized.ok || normalized.error !== null) {
		throw new Error("Input answer ToolResult must be a successful result.");
	}
	const payload = normalized.payload;
	if (
		stableJson(Object.keys(payload).sort()) !==
		stableJson(["answer_json", "codec", "structured", "summary"])
	) {
		throw new Error("Input answer ToolResult payload is malformed.");
	}
	const summary = requiredString(payload.summary, "Input answer summary");
	if (summary !== "User answered required input.") {
		throw new Error("Input answer ToolResult summary is invalid.");
	}
	const answerJson = requiredString(
		payload.answer_json,
		"Input answer normalized JSON",
	);
	const answer = parseJsonValue(answerJson);
	if (answer === undefined || stableJson(answer) !== answerJson) {
		throw new Error("Input answer normalized JSON is invalid.");
	}
	const invocation = readModelOriginToolInvocationOwner(
		tx,
		normalized.tool_invocation_id,
	);
	if (
		invocation.tool_id !== "tool:user.input_request" ||
		!invocation.result_item_id
	) {
		throw new Error("Input answer ToolResult owner is invalid.");
	}
	const answerText = typeof answer === "string" ? answer : answerJson;
	const expectedStructured = inputAnswerStructured(
		invocation,
		invocation.result_item_id,
		answerText,
	);
	const structured = requiredObject(
		payload.structured,
		"Input answer model-visible structure",
	);
	if (stableJson(structured) !== stableJson(expectedStructured)) {
		throw new Error("Input answer ToolResult structure mismatches its owners.");
	}
	return {
		ok: true,
		summary,
		modelText: answerText,
		structured,
	};
}

export function inputAnswerStructured(
	invocation: ModelOriginToolInvocationOwner,
	resultItemId: string,
	answerText: string,
): JsonObject {
	const call = requiredObject(
		parseJsonValue(invocation.call_json),
		"Input request Tool-call Item",
	);
	const argumentsJson = requiredObject(
		call.arguments_json,
		"Input request arguments",
	);
	const asked = inputRequestQuestion(argumentsJson);
	const prompt = optionalString(asked.prompt);
	const answerLabel = optionalString(argumentsJson.answer_label);
	return {
		kind: "user.input_response",
		input_request_id: invocation.tool_invocation_id,
		answer_text: answerText,
		response_message_id: resultItemId,
		request_message_id: invocation.source_tool_call_item_id,
		tool_invocation_id: invocation.tool_invocation_id,
		request_model_call_id: invocation.source_model_call_id,
		...(prompt ? { prompt } : {}),
		...(answerLabel ? { answer_label: answerLabel } : {}),
		// Pages show a questionnaire answer as "header: choice"; the model reads answer_text.
		...(asked.questions ? { questions: asked.questions } : {}),
	};
}

function normalizeBoundedStructuredToolResult(
	toolInvocationId: string,
	toolId: string,
	result: ToolResult,
): NormalizedToolResult | undefined {
	let modelRender = boundedStructuredModelRender(toolId);
	if (!modelRender || result.structured === undefined) return undefined;
	// A command's text (exit code, wall time, stdout and stderr in arrival order) cannot be rebuilt
	// from the stored previews, so it is kept as sent.
	const shellOutput = modelRender === "shell_preview" && result.modelText !== undefined;
	if (shellOutput) modelRender = "shell_output";
	const payload: Record<string, JsonValue> = {
		summary: result.summary,
		codec: "boundedStructured",
		model_render: modelRender,
		structured: result.structured,
		...(shellOutput ? { model_text: result.modelText as string } : {}),
	};
	if (
		result.uiText &&
		result.uiText !== result.summary &&
		result.uiText !== result.modelText
	) {
		payload.ui_text = result.uiText;
	}
	if (result.contentRefs && result.contentRefs.length > 0) {
		payload.artifact_ids = [...new Set(result.contentRefs)];
	}
	return {
		tool_invocation_id: toolInvocationId,
		ok: result.ok,
		payload_kind: "tool_result",
		payload,
		render_profile: TOOL_RESULT_RENDER_PROFILE,
		error: result.error ?? null,
	};
}

function boundedStructuredModelRender(toolId: string): string | undefined {
	if (toolId === "tool:file.read") return "file_read_preview";
	if (toolId === "tool:file.write" || toolId === "tool:file.update") return "summary";
	if (toolId === "tool:search.glob") return "search_glob_lines";
	if (toolId === "tool:search.grep") return "search_grep_lines";
	if (toolId === "tool:shell.exec") return "shell_preview";
	if (toolId.startsWith("tool:teammate.")) return "teammate_summary";
	return undefined;
}

/** Results without a projection note render exactly as they were sent. */
function truncationNote(structured: Record<string, unknown>): string[] {
	return typeof structured.truncation_note === "string" ? [structured.truncation_note] : [];
}

function materializeBoundedStructuredToolResult(
	normalized: NormalizedToolResult,
): ToolResult {
	const payload = normalized.payload;
	const summary = requiredString(payload.summary, "Tool result summary");
	const structured = requiredObject(
		payload.structured,
		"Bounded Tool result payload",
	);
	const modelRender = requiredString(
		payload.model_render,
		"Bounded Tool result model render",
	);
	let modelText: string;
	if (modelRender === "summary") {
		modelText = summary;
	} else if (modelRender === "file_read_preview") {
		modelText = optionalString(structured.preview) ?? summary;
	} else if (modelRender === "search_glob_lines") {
		modelText = [...stringArray(structured.returned_paths), ...truncationNote(structured)].join("\n");
	} else if (modelRender === "search_grep_lines") {
		modelText = requiredArray(
			structured.returned_matches,
			"Search returned matches",
		)
			.map((value) => {
				const match = requiredObject(value, "Search returned match");
				return grepMatchLine({
					path: requiredString(match.path, "Search match path"),
					line: requiredNonnegativeInteger(match.line, "Search match line"),
					column: requiredNonnegativeInteger(match.column, "Search match column"),
					text: requiredString(match.text, "Search match text"),
					line_truncated: match.line_truncated === true,
				});
			})
			.concat(truncationNote(structured))
			.join("\n");
	} else if (modelRender === "shell_output") {
		modelText = requiredString(payload.model_text, "Saved Shell output text");
	} else if (modelRender === "shell_preview") {
		if (structured.mode === "background") {
			modelText = summary;
		} else {
			const stdout = optionalString(structured.stdout_preview)?.trim() ?? "";
			const stderr = optionalString(structured.stderr_preview)?.trim() ?? "";
			modelText = normalized.ok
				? stdout
				: [stdout, stderr].filter((value) => value.length > 0).join("\n");
		}
	} else if (modelRender === "introspection.result") {
		modelText = requiredString(payload.model_text, "Saved Introspection response text");
	} else if (modelRender === "teammate_summary") {
		modelText = stableJson(structured);
	} else {
		throw new Error(`Unsupported bounded Tool result render ${modelRender}.`);
	}
	const contentRefs = stringArray(payload.artifact_ids);
	return {
		ok: normalized.ok,
		summary,
		...(modelText !== undefined ? { modelText } : {}),
		...(optionalString(payload.ui_text)
			? { uiText: optionalString(payload.ui_text) }
			: {}),
		structured,
		...(contentRefs.length > 0 ? { contentRefs } : {}),
		...(normalized.error ? { error: normalized.error } : {}),
	};
}

export function assertNormalizedToolResult(
	value: unknown,
): asserts value is NormalizedToolResult {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Normalized ToolResult must be an object.");
	}
	const record = value as Partial<NormalizedToolResult>;
	if (
		typeof record.tool_invocation_id !== "string" ||
		typeof record.ok !== "boolean" ||
		record.payload_kind !== "tool_result" ||
		record.render_profile !== TOOL_RESULT_RENDER_PROFILE ||
		!record.payload ||
		typeof record.payload !== "object" ||
		Array.isArray(record.payload) ||
		(record.error !== null &&
			record.error !== undefined &&
			typeof record.error !== "object")
	) {
		throw new Error("Normalized ToolResult is malformed.");
	}
	requiredString(record.payload.summary, "Tool result summary");
}

function equivalentModelTextSource(
	text: string,
	result: ToolResult,
): string | undefined {
	if (text === result.summary) return "summary";
	if (result.structured === undefined) return undefined;
	if (text === JSON.stringify(result.structured)) return "structured_json";
	if (text === stableJson(result.structured)) return "structured_stable";
	return undefined;
}

function materializeEquivalentModelText(
	payload: JsonObject,
	summary: string,
	structured: JsonValue | undefined,
): string | undefined {
	const stored = optionalString(payload.model_text);
	if (stored !== undefined) return stored;
	const source = optionalString(payload.model_text_source);
	if (source === undefined) return undefined;
	if (source === "summary") return summary;
	if (structured === undefined) {
		throw new Error("Tool result Model text source requires structured data.");
	}
	if (source === "structured_json") return JSON.stringify(structured);
	if (source === "structured_stable") return stableJson(structured);
	throw new Error(`Unsupported Tool result Model text source ${source}.`);
}

function materializeEquivalentUiText(
	payload: JsonObject,
	summary: string,
	modelText: string | undefined,
): string | undefined {
	const stored = optionalString(payload.ui_text);
	if (stored !== undefined) return stored;
	const source = optionalString(payload.ui_text_source);
	if (source === undefined) return undefined;
	if (source === "summary") return summary;
	if (source === "model_text" && modelText !== undefined) return modelText;
	throw new Error(`Unsupported Tool result UI text source ${source}.`);
}

export function requiredString(value: unknown, label: string): string {
	if (typeof value !== "string") throw new Error(`${label} is missing.`);
	return value;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function requiredObject(value: unknown, label: string): JsonObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} must be an object.`);
	}
	return value as JsonObject;
}

function requiredArray(value: unknown, label: string): JsonValue[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
	return value as JsonValue[];
}

function requiredNonnegativeInteger(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${label} must be a non-negative integer.`);
	}
	return value;
}

