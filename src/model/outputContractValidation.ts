import { type JsonValue, isJsonSafe, validateJsonSchemaLite } from "../core";
import type {
	ModelOutputContractValidation,
	ModelResponse,
} from "./response";
import type {
	ModelRequest,
} from "../modelContext";

export function applyModelOutputContractValidation(
	request: ModelRequest,
	response: ModelResponse,
): ModelResponse {
	if (response.status !== "completed") return response;
	if (!isObjectSchema(request.output_contract?.structured_result_hint)) {
		return response;
	}

	return {
		...response,
		output_contract_validation: validateStructuredAssistantText(
			response.assistant_text,
			request.output_contract.structured_result_hint,
		),
	};
}

export function validateStructuredAssistantText(
	assistantText: string | undefined,
	schema: JsonValue,
): ModelOutputContractValidation {
	const base = {
		source: "structured_result_hint" as const,
		validator: "json_schema_lite" as const,
	};
	if (!assistantText || assistantText.trim().length === 0) {
		return {
			...base,
			status: "invalid",
			error_code: "empty_response",
			message:
				"Structured output validation expected assistant_text containing JSON.",
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(assistantText);
	} catch (error) {
		return {
			...base,
			status: "invalid",
			error_code: "invalid_json",
			message:
				error instanceof Error
					? error.message
					: "assistant_text was not valid JSON.",
		};
	}

	if (!isJsonSafe(parsed)) {
		return {
			...base,
			status: "invalid",
			error_code: "non_json_value",
			message: "Parsed assistant_text was not a JSON-safe value.",
		};
	}

	const schemaFailure = validateJsonSchemaLite(parsed, schema);
	if (schemaFailure) {
		return {
			...base,
			status: "invalid",
			error_code: "schema_validation_failed",
			message: schemaFailure,
		};
	}

	return {
		...base,
		status: "valid",
	};
}

function isObjectSchema(value: JsonValue | undefined): value is JsonValue {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
