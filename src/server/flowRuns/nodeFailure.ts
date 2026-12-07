import { asJsonObject, type JsonValue } from "../../core";
import {
	materializeUserVisibleToolJson,
	materializeUserVisibleToolText,
} from "../operations/toolDetailMaterialization";

/**
 * Read-side normalization of every recorded `node_runs.error_json` shape.
 * The stored fact stays untouched; every reader gets one readable reason.
 */
export type NodeFailureKind =
	| "model_error"
	| "model_gave_up"
	| "tool_error"
	| "shell_exit"
	| "script_error"
	| "output_guard"
	| "input_guard"
	| "policy_denied"
	| "no_branch"
	| "guard_error"
	| "runtime_exception"
	| "unknown";

type NodeFailureGuardId =
	| "incoming_contract"
	| "input_guard"
	| "output_guard";

export type NodeFailureDTO = {
	kind: NodeFailureKind;
	/** Recorded code; a fixed per-kind value when none was recorded. */
	code: string;
	/** One readable reason (at most 1200 characters). */
	message: string;
	guard_id?: NodeFailureGuardId;
	/** Structured guard expectation; rendered as code, never folded into message. */
	expected?: string;
	actual?: string;
	/** Every recorded diagnostic entry. */
	diagnostics?: Array<{ code: string; message: string }>;
	/** The tool behind a repeated-failure protection, so the page can name it distinctly. */
	tool?: { tool_id: string; display_name: string; target_label?: string; count?: number; limit?: number };
};

export const GENERIC_NODE_FAILURE_MESSAGE =
	"This step failed. Open its details for the recorded reason.";

const MESSAGE_MAX_CHARS = 1200;
const CODE_MAX_CHARS = 120;
const GUARD_VALUE_MAX_CHARS = 400;
const GUARD_EVALUATION_FAILED = "GUARD_EVALUATION_FAILED";

const FIXED_CODES: Record<NodeFailureKind, string> = {
	model_error: "model_error",
	model_gave_up: "model_gave_up",
	tool_error: "tool_error",
	shell_exit: "shell_exit",
	script_error: "script_error",
	output_guard: "guard_rejected",
	input_guard: "guard_rejected",
	policy_denied: "policy_denied",
	no_branch: "decision_no_matching_edge",
	guard_error: GUARD_EVALUATION_FAILED,
	runtime_exception: "runtime_exception",
	unknown: "step_failed",
};

/** Context recovery must explain what a retry can change. */
export function contextFailureRecoveryHint(code: string): string | undefined {
	if (code === "MODEL_CONTEXT_FIXED_INPUT_TOO_LARGE") {
		return "Shorten the required instructions or attachments, or reduce the enabled tools before retrying. Recorded work is preserved.";
	}
	if (code === "AI_NODE_CONTEXT_FIXED_INPUT_TOO_LARGE") {
		return "Shorten the required instructions or attachments before retrying. Start a new run if you change the Graph; Resume alone cannot reduce this required input.";
	}
	if (code === "AI_NODE_CONTEXT_LIMIT_EXCEEDED" || code === "CAPTAIN_CONTEXT_LIMIT_EXCEEDED") {
		return "Resume compacts the history into a checkpoint before calling the model again; recorded work is preserved. If the required instructions or attachments are too large, shorten them before retrying.";
	}
	if (code === "AI_NODE_CONTEXT_COMPACTION_INSUFFICIENT" || code === "CAPTAIN_CONTEXT_COMPACTION_INSUFFICIENT" || code === "agent_context_compaction_insufficient") {
		return "Even right after compaction the request does not fit: shorten the current message or the results it brings in, or choose a model with a larger context window. Recorded work is preserved.";
	}
	return undefined;
}

export function normalizeNodeFailure(
	errorJson: JsonValue | undefined,
): NodeFailureDTO | undefined {
	if (errorJson === undefined || errorJson === null) return undefined;
	const safe = materializeUserVisibleToolJson(errorJson).value;
	if (typeof safe === "string") {
		return {
			kind: "unknown",
			code: FIXED_CODES.unknown,
			message: visibleFailureText(safe, MESSAGE_MAX_CHARS),
		};
	}
	const record = asJsonObject(safe);
	const nested = asJsonObject(record?.error);
	const error = nested ?? record;
	if (!error) {
		return {
			kind: "unknown",
			code: FIXED_CODES.unknown,
			message: GENERIC_NODE_FAILURE_MESSAGE,
		};
	}
	const code = stringValue(error.code);
	const message = stringValue(error.message);
	const text = (value: string) =>
		visibleFailureText(value, MESSAGE_MAX_CHARS);

	// 1. Diagnostic lists (AINode model failure, `ai_node.fail`, Variable writes).
	const diagnostics = diagnosticEntries(error.diagnostics);
	const first = diagnostics[0];
	if (first) {
		const tool = toolProtectionDetail(error.diagnostics, text);
		return {
			kind: diagnosticKind(first.code),
			code: first.code.slice(0, CODE_MAX_CHARS),
			message: text(first.message),
			diagnostics: diagnostics.map((entry) => ({
				code: entry.code.slice(0, CODE_MAX_CHARS),
				message: text(entry.message),
			})),
			...(tool ? { tool } : {}),
		};
	}

	// 2. Guard rejections (output guard on the node, incoming contract / input guard at admission).
	const guardId = guardIdValue(error.guard_id);
	if (guardId) {
		const guardMessage = message ?? GENERIC_NODE_FAILURE_MESSAGE;
		const guardError =
			code === GUARD_EVALUATION_FAILED ||
			guardMessage.includes(GUARD_EVALUATION_FAILED);
		const kind: NodeFailureKind = guardError
			? "guard_error"
			: guardId === "output_guard"
				? "output_guard"
				: "input_guard";
		const expected = guardValue(error.expected);
		const actual = guardValue(error.actual);
		return {
			kind,
			code: (code ?? FIXED_CODES[kind]).slice(0, CODE_MAX_CHARS),
			message: text(guardMessage),
			guard_id: guardId,
			...(expected !== undefined ? { expected } : {}),
			...(actual !== undefined ? { actual } : {}),
		};
	}

	// 3. Decision without a matching edge.
	if (code === "decision_no_matching_edge") {
		return {
			kind: "no_branch",
			code,
			message: text(message ?? "The Decision matched no outgoing edge."),
		};
	}

	// 4. ToolError-shaped failures, including Shell exits.
	if (code && message) {
		const exit = shellExitCode({ code, message });
		return {
			kind:
				exit !== undefined || /exit/i.test(code) ? "shell_exit" : "tool_error",
			code: code.slice(0, CODE_MAX_CHARS),
			message: text(message),
		};
	}

	const hasStack =
		typeof error.stack === "string" || typeof error.name === "string";

	// 5. Admission denied by an ability policy.
	if (message && !code && typeof error.graph_node_id === "string" && !hasStack) {
		return {
			kind: "policy_denied",
			code: FIXED_CODES.policy_denied,
			message: text(message),
		};
	}

	// 6. Runtime exceptions.
	if (hasStack) {
		return {
			kind: "runtime_exception",
			code: (
				code ??
				stringValue(error.name) ??
				FIXED_CODES.runtime_exception
			).slice(0, CODE_MAX_CHARS),
			message: text(message ?? GENERIC_NODE_FAILURE_MESSAGE),
		};
	}

	// 7. Anything else keeps its recorded code and the one generic sentence.
	return {
		kind: "unknown",
		code: (code ?? FIXED_CODES.unknown).slice(0, CODE_MAX_CHARS),
		message: message ? text(message) : GENERIC_NODE_FAILURE_MESSAGE,
	};
}

/** Short lowercase label for one failure; the attempt strip shows it verbatim. */
export function failureLabel(
	failure: Pick<NodeFailureDTO, "kind" | "message" | "code">,
): string {
	switch (failure.kind) {
		case "model_error":
			return "model error";
		case "model_gave_up":
			return "gave up";
		case "tool_error":
			return "tool error";
		case "shell_exit": {
			const exit = shellExitCode(failure);
			return exit === undefined ? "shell error" : `exit ${exit}`;
		}
		case "script_error":
			return "script error";
		case "output_guard":
			return "output guard";
		case "input_guard":
			return "input guard";
		case "policy_denied":
			return "policy denied";
		case "no_branch":
			return "no branch";
		case "guard_error":
			return "guard error";
		case "runtime_exception":
			return "runtime error";
		default:
			return "failed";
	}
}

/** Exit status named by a Shell failure, when the message or code carries one. */
export function shellExitCode(
	failure: Pick<NodeFailureDTO, "message" | "code">,
): number | undefined {
	const match =
		/exit(?:ed)?(?: with)?(?: code| status)?\s+(-?\d+)/i.exec(failure.message) ??
		/exit[_ -]?code[_ :=]+(-?\d+)/i.exec(failure.code);
	if (!match) return undefined;
	const value = Number(match[1]);
	return Number.isInteger(value) ? value : undefined;
}

/** Text bounded to `max` teammates, with an ellipsis when cut. */
export function visibleFailureText(
	value: string,
	max: number,
): string {
	const text = materializeUserVisibleToolText(value).text;
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

function diagnosticKind(code: string): NodeFailureKind {
	if (code === "TOOL_CONSECUTIVE_FAILURE_LIMIT") return "tool_error";
	if (code === "MODEL_CALL_FAILED") return "model_error";
	if (code === "AI_NODE_FAIL_CALLED") return "model_gave_up";
	if (code.startsWith("AI_NODE_")) return "model_error";
	if (code.startsWith("FLOW_VARIABLE_WRITE_")) return "script_error";
	if (code === "decision_no_matching_edge") return "no_branch";
	return "script_error";
}

function diagnosticEntries(
	value: JsonValue | undefined,
): Array<{ code: string; message: string }> {
	if (!Array.isArray(value)) return [];
	const entries: Array<{ code: string; message: string }> = [];
	for (const item of value) {
		const record = asJsonObject(item);
		const code = stringValue(record?.code);
		const message = stringValue(record?.message);
		if (code && message) entries.push({ code, message });
	}
	return entries;
}

export function guardIdValue(
	value: JsonValue | undefined,
): NodeFailureGuardId | undefined {
	return value === "incoming_contract" ||
		value === "input_guard" ||
		value === "output_guard"
		? value
		: undefined;
}

function guardValue(
	value: JsonValue | undefined,
): string | undefined {
	if (value === undefined) return undefined;
	const serialized = typeof value === "string" ? value : JSON.stringify(value);
	if (serialized === undefined) return undefined;
	return visibleFailureText(serialized, GUARD_VALUE_MAX_CHARS);
}

function stringValue(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** `tool_id`/`target_label`/`count`/`limit` recorded by the tool work protection, when the first diagnostic carries them. */
function toolProtectionDetail(
	diagnostics: JsonValue | undefined,
	text: (value: string) => string,
): NodeFailureDTO["tool"] | undefined {
	if (!Array.isArray(diagnostics)) return undefined;
	const detail = asJsonObject(asJsonObject(diagnostics[0])?.detail);
	const toolId = stringValue(detail?.tool_id);
	if (!toolId) return undefined;
	const targetLabel = stringValue(detail?.target_label);
	const count = detail?.count;
	const limit = detail?.limit;
	return {
		tool_id: toolId,
		display_name: toolId.replace(/^tool:/, ""),
		...(targetLabel ? { target_label: text(targetLabel) } : {}),
		...(typeof count === "number" ? { count } : {}),
		...(typeof limit === "number" ? { limit } : {}),
	};
}
