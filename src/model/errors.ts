import type { ModelError, ModelResponse } from "./response";
import type { ModelProviderRef } from "../modelContext";

export const MODEL_EMPTY_RESPONSE_CODE = "model_empty_response";
export const MODEL_EMPTY_RESPONSE_MESSAGE = "The model returned no final text or tool calls.";

export class ModelEmptyResponseError extends Error {
	readonly code = MODEL_EMPTY_RESPONSE_CODE;
	readonly retryable = false;

	constructor() {
		super(MODEL_EMPTY_RESPONSE_MESSAGE);
		this.name = "ModelEmptyResponseError";
	}
}

export function fatalAdapterError(
	message: string,
	selection?: Partial<ModelProviderRef>,
): ModelError {
	return {
		code: "fatal_adapter_error",
		message,
		retryable: false,
		provider_id: selection?.provider_id,
		model_id: selection?.model_id,
	};
}

export function failedResponse(error: ModelError): ModelResponse {
	if (error.code === "cancelled") {
		return { status: "cancelled", stop_reason: "cancelled", error };
	}
	if (error.code === "interrupted") {
		return { status: "interrupted", stop_reason: "interrupted", error };
	}
	return { status: "failed", stop_reason: "error", error };
}
