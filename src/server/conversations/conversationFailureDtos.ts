import { turnModelAnswered, turnTerminalPayloadSchema, type TurnTerminalDiagnostics } from "../../storage";
import { safeStringPrefix } from "../../core";
import { contextFailureRecoveryHint } from "../flowRuns/nodeFailure";
import { materializeUserVisibleToolText } from "../operations/toolDetailMaterialization";
import type { ConversationTranscriptTurnRow } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { ConversationTurnFailureDTO } from "./conversationContracts";

// Later requests leave out a Turn no model call answered. Only a request refused locally before any
// model call (including a compaction call, which carries the input too) is known not to have been sent.
const REFUSED_BEFORE_SENDING_HINT =
	"This message was refused before it was sent to the model, so later requests leave it out. Correct the cause and send it again.";
const NOT_ANSWERED_HINT =
	"No model call answered this message, so later requests leave it out. Correct the cause and send it again.";

export function readCaptainTurnFailure(
	context: AppServerContext,
	row: ConversationTranscriptTurnRow,
): { failure: ConversationTurnFailureDTO } | undefined {
	if (row.turn.status !== "failed" || row.turn.actor.kind !== "actor" ||
		row.turn.actor.actor_kind !== "captain") return undefined;
	const latestCall = context.db.sqlite.prepare(`
		SELECT call.model_call_id, operation.outcome,
		       json_extract(call.error_json, '$.code') AS error_code
		FROM model_calls call
		JOIN operations operation ON operation.operation_id=call.model_call_id
		WHERE call.turn_id=? ORDER BY call.call_ordinal DESC LIMIT 1
	`).get(row.turn.turn_id) as { model_call_id: string; outcome: string; error_code: unknown } | undefined;
	const terminal = context.db.sqlite.prepare(`
		SELECT payload_json FROM events
		WHERE subject_kind='turn' AND subject_id=? AND event_type='turn.terminal'
		ORDER BY event_seq DESC LIMIT 1
	`).get(row.turn.turn_id) as { payload_json: string } | undefined;
	const diagnostic = terminal ? storedTerminalDiagnostic(terminal.payload_json) : undefined;
	// The recorded model error, when the Turn kept it.
	const modelError = diagnostic && diagnostic.message.trim()
		? safeStringPrefix(materializeUserVisibleToolText(diagnostic.message).text, 1200) : undefined;
	const requestRefusedCode = latestCall ? undefined : diagnostic?.details?.model_error_code;
	const modelFailure = (code: unknown) => {
		const notice = modelFailureFromCode(code);
		return modelError ? { ...notice, message: modelError } : notice;
	};
	const failure = diagnostic && ["CAPTAIN_AGENT_RUNTIME_LIMIT_EXCEEDED", "TOOL_CONSECUTIVE_FAILURE_LIMIT", "MODEL_CONTEXT_FIXED_INPUT_TOO_LARGE"].includes(diagnostic.code)
		? runtimeFailureFromDiagnostic(diagnostic)
		: latestCall?.outcome === "failure" ? modelFailure(latestCall.error_code)
		: requestRefusedCode !== undefined ? modelFailure(requestRefusedCode)
		: diagnostic ? runtimeFailureFromDiagnostic(diagnostic) : modelFailureFromCode(undefined);
	if (!turnModelAnswered(context.db, row.turn.turn_id)) {
		const anyCall = context.db.sqlite.prepare("SELECT 1 FROM model_calls WHERE turn_id=? LIMIT 1").get(row.turn.turn_id);
		const refusedLocally = !anyCall && (requestRefusedCode !== undefined || diagnostic?.code === "MODEL_CONTEXT_FIXED_INPUT_TOO_LARGE");
		failure.recovery_hint = `${refusedLocally ? REFUSED_BEFORE_SENDING_HINT : NOT_ANSWERED_HINT} ${failure.recovery_hint}`;
	}
	return { failure };
}

function storedTerminalDiagnostic(payloadJson: string): TurnTerminalDiagnostics | undefined {
	try {
		const parsed = turnTerminalPayloadSchema.safeParse(JSON.parse(payloadJson));
		return parsed.success ? parsed.data.diagnostics : undefined;
	} catch { return undefined; }
}

function runtimeFailureFromDiagnostic(diagnostic: TurnTerminalDiagnostics): ConversationTurnFailureDTO {
	const message = safeStringPrefix(materializeUserVisibleToolText(diagnostic.message).text, 1200);
	if (diagnostic.code === "MODEL_CONTEXT_FIXED_INPUT_TOO_LARGE" || diagnostic.code === "CAPTAIN_CONTEXT_COMPACTION_INSUFFICIENT") return {
		category: "provider_context_length",
		message,
		recovery_hint: contextFailureRecoveryHint(diagnostic.code) ?? "Shorten the required input before retrying.",
	};
	if (diagnostic.code === "TOOL_CONSECUTIVE_FAILURE_LIMIT") return {
		category: "work_protection",
		message,
		recovery_hint: "Correct the failing target, then submit your next instruction to allow one new attempt. A successful attempt clears this target's failure count.",
	};
	if (diagnostic.code === "CAPTAIN_AGENT_RUNTIME_LIMIT_EXCEEDED") {
		const details = diagnostic.details;
		const name = details?.limit_name === "max_captain_model_calls_per_turn" ? "model-call"
			: details?.limit_name === "max_captain_tool_invocations_per_turn" ? "tool-call" : undefined;
		const countFields = [details?.limit, details?.model_call_count, details?.tool_invocation_count];
		const countsValid = countFields.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
		return {
			category: "runtime_limit",
			message: name && countsValid
				? `The configured ${name} limit (${details?.limit}) was reached after ${details?.model_call_count} model calls and ${details?.tool_invocation_count} tool calls.${typeof details?.requested_tool_count === "number" && Number.isSafeInteger(details.requested_tool_count) && details.requested_tool_count > 0 ? ` The next request contains ${details.requested_tool_count} tool call(s); those tools were not executed.` : ""}`
				: message,
			recovery_hint: "Raise this explicit limit or choose Unlimited in Settings, then continue with a new instruction. Work already recorded is preserved.",
		};
	}
	return {
		category: "runtime_error",
		message: message || "The runtime could not complete this request.",
		recovery_hint: "Review the recorded work and correct the reported cause before trying again.",
	};
}

function modelFailureFromCode(code: unknown): ConversationTurnFailureDTO {
	switch (code) {
		case "provider_unavailable":
			return { category: code, message: "The model service is unavailable.", recovery_hint: "Check your network connection and configured proxy or VPN, then try again." };
		case "provider_timeout":
			return { category: code, message: "The model request timed out.", recovery_hint: "Check your connection and try again. If this continues, check the model service status." };
		case "provider_auth_failed":
			return { category: code, message: "The model service rejected authorization.", recovery_hint: "Check your model account sign-in, credentials and model access, then try again." };
		case "provider_rate_limited":
			return { category: code, message: "The model service is limiting requests.", recovery_hint: "Wait before trying again, and check your account usage limits if this continues." };
		case "provider_context_length":
			return { category: code, message: "The conversation exceeds the model's context limit.", recovery_hint: "Continue with a shorter request or correction. Recorded work is preserved; older history is reduced when needed." };
		case "provider_content_filter":
			return { category: code, message: "The model service declined this request under its content rules.", recovery_hint: "Review your request and adjust it before trying again." };
		case "provider_bad_request":
			return { category: code, message: "The model service could not accept the request.", recovery_hint: "Check the selected model and request settings before trying again." };
		case "adapter_configuration_error":
			return { category: code, message: "The model connection is not configured correctly.", recovery_hint: "Check the model provider configuration before trying again." };
		case "provider_stream_protocol_error":
			return { category: code, message: "The model response could not be read completely.", recovery_hint: "Try again. If this continues, check the model connection and provider configuration." };
		case "cancelled":
			return { category: code, message: "The model request was cancelled.", recovery_hint: "Review any work already recorded before submitting another request." };
		case "interrupted":
			return { category: code, message: "The model request was interrupted.", recovery_hint: "Review any work already recorded before submitting another request." };
		default:
			return { category: "unknown", message: "This request could not be completed.", recovery_hint: "Review any work already recorded before trying again." };
	}
}
