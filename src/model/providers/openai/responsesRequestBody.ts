import type { AdapterStreamInput } from "../adapter";
import { type ProviderToolMappings } from "../http/toolNameMapping";
import { type ModelReasoningEffort, type JsonValue, outputReserveTokens, assertJsonSafe, resolveFallbackReasoningEffort } from "../../../core";
import { type ImageEncoder, wireEncoder } from "../../modelInputImages";
import { requestLimits, isRecord, optionalNumber } from "../http/valueReaders";
import { PROVIDER_FALLBACK_INSTRUCTIONS, REGISTERED_TOOL_DESCRIPTION } from "../../../prompts";
import { openAiInputPayloads, hasProviderInputContent, isInstructionItem, renderProviderInputText } from "../http/inputItemPayloads";
import { providerStrictJsonSchemaPayload, providerToolInputSchema } from "../http/jsonSchemaPayload";
import { describeModelTool, type ModelInputItem } from "../../../modelContext";

export function openAiResponsesRequestBody(
	input: AdapterStreamInput,
	toolMappings: ProviderToolMappings,
	options: {
		modelId?: string;
		requireInstructions?: boolean;
		storeFalse?: boolean;
		omitMaxOutputTokens?: boolean;
		defaultReasoningEffort?: ModelReasoningEffort;
		encodeImage?: ImageEncoder;
	} = {},
): {
	model: string;
	instructions?: string;
	input: JsonValue[];
	tools?: JsonValue[];
	tool_choice?: "auto" | "none";
	include: OpenAiIncludeField[];
	text?: JsonValue;
	temperature?: number;
	max_output_tokens?: number;
	reasoning?: { effort?: ModelReasoningEffort; summary?: "auto" };
	store: false;
	prompt_cache_key?: string;
	stream: true;
} {
	const tools = openAiToolPayloads(toolMappings);
	const hostedWebSearch = hasOpenAiHostedWebSearch(toolMappings);
	const limits = requestLimits(input);
	// Like Codex, send the catalog's default verbosity (gpt-6.1-sol: low) when the model supports it.
	const format = openAiOutputContractText(input);
	const text = limits.default_verbosity
		? { ...(isRecord(format) ? format : {}), verbosity: limits.default_verbosity }
		: format;
	const instructions =
		openAiInstructionText(input) ??
		(options.requireInstructions ? PROVIDER_FALLBACK_INSTRUCTIONS : undefined);
	const temperature = optionalNumber(input.request.inference?.temperature);
	// The Codex backend rejects an explicit output cap. For custom/gateway providers,
	// omit max_output_tokens unless the caller explicitly requested one (e.g. title or compaction)
	// so the upstream model uses its full native output ceiling instead of a conservative fallback.
	const requestedMaxTokens = optionalNumber(input.request.inference?.max_tokens);
	const isCustomProvider = input.request.model.provider_id !== "openai";
	const maxOutputTokens =
		options.omitMaxOutputTokens || (isCustomProvider && requestedMaxTokens === undefined)
			? undefined
			: outputReserveTokens(limits, requestedMaxTokens);
	const reasoningEffort =
		input.request.inference?.reasoning_effort ??
		options.defaultReasoningEffort ??
		(limits.default_reasoning_effort === undefined
			? resolveFallbackReasoningEffort(limits.supported_reasoning_efforts)
			: undefined);
	// Reasoning summaries are the only readable trace of hidden reasoning; ask for
	// them whenever the model can produce them. Encrypted reasoning content lets the
	// stored items be replayed with store:false, exactly as Codex CLI does.
	const reasoning: { effort?: ModelReasoningEffort; summary?: "auto" } = {
		...(reasoningEffort ? { effort: reasoningEffort } : {}),
		...(limits.supports_reasoning_summaries ? { summary: "auto" as const } : {}),
	};
	const include: OpenAiIncludeField[] = [
		"reasoning.encrypted_content",
		...(hostedWebSearch ? (["web_search_call.action.sources"] as const) : []),
	];
	// ModelRequest already supplies the full selected history, including native
	// call/result pairs. Chaining server history here would include it twice, and
	// store:false keeps every provider path free of server-side retention.
	return {
		model: options.modelId ?? input.request.model.model_id,
		...(instructions !== undefined ? { instructions } : {}),
		input: openAiInputPayloads(input.request.input, {
			model: input.request.model,
			excludeInstructionRoles: instructions !== undefined,
			isTopLevelInstruction: isOpenAiTopLevelInstruction,
			encodeImage: wireEncoder(input, options.encodeImage),
		}),
		store: false,
		...(tools ? { tools } : {}),
		...(hostedWebSearch ? { tool_choice: "auto" as const } : {}),
		...(input.request.tool_choice
			? { tool_choice: input.request.tool_choice }
			: {}),
		include,
		...(text ? { text } : {}),
		...(temperature !== undefined ? { temperature } : {}),
		...(maxOutputTokens !== undefined
			? { max_output_tokens: maxOutputTokens }
			: {}),
		...(Object.keys(reasoning).length > 0 ? { reasoning } : {}),
		...(promptCacheKey(input) ? { prompt_cache_key: promptCacheKey(input) } : {}),
		stream: true,
	};
}

export type OpenAiIncludeField = "reasoning.encrypted_content" | "web_search_call.action.sources";

/** One cache key per Conversation keeps that conversation's requests on the same provider cache. */
function promptCacheKey(input: AdapterStreamInput): string | undefined {
	const provenance = input.request.provenance;
	const key = provenance.conversation_id ?? provenance.session_id;
	return key && key.length > 0 ? `nimblings:${key}` : undefined;
}

export function codexChatGptTransportModelId(modelId: string): string {
	// ChatGPT's Codex backend currently requires the concrete routing slug even
	// though Nimblings and the public Responses API use the stable family alias.
	return modelId === "gpt-5.6" ? "gpt-5.6-sol" : modelId;
}

// Keep the outside-only notice in place as a developer message so node visits share the same instructions.
function isOpenAiTopLevelInstruction(item: ModelInputItem): boolean {
	return isInstructionItem(item) && item.provenance?.ref !== "teammate-outside-node-notices";
}

function openAiInstructionText(input: AdapterStreamInput): string | undefined {
	const parts = input.request.input
		.filter(hasProviderInputContent)
		.filter(isOpenAiTopLevelInstruction)
		.map(renderProviderInputText);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function openAiOutputContractText(
	input: AdapterStreamInput,
): JsonValue | undefined {
	const schema = input.request.output_contract?.structured_result_hint;
	if (!isRecord(schema)) return undefined;
	if (containsOpenJsonObjectSchema(schema)) {
		return { format: { type: "json_object" } };
	}
	return {
		format: {
			type: "json_schema",
			name: "nimblings_output_contract",
			schema: providerStrictJsonSchemaPayload(
				schema as Record<string, JsonValue>,
			),
			strict: true,
		},
	};
}

function containsOpenJsonObjectSchema(value: JsonValue): boolean {
	if (Array.isArray(value)) {
		return value.some((item) => containsOpenJsonObjectSchema(item));
	}
	if (!isRecord(value)) return false;
	if (value.type === "object" && !isRecord(value.properties)) return true;
	return Object.values(value).some((item) =>
		containsOpenJsonObjectSchema(item),
	);
}

export function openAiToolPayloads(
	mappings: ProviderToolMappings,
): JsonValue[] | undefined {
	const payloads = [
		...mappings.entries.map((entry) =>
			assertJsonSafe(
				{
					type: "function",
					name: entry.providerName,
					description: REGISTERED_TOOL_DESCRIPTION(entry.tool.id, describeModelTool(entry.tool)),
					parameters: providerToolInputSchema(entry.tool.input_schema),
					strict: false,
				},
				"OpenAI tool payload",
			),
		),
		...mappings.hostedEntries.flatMap((tool) => {
			const execution = tool.provider_execution;
			if (
				!execution ||
				execution.provider_id !== "openai" ||
				execution.tool_type !== "web_search"
			) {
				return [];
			}
			return [
				assertJsonSafe(
					{
						type: "web_search",
						external_web_access: execution.external_web_access,
						...(execution.filters
							? {
									filters: {
										...(execution.filters.allowed_domains
											? {
													allowed_domains: [
												...execution.filters.allowed_domains,
											],
										}
									: {}),
							},
								}
							: {}),
					},
					"OpenAI hosted tool payload",
				),
			];
		}),
	];
	return payloads.length > 0 ? payloads : undefined;
}

export function hasOpenAiHostedWebSearch(
	mappings: ProviderToolMappings,
): boolean {
	return mappings.hostedEntries.some(
		(tool) =>
			tool.provider_execution?.provider_id === "openai" &&
			tool.provider_execution.tool_type === "web_search",
	);
}
