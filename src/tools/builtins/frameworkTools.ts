import {
	AI_NODE_COMPLETE_TOOL_DESCRIPTION,
	AI_NODE_FAIL_TOOL_DESCRIPTION,
	USER_INPUT_REQUEST_TOOL_DESCRIPTION,
} from "../../prompts";
import {
	decodeAINodeResult,
	parseQuestionnaireArguments,
	questionnaireMarkdown,
	QUESTIONNAIRE_LIMITS,
	QUESTIONNAIRE_OPEN_QUESTION_MESSAGE,
	type AINodeResult,
	type JsonValue,
	type QuestionnaireQuestion,
} from "../../core";
import { normalizeToolSpec } from "../specMetadata";
import type {
	AnyToolHandler,
	ToolHandler,
	ToolResult,
	ToolSpec,
} from "../types";

export const AI_NODE_COMPLETE_TOOL_ID = "tool:ai_node.complete";
/** What the model sees as the output of an accepted completion; the result itself is the call's arguments. */
export const AI_NODE_COMPLETED_SUMMARY = "AINode completed.";
export const AI_NODE_FAIL_TOOL_ID = "tool:ai_node.fail";
export const USER_INPUT_REQUEST_TOOL_ID = "tool:user.input_request";
export const INPUT_REQUEST_MIXED_BATCH_CODE = "input_request_mixed_batch_invalid";
export const INPUT_REQUEST_MIXED_BATCH_MESSAGE =
	"No tool handlers ran. Send tool:user.input_request alone in its own response, after any other tools have returned.";

export const AI_NODE_COMPLETE_TOOL_SPEC: ToolSpec = normalizeToolSpec({
	tool_id: AI_NODE_COMPLETE_TOOL_ID,
	display_name: "Complete AINode",
	description:
		AI_NODE_COMPLETE_TOOL_DESCRIPTION,
	input_schema: {
		type: "object",
		required: ["text"],
		properties: {
			text: { type: "string", minLength: 1 },
			data: {},
		},
		additionalProperties: false,
	},
	kind: "framework",
	spec_hash: "frameworkAINodeComplete",
	source: { component: "framework", ref: "ai_node.complete" },
	annotations: { framework_control: true, mutating: false },
});

export const AI_NODE_FAIL_TOOL_SPEC: ToolSpec = normalizeToolSpec({
	tool_id: AI_NODE_FAIL_TOOL_ID,
	display_name: "Fail AINode",
	description: AI_NODE_FAIL_TOOL_DESCRIPTION,
	input_schema: {
		type: "object",
		required: ["reason"],
		properties: { reason: { type: "string" } },
		additionalProperties: false,
	},
	kind: "framework",
	spec_hash: "frameworkAINodeFail",
	source: { component: "framework", ref: "ai_node.fail" },
	annotations: { framework_control: true, mutating: false },
});

export const USER_INPUT_REQUEST_TOOL_SPEC: ToolSpec = normalizeToolSpec({
	tool_id: USER_INPUT_REQUEST_TOOL_ID,
	display_name: "Request User Input",
	description:
		USER_INPUT_REQUEST_TOOL_DESCRIPTION,
	input_schema: {
		type: "object",
		required: ["questions"],
		properties: {
			questions: {
				type: "array",
				minItems: QUESTIONNAIRE_LIMITS.minQuestions,
				maxItems: QUESTIONNAIRE_LIMITS.maxQuestions,
				description: "Questions to show the user. Prefer 1 and do not exceed 3.",
				items: {
					type: "object",
					required: ["id", "header", "question", "options"],
					properties: {
						id: { type: "string", description: "Stable identifier for mapping answers (snake_case)." },
						header: { type: "string", description: "Short header label shown in the UI (12 or fewer chars)." },
						question: { type: "string", description: "Single-sentence prompt shown to the user." },
						options: {
							type: "array",
							minItems: QUESTIONNAIRE_LIMITS.minOptions,
							maxItems: QUESTIONNAIRE_LIMITS.maxOptions,
							description: "Provide 2-3 mutually exclusive choices. Put the recommended option first and suffix its label with \"(Recommended)\". Do not include an \"Other\" option; the page adds a free-form \"Other\" choice.",
							items: {
								type: "object",
								required: ["label", "description"],
								properties: {
									label: { type: "string", description: "User-facing label (1-5 words)." },
									description: { type: "string", description: "One short sentence explaining impact/tradeoff if selected." },
								},
								additionalProperties: false,
							},
						},
					},
					additionalProperties: false,
				},
			},
		},
		additionalProperties: false,
	},
	kind: "framework",
	mutating: true,
	spec_hash: "frameworkUserInputRequest",
	source: { component: "framework", ref: "user.input_request" },
	annotations: {
		framework_control: true,
		creates_waiting_input: true,
		deferred_completion: true,
		mutating: true,
	},
});

export function createFrameworkToolHandlers(): AnyToolHandler[] {
	return [
		aiNodeCompleteHandler(),
		aiNodeFailHandler(),
		userInputRequestHandler(),
	];
}

export function aiNodeCompleteHandler(): ToolHandler<AINodeResult> {
	return {
		spec: AI_NODE_COMPLETE_TOOL_SPEC,
		validate(input) {
			const decoded = decodeAINodeResult(input);
			if (!decoded.ok) throw { code: "tool_input_invalid", message: decoded.message, retryable: false };
			return decoded.value;
		},
		execute(input) {
			return frameworkResult(AI_NODE_COMPLETED_SUMMARY, {
				kind: "ai_node.complete",
				text: input.text,
				...(input.data !== undefined ? { data: input.data } : {}),
			});
		},
	};
}

export function aiNodeFailHandler(): ToolHandler<{ reason: string }> {
	return {
		spec: AI_NODE_FAIL_TOOL_SPEC,
		validate(input) {
			const reason = requiredStringArg(
				input,
				"reason",
				"tool:ai_node.fail requires non-empty reason.",
			);
			return { reason };
		},
		execute(input) {
			return frameworkResult("AINode failed by model request.", {
				kind: "ai_node.fail",
				reason: input.reason,
			});
		},
	};
}

/**
 * Models ask through a questionnaire. An InputNode's fixed question (the
 * runtime's own framework call) keeps the plain `{prompt, answer_label}` form.
 */
export function userInputRequestHandler(): ToolHandler<{
	prompt: string;
	answer_label?: string;
	questions?: QuestionnaireQuestion[];
}> {
	return {
		spec: USER_INPUT_REQUEST_TOOL_SPEC,
		schemaFailureHint: QUESTIONNAIRE_OPEN_QUESTION_MESSAGE,
		validate(input, context) {
			if (context.surface === "framework") {
				const prompt = requiredStringArg(
					input,
					"prompt",
					"tool:user.input_request requires non-empty prompt.",
				);
				const answerLabel = optionalStringArg(input, "answer_label");
				return answerLabel ? { prompt, answer_label: answerLabel } : { prompt };
			}
			const parsed = parseQuestionnaireArguments(input);
			if (!parsed.ok)
				throw { code: "tool_input_invalid", message: parsed.message, retryable: false };
			return { prompt: questionnaireMarkdown(parsed.questions), questions: parsed.questions };
		},
		execute(input, context) {
			if (!context.canDeferCompletion) {
				return {
					ok: false,
					summary: "Normalized input request persistence is unavailable.",
					error: {
						code: "input_request_persistence_unavailable",
						message: "Normalized input request persistence is unavailable.",
						retryable: false,
					},
				};
			}
			return {
				...frameworkResult("User input requested.", {
					kind: "user.input_request",
					prompt: input.prompt,
					...(input.answer_label ? { answer_label: input.answer_label } : {}),
					...(input.questions ? { questions: input.questions } : {}),
				}),
				completion: "deferred",
			};
		},
	};
}

function frameworkResult(summary: string, structured: JsonValue): ToolResult {
	return {
		ok: true,
		summary,
		structured,
	};
}

function requiredStringArg(
	input: JsonValue,
	key: string,
	message: string,
): string {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw { code: "tool_input_invalid", message, retryable: false };
	}
	const value = input[key];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw { code: "tool_input_invalid", message, retryable: false };
	}
	return value;
}

function optionalStringArg(input: JsonValue, key: string): string | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return undefined;
	}
	const value = input[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw {
			code: "tool_input_invalid",
			message: `tool:user.input_request optional ${key} must be a non-empty string when provided.`,
			retryable: false,
		};
	}
	return value;
}
