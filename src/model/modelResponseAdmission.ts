import { assertToolInputWithinLimit } from "../core";
import type { ModelResponse, ModelToolCall } from "./response";

export function assertModelResponseToolInputAdmission(
	response: ModelResponse,
): void {
	for (const toolCall of responseToolCalls(response)) {
		assertToolInputWithinLimit(toolCall.arguments_json);
	}
}

function responseToolCalls(response: ModelResponse): ModelToolCall[] {
	if (response.output_parts) {
		return response.output_parts.flatMap((part) =>
			part.kind === "tool_call" ? [part.tool_call] : [],
		);
	}
	return [...(response.tool_calls ?? [])];
}
