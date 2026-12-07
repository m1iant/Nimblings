import { booleanField, stringField, isJsonObject, jsonValueKind, type JsonValue } from "../../core";
import { planModelRetryBackoff } from "../../model";
import {
	jsonRecord,
	numberField,
} from "../readModel/sharedReadHelpers";
import type {
	ModelDebugErrorSummaryDTO,
	ModelDebugJsonSummaryDTO,
	ModelDebugOutputContractValidationDTO,
	ModelDebugUsageSummaryDTO,
} from "../operations/operationRouteContracts";
import { materializeUserVisibleToolText } from "../operations/toolDetailMaterialization";

const MODEL_DEBUG_JSON_SUMMARY_KEY_LIMIT = 8;

export function modelDebugErrorSummary(
	errorJson: JsonValue | undefined,
): ModelDebugErrorSummaryDTO | undefined {
	const error = jsonRecord(errorJson);
	if (!error) return undefined;
	const messageValue = stringField(error, "message");
	const message = messageValue === undefined
		? undefined
		: materializeUserVisibleToolText(messageValue);
	const recoveryHintValue = stringField(error, "recovery_hint");
	const recoveryHint = recoveryHintValue === undefined
		? undefined
		: materializeUserVisibleToolText(recoveryHintValue);

	const summary: ModelDebugErrorSummaryDTO = {
		code: stringField(error, "code"),
		message: message?.text,
		message_omitted: message?.omitted || undefined,
		message_omitted_chars: message?.omittedChars || undefined,
		retryable: booleanField(error, "retryable"),
		provider_id: stringField(error, "provider_id"),
		model_id: stringField(error, "model_id"),
		provider_error_code: stringField(error, "provider_error_code"),
		provider_status: numberField(error, "provider_status"),
		retry_after_ms: numberField(error, "retry_after_ms"),
		recovery_hint: recoveryHint?.text,
		recovery_hint_omitted: recoveryHint?.omitted || undefined,
		recovery_hint_omitted_chars: recoveryHint?.omittedChars || undefined,
	};
	if (summary.retryable !== undefined) {
		summary.retry_backoff = planModelRetryBackoff({
			code: "unknown",
			message: summary.message ?? "",
			retryable: summary.retryable,
			retry_after_ms: summary.retry_after_ms,
		});
	}
	return Object.values(summary).some((value) => value !== undefined)
		? summary
		: undefined;
}

export function modelDebugUsageSummary(
	usageJson: JsonValue | undefined,
): ModelDebugUsageSummaryDTO | undefined {
	const usage = jsonRecord(usageJson);
	if (!usage) return undefined;
	const estimatedCost = jsonRecord(usage.estimated_cost);
	const amount = numberField(estimatedCost, "amount");
	const currency = stringField(estimatedCost, "currency");
	const summary: ModelDebugUsageSummaryDTO = {
		input_tokens: numberField(usage, "input_tokens"),
		output_tokens: numberField(usage, "output_tokens"),
		reasoning_tokens: numberField(usage, "reasoning_tokens"),
		cached_input_tokens: numberField(usage, "cached_input_tokens"),
		total_tokens: numberField(usage, "total_tokens"),
		latency_ms: numberField(usage, "latency_ms"),
		...(amount !== undefined && currency
			? { estimated_cost: { amount, currency } }
			: {}),
		has_provider_usage: usage.provider_usage !== undefined,
		provider_usage: modelDebugJsonSummary(usage.provider_usage),
	};
	return Object.values(summary).some((value) => value !== undefined)
		? summary
		: undefined;
}

export function modelDebugOutputContractValidationSummary(
	responseJson: JsonValue | undefined,
): ModelDebugOutputContractValidationDTO | undefined {
	const response = jsonRecord(responseJson);
	const validation = jsonRecord(response?.output_contract_validation);
	if (!validation) return undefined;

	const source = stringField(validation, "source");
	const validator = stringField(validation, "validator");
	const status = stringField(validation, "status");
	if (
		source !== "structured_result_hint" ||
		validator !== "json_schema_lite" ||
		(status !== "valid" && status !== "invalid")
	) {
		return undefined;
	}

	const errorCode = stringField(validation, "error_code");
	const messageValue = stringField(validation, "message");
	const message = messageValue
		? materializeUserVisibleToolText(messageValue)
		: undefined;
	return {
		source,
		validator,
		status,
		...(isOutputContractValidationErrorCode(errorCode)
			? { error_code: errorCode }
			: {}),
		message: message?.text,
		message_omitted: message?.omitted || undefined,
		message_omitted_chars: message?.omittedChars || undefined,
	};
}

function isOutputContractValidationErrorCode(
	value: string | undefined,
): value is ModelDebugOutputContractValidationDTO["error_code"] {
	return (
		value === "empty_response" ||
		value === "invalid_json" ||
		value === "non_json_value" ||
		value === "schema_validation_failed"
	);
}

function modelDebugJsonSummary(
	value: JsonValue | undefined,
): ModelDebugJsonSummaryDTO | undefined {
	if (value === undefined) return undefined;
	const values = Array.isArray(value)
		? value
		: isJsonObject(value)
			? Object.values(value)
			: [];
	const summary: ModelDebugJsonSummaryDTO = {
		value_kind: jsonValueKind(value),
		has_string_values: values.some((item) => typeof item === "string"),
		has_number_values: values.some((item) => typeof item === "number"),
		has_boolean_values: values.some((item) => typeof item === "boolean"),
		has_null_values: values.some((item) => item === null),
		has_array_values: values.some((item) => Array.isArray(item)),
		has_object_values: values.some(isJsonObject),
	};
	if (Array.isArray(value)) {
		summary.item_count = value.length;
		return summary;
	}
	if (isJsonObject(value)) {
		const keys = Object.keys(value).sort((left, right) =>
			left.localeCompare(right),
		);
		summary.key_count = keys.length;
		summary.keys = keys.slice(0, MODEL_DEBUG_JSON_SUMMARY_KEY_LIMIT);
		summary.keys_truncated = keys.length > MODEL_DEBUG_JSON_SUMMARY_KEY_LIMIT;
		summary.key_limit = MODEL_DEBUG_JSON_SUMMARY_KEY_LIMIT;
	}
	return summary;
}
