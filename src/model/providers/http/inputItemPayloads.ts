import { TOOL_RESULT_FALLBACK_TEXT } from "../../../prompts";
import { type JsonValue, type ModelAttachmentPart, type TextInputPart, quoteAttachmentLabelValue, assertJsonSafe } from "../../../core";
import type { ModelInputItem } from "../../../modelContext";
import type { ImageEncoder } from "../../modelInputImages";
import { splitEmbeddedThoughtSignature } from "./toolNameMapping";

export type AnthropicMessagePayload = {
	role: "user" | "assistant";
	content: string | JsonValue[];
};

/**
 * Instructions are the system/developer items of the fixed layers (base, role, abilities, output contract). A
 * developer message inside the history (a context change, a Guard repair note) stays where it is, so the
 * instructions and everything before it keep their cached prefix.
 */
export function isInstructionItem(item: ModelInputItem): boolean {
	return (item.role_hint === "system" || item.role_hint === "developer") && item.layer !== "owning_actor_history";
}

export function openAiInputPayloads(
	items: readonly ModelInputItem[],
	options: Readonly<{
		excludeInstructionRoles?: boolean;
		isTopLevelInstruction?: (item: ModelInputItem) => boolean;
		encodeImage?: ImageEncoder;
		/** The model this request goes to; reasoning items from any other model are dropped here as a last guard. */
		model?: { provider_id: string; model_id: string };
	}> = {},
): JsonValue[] {
	return items
		.filter(hasProviderInputContent)
		.flatMap((item) =>
			options.excludeInstructionRoles && (options.isTopLevelInstruction ?? isInstructionItem)(item)
				? []
				: openAiInputItems(item, options.encodeImage, options.model),
		);
}

function attachmentBlocks(part: ModelAttachmentPart | TextInputPart, family: "openai" | "anthropic", encode?: ImageEncoder): JsonValue[] {
	const text = (value: string) => ({ type: family === "openai" ? "input_text" : "text", text: value });
	if (part.type === "text") return [text(part.text)];
	const missing = encode?.status?.(part) === "missing";
	const name = "source_item_id" in part && part.filename ? " name=" + quoteAttachmentLabelValue(part.filename) : "";
	const extra = missing ? " status=missing" : part.type === "image" ? " dimensions=" + part.width + "x" + part.height : "";
	const label = text("[Attachment id=" + part.artifact_id + name + " mime=" + part.mime + " size=" + part.size_bytes + extra + "]");
	if (missing || part.type === "file") return [label];
	const data = requireImageEncoder(encode)(part);
	return [label, family === "openai"
		? { type: "input_image", image_url: "data:" + part.mime + ";base64," + data, detail: part.detail }
		: { type: "image", source: { type: "base64", media_type: part.mime, data } }];
}

function appendAnthropicMessage(messages: AnthropicMessagePayload[], next: AnthropicMessagePayload) {
	const last = messages.at(-1);
	if (!last || last.role !== next.role) {
		messages.push(next);
		return;
	}
	if (typeof last.content === "string" && typeof next.content === "string") {
		last.content += "\n\n" + next.content;
		return;
	}
	const blocks = (value: string | JsonValue[]) => typeof value === "string" ? [{ type: "text", text: value }] : value;
	last.content = blocks(last.content);
	last.content.push(...blocks(next.content));
}

export function anthropicInputPayloads(
	items: readonly ModelInputItem[],
	encodeImage?: ImageEncoder,
): {
	systemItems: string[];
	messages: AnthropicMessagePayload[];
} {
	const systemItems: string[] = [];
	const messages: AnthropicMessagePayload[] = [];
	for (const item of items) {
		if (!hasProviderInputContent(item)) continue;
		// Encrypted reasoning belongs to the OpenAI model that produced it.
		if (item.kind === "reasoning") continue;
		const toolResultMessages = anthropicToolResultMessages(item, encodeImage);
		if (toolResultMessages) {
			for (const message of toolResultMessages) appendAnthropicMessage(messages, message);
			continue;
		}

		const rendered = renderProviderInputText(item);
		if (isInstructionItem(item)) {
			systemItems.push(rendered);
			continue;
		}
		// Anthropic has no system message inside the conversation: a developer message there reaches the model
		// as a system reminder in the user turn, where it was sent.
		const text = item.role_hint === "system" || item.role_hint === "developer"
			? `<system-reminder>\n${rendered}\n</system-reminder>`
			: rendered;

		appendAnthropicMessage(messages, {
			role: item.role_hint === "assistant" ? "assistant" : "user",
			content: item.content?.flatMap(part => attachmentBlocks(part, "anthropic", encodeImage)) ?? text,
		});
	}
	return { systemItems, messages };
}

function openAiInputItems(
	item: ModelInputItem,
	encodeImage?: ImageEncoder,
	model?: { provider_id: string; model_id: string },
): JsonValue[] {
	if (item.kind === "reasoning") return openAiReasoningInputItems(item, model);
	const toolResultItems = openAiToolResultInputItems(item, encodeImage, model);
	if (toolResultItems) return toolResultItems;
	return [
		assertJsonSafe(
			{
				role: openAiRole(item.role_hint),
				...(item.role_hint === "assistant" && item.message_phase ? { phase: item.message_phase } : {}),
				content:
					item.content !== undefined
						? item.content.flatMap(part => attachmentBlocks(part, "openai", encodeImage))
						: renderProviderInputText(item),
			},
			"OpenAI input item",
		),
	];
}

/**
 * Replay a stored reasoning item exactly: id, summary sections and encrypted content.
 * The model and provider must match the item's origin, otherwise the item is dropped.
 */
function openAiReasoningInputItems(item: ModelInputItem, model?: { provider_id: string; model_id: string }): JsonValue[] {
	const reasoning = item.reasoning;
	if (!reasoning || !reasoning.encrypted_content) return [];
	if (model && (reasoning.model_id !== model.model_id || reasoning.provider_id !== model.provider_id)) return [];
	return [
		assertJsonSafe(
			{
				type: "reasoning",
				id: reasoning.item_id,
				summary: reasoning.summary.map((text) => ({ type: "summary_text", text })),
				encrypted_content: reasoning.encrypted_content,
			},
			"OpenAI reasoning context item",
		),
	];
}

function openAiToolResultInputItems(
	item: ModelInputItem,
	encodeImage?: ImageEncoder,
	model?: { provider_id: string; model_id: string },
): JsonValue[] | undefined {
	if (item.kind !== "tool_result" || !item.tool_result) return undefined;
	const rawCallId = providerToolCallId(item.tool_result);
	const providerToolName = providerToolNameFromMetadata(item.tool_result);
	if (!rawCallId || !providerToolName) return undefined;
	const rawItemId = providerToolItemId(item.tool_result);
	const splitCall = splitEmbeddedThoughtSignature(rawCallId);
	const splitItem = splitEmbeddedThoughtSignature(rawItemId);
	const thoughtSignature =
		stringMetadata(item.tool_result.providerMetadata, "provider_thought_signature") ??
		splitCall.thoughtSignature ??
		splitItem.thoughtSignature;
	const preserveThoughtSignature = Boolean(
		thoughtSignature && model?.model_id && /gemini/i.test(model.model_id),
	);
	const callId = preserveThoughtSignature
		? `${splitCall.id ?? rawCallId}__thought__${thoughtSignature}`
		: (splitCall.id ?? rawCallId);
	const providerItemId = splitItem.id
		? preserveThoughtSignature
			? `${splitItem.id}__thought__${thoughtSignature}`
			: splitItem.id
		: undefined;
	return [
		assertJsonSafe(
			{
				type: "function_call",
				...(providerItemId ? { id: providerItemId } : {}),
				call_id: callId,
				name: providerToolName,
				arguments: JSON.stringify(item.tool_result.toolArguments ?? {}),
			},
			"OpenAI function call context item",
		),
		assertJsonSafe(
			{
				type: "function_call_output",
				call_id: callId,
				output: item.tool_result.images?.length ? [
					{ type: "input_text", text: renderToolResultOutput(item.tool_result) },
					...item.tool_result.images.flatMap(part => attachmentBlocks(part, "openai", encodeImage)),
				] : renderToolResultOutput(item.tool_result),
			},
			"OpenAI function call output item",
		),
	];
}

function anthropicToolResultMessages(
	item: ModelInputItem,
	encodeImage?: ImageEncoder,
): AnthropicMessagePayload[] | undefined {
	if (item.kind !== "tool_result" || !item.tool_result) return undefined;
	const callId = providerToolCallId(item.tool_result);
	const providerToolName = providerToolNameFromMetadata(item.tool_result);
	if (!callId || !providerToolName) return undefined;
	return [
		{
			role: "assistant",
			content: [
				assertJsonSafe(
					{
						type: "tool_use",
						id: callId,
						name: providerToolName,
						input: toolArgumentsRecord(item.tool_result.toolArguments),
					},
					"Anthropic tool_use context item",
				),
			],
		},
		{
			role: "user",
			content: [
				assertJsonSafe(
					{
						type: "tool_result",
						tool_use_id: callId,
						content: item.tool_result.images?.length ? [
							{ type: "text", text: renderToolResultOutput(item.tool_result) },
							...item.tool_result.images.flatMap(part => attachmentBlocks(part, "anthropic", encodeImage)),
						] : renderToolResultOutput(item.tool_result),
						...(item.tool_result.ok ? {} : { is_error: true }),
					},
					"Anthropic tool_result item",
				),
			],
		},
	];
}

function openAiRole(role: string | undefined): string {
	return role === "system" ||
		role === "developer" ||
		role === "assistant" ||
		role === "user"
		? role
		: "user";
}

export function hasProviderInputContent(input: ModelInputItem): boolean {
	// Display titles do not make an otherwise empty ability catalog provider input.
	return (
		input.layer !== "policy_filtered_abilities" ||
		(input.content !== undefined
			? input.content.some(
					(part) => part.type !== "text" || part.text.trim().length > 0,
				)
			: input.text.trim().length > 0)
	);
}

export function renderProviderInputText(input: ModelInputItem): string {
	if (input.kind === "reasoning") return "";
	if (input.content !== undefined)
		return input.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
	// Display labels such as "Current" and "Earlier" are not conversation text.
	// Keep the actual user/assistant bytes stable as a Turn becomes history.
	if (input.kind === "history" && input.provenance?.component === "messages") {
		return input.text;
	}
	return input.title ? `${input.title}\n\n${input.text}` : input.text;
}

function renderToolResultOutput(
	result: NonNullable<ModelInputItem["tool_result"]>,
): string {
	if (result.modelText) return result.modelText;
	if (result.structured) return JSON.stringify(result.structured);
	if (result.summary) return result.summary;
	return TOOL_RESULT_FALLBACK_TEXT(
		result.toolId,
		result.ok ? "succeeded" : "failed",
		result.contentRefs,
	);
}

function providerToolCallId(
	result: NonNullable<ModelInputItem["tool_result"]>,
): string | undefined {
	return (
		stringMetadata(result.providerMetadata, "provider_call_id") ??
		result.toolCallId
	);
}

function providerToolItemId(
	result: NonNullable<ModelInputItem["tool_result"]>,
): string | undefined {
	return stringMetadata(result.providerMetadata, "provider_item_id");
}

function providerToolNameFromMetadata(
	result: NonNullable<ModelInputItem["tool_result"]>,
): string | undefined {
	return stringMetadata(result.providerMetadata, "provider_tool_name");
}

function stringMetadata(
	metadata: Record<string, JsonValue> | undefined,
	key: string,
): string | undefined {
	const value = metadata?.[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toolArgumentsRecord(
	value: JsonValue | undefined,
): Record<string, JsonValue> {
	return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireImageEncoder(encodeImage?: ImageEncoder): ImageEncoder {
	if (!encodeImage)
		throw new Error("Image input requires validated provider serialization.");
	return encodeImage;
}
