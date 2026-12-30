import type { ModelToolSpec } from "../../../modelContext";
import type { ModelToolCall } from "../../response";
import { type JsonValue, assertJsonSafe } from "../../../core";
import { createHash } from "node:crypto";

export type ProviderToolMapping = {
	tool: ModelToolSpec;
	providerName: string;
};

export type ProviderToolMappings = {
	entries: readonly ProviderToolMapping[];
	hostedEntries: readonly ModelToolSpec[];
	byProviderName: ReadonlyMap<string, ProviderToolMapping>;
};

export type ProviderToolCallParseResult =
	| { ok: true; toolCall: ModelToolCall }
	| { ok: false; message: string };

const PROVIDER_ARGUMENT_PREVIEW_CHARS = 2000;

export function createProviderToolMappings(
	tools: readonly ModelToolSpec[] | undefined,
): ProviderToolMappings {
	const entries = (tools ?? [])
		.filter((tool) => !tool.provider_execution)
		.map((tool) => ({
			tool,
			providerName: providerToolName(tool.id),
		}));
	return {
		entries,
		hostedEntries: (tools ?? []).filter(
			(tool) => tool.provider_execution !== undefined,
		),
		byProviderName: new Map([
			...entries.map((entry) => [entry.providerName, entry] as const),
		]),
	};
}

export function providerToolCallFromFunction(input: {
	mappings: ProviderToolMappings;
	providerName: string;
	argumentsText: string;
	providerCallId?: string;
	providerItemId?: string;
}): ProviderToolCallParseResult {
	const mapping = input.mappings.byProviderName.get(input.providerName);
	if (!mapping) {
		return {
			ok: false,
			message: `Provider returned unknown tool name ${input.providerName}.`,
		};
	}

const parsedArguments = parseProviderToolArguments(input.argumentsText);
	const argumentsJson = parsedArguments.ok
		? parsedArguments.argumentsJson
		: malformedProviderArguments(input, parsedArguments.message);

	const splitCall = splitEmbeddedThoughtSignature(input.providerCallId);
	const splitItem = splitEmbeddedThoughtSignature(input.providerItemId);
	const thoughtSignature =
		splitCall.thoughtSignature ?? splitItem.thoughtSignature;

	return {
		ok: true,
		toolCall: {
			tool_call_id:
				splitCall.id ??
				splitItem.id ??
				`provider_tool_call:${input.providerName}`,
			tool_id: mapping.tool.id,
			arguments_json: argumentsJson,
			provider_metadata: {
				provider_tool_name: input.providerName,
				...(parsedArguments.ok
					? {}
					: malformedProviderArgumentMetadata(
							input.argumentsText,
							parsedArguments.message,
						)),
				...(splitCall.id ? { provider_call_id: splitCall.id } : {}),
				...(splitItem.id ? { provider_item_id: splitItem.id } : {}),
				...(thoughtSignature
					? { provider_thought_signature: thoughtSignature }
					: {}),
			},
		},
	};
}

const THOUGHT_SEPARATOR = "__thought__";

export function splitEmbeddedThoughtSignature(value: string | undefined): {
	id: string | undefined;
	thoughtSignature: string | undefined;
} {
	if (!value) return { id: undefined, thoughtSignature: undefined };
	const index = value.indexOf(THOUGHT_SEPARATOR);
	if (index <= 0) return { id: value, thoughtSignature: undefined };
	const id = value.slice(0, index);
	const thoughtSignature = value.slice(index + THOUGHT_SEPARATOR.length);
	return {
		id,
		thoughtSignature: thoughtSignature.length > 0 ? thoughtSignature : undefined,
	};
}

function parseProviderToolArguments(
	value: string,
): { ok: true; argumentsJson: JsonValue } | { ok: false; message: string } {
	const trimmed = value.trim();
	if (!trimmed) return { ok: true, argumentsJson: {} };
	try {
		const parsed = JSON.parse(trimmed);
		return {
			ok: true,
			argumentsJson: assertJsonSafe(parsed, "Provider tool arguments"),
		};
	} catch (error) {
		return {
			ok: false,
			message:
				error instanceof Error
					? error.message
					: "Provider returned invalid JSON arguments.",
		};
	}
}

function malformedProviderArguments(
	input: {
		providerName: string;
		argumentsText: string;
	},
	message: string,
): JsonValue {
	return {
		kind: "provider_tool_arguments_malformed",
		provider_tool_name: input.providerName,
		parse_error: message,
		arguments_text_preview: previewProviderArguments(input.argumentsText),
		arguments_text_omitted:
			input.argumentsText.length > PROVIDER_ARGUMENT_PREVIEW_CHARS,
	};
}

function malformedProviderArgumentMetadata(
	argumentsText: string,
	message: string,
): Record<string, JsonValue> {
	return {
		provider_arguments_malformed: true,
		provider_arguments_parse_error: message,
		provider_arguments_text_preview: previewProviderArguments(argumentsText),
		provider_arguments_text_omitted:
			argumentsText.length > PROVIDER_ARGUMENT_PREVIEW_CHARS,
	};
}

function previewProviderArguments(value: string): string {
	if (value.length <= PROVIDER_ARGUMENT_PREVIEW_CHARS) return value;
	return `${value.slice(0, PROVIDER_ARGUMENT_PREVIEW_CHARS)}...`;
}

function providerToolName(toolId: string): string {
	const hash = createHash("sha256").update(toolId).digest("hex").slice(0, 8);
	const stem = toolId
		.replace(/[^A-Za-z0-9_]/g, "_")
		.replace(/^([^A-Za-z_])/, "_$1")
		.replace(/_+/g, "_")
		.slice(0, 42);
	return `m_${stem || "tool"}_${hash}`;
}
