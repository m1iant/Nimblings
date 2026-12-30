import type { AdapterStreamInput } from "../adapter";
import { type ProviderToolMappings } from "../http/toolNameMapping";
import { type ImageEncoder, imageEncoder } from "../../modelInputImages";
import { type JsonValue, type ModelReasoningEffort, outputReserveTokens, assertJsonSafe, resolveFallbackReasoningEffort } from "../../../core";
import { type AnthropicMessagePayload, anthropicInputPayloads } from "../http/inputItemPayloads";
import { optionalNumber, requestLimits, isRecord } from "../http/valueReaders";
import { providerStrictJsonSchemaPayload, providerToolInputSchema } from "../http/jsonSchemaPayload";
import { REGISTERED_TOOL_DESCRIPTION } from "../../../prompts";
import { describeModelTool } from "../../../modelContext";

const modelsWithoutTemperature = new Set([
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"claude-haiku-5-5",
	"claude-fable-5-2",
]);

export function anthropicMessagesRequestBody(
	input: AdapterStreamInput,
	toolMappings: ProviderToolMappings,
	encodeImage: ImageEncoder = imageEncoder(input),
	options: { defaultReasoningEffort?: ModelReasoningEffort } = {},
):
	| {
			model: string;
			max_tokens: number;
			temperature?: number;
			system?: JsonValue[];
			messages: AnthropicMessagePayload[];
			tools?: JsonValue[];
			tool_choice?: { type: "auto" | "none" };
			output_config?: JsonValue;
			stream: true;
	  }
	| undefined {
	const tools = anthropicToolPayloads(toolMappings);
	const limits = requestLimits(input);
	const reasoningEffort =
		input.request.inference?.reasoning_effort ??
		options.defaultReasoningEffort ??
		(limits.default_reasoning_effort === undefined
			? resolveFallbackReasoningEffort(limits.supported_reasoning_efforts)
			: undefined);
	const outputConfig = anthropicOutputConfig(input, reasoningEffort);
	const { systemItems, messages } = anthropicInputPayloads(
		input.request.input,
		encodeImage,
	);

	if (messages.length === 0) return undefined;
	const modelId = input.request.model.model_id;
	const temperature = modelsWithoutTemperature.has(modelId)
		? undefined
		: optionalNumber(input.request.inference?.temperature);
	// Anthropic caches only up to explicit breakpoints: the stable prefix is the tool
	// definitions followed by the system text, so both carry one.
	const cachedTools = tools
		? tools.map((tool, index) => (index === tools.length - 1 && isRecord(tool)
			? { ...tool, cache_control: { type: "ephemeral" } }
			: tool))
		: undefined;
	return {
		model: modelId,
		max_tokens: outputReserveTokens(limits, input.request.inference?.max_tokens),
		...(temperature !== undefined ? { temperature } : {}),
		...(systemItems.length > 0
			? { system: [{ type: "text", text: systemItems.join("\n\n"), cache_control: { type: "ephemeral" } }] }
			: {}),
		messages,
		...(cachedTools ? { tools: cachedTools } : {}),
		...(input.request.tool_choice
			? { tool_choice: { type: input.request.tool_choice } }
			: {}),
		...(outputConfig ? { output_config: outputConfig } : {}),
		stream: true,
	};
}

function anthropicOutputConfig(
	input: AdapterStreamInput,
	reasoningEffort?: ModelReasoningEffort,
): JsonValue | undefined {
	const schema = input.request.output_contract?.structured_result_hint;
	const format = isRecord(schema)
		? {
				type: "json_schema",
				schema: providerStrictJsonSchemaPayload(
					schema as Record<string, JsonValue>,
				),
			}
		: undefined;
	const effort =
		reasoningEffort && reasoningEffort !== "none" ? reasoningEffort : undefined;
	if (!format && !effort) return undefined;
	return {
		...(effort ? { effort } : {}),
		...(format ? { format } : {}),
	};
}

export function anthropicToolPayloads(
	mappings: ProviderToolMappings,
): JsonValue[] | undefined {
	if (mappings.entries.length === 0) return undefined;
	return mappings.entries.map((entry) =>
		assertJsonSafe(
			{
				name: entry.providerName,
				description: REGISTERED_TOOL_DESCRIPTION(entry.tool.id, describeModelTool(entry.tool)),
				input_schema: providerToolInputSchema(entry.tool.input_schema),
			},
			"Anthropic tool payload",
		),
	);
}
