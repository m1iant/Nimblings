import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "../../../../core";
import type { ModelResponse, ModelToolCall } from "../../../../model";

/** The envelope indexes a response; the captured value preserves its phases, reasoning and metadata. */
export function admitCapturedModelResponse(
	value: JsonValue,
	content: string | null,
	tools: readonly ModelToolCall[],
): Readonly<ModelResponse> {
	if (!value || typeof value !== "object" || Array.isArray(value) || value.status !== "completed" ||
		(value.assistant_text ?? null) !== content || !Array.isArray(value.tool_calls ?? [])) throw new Error("Captured response differs from its normalized envelope.");
	const projection = (calls: readonly ModelToolCall[]) => calls.map(call => ({
		tool_call_id: call.tool_call_id, tool_id: call.tool_id, arguments_json: call.arguments_json,
	}));
	const response = value as unknown as ModelResponse;
	if (!isDeepStrictEqual(projection(response.tool_calls ?? []), projection(tools))) throw new Error("Captured tool calls differ from their envelope.");
	if (response.output_parts !== undefined && (!Array.isArray(response.output_parts) || response.output_parts.some(part => !part || !["assistant_text", "reasoning", "reasoning_summary", "tool_call"].includes(part.kind)))) throw new Error("Captured response has invalid output parts.");
	const partCalls = response.output_parts?.filter(part => part.kind === "tool_call").map(part => part.tool_call);
	if (partCalls?.length && !isDeepStrictEqual(projection(partCalls), projection(tools))) throw new Error("Captured output-part calls differ from their envelope.");
	return response;
}
