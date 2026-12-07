import {
	MCP_CALL_TOOL_DESCRIPTION,
} from "../../prompts";
import { TOOL_RESULT_IMAGE_LIMITS, type JsonValue, type ModelToolResultImagePart } from "../../core";
import { decodeMcpImage, isMcpImage, persistMcpImage } from "./mcpImages";
import {
	type ExecuteMcpToolInput,
	type ExecuteMcpToolResult,
	type McpCatalogSnapshot,
	type McpToolDescriptor,
	parseMcpToolId,
	toMcpToolId,
} from "../../mcp";
import {
	MAX_INLINE_OUTPUT_PAYLOAD_BYTES,
	MODEL_VISIBLE_TEXT_LIMIT,
} from "../../core";
import {
	boundedUtf8TextPreview,
	jsonValueUtf8Bytes,
} from "../outputPayloadPolicy";
import { safeJsonNormalized } from "../requestIdentity";
import { normalizeToolInputSchema } from "../schemaNormalization";
import type { ToolExecutionContext, ToolHandler, ToolResult } from "../types";
import { objectArg } from "./toolInputReaders";
import { toolFailure } from "./toolActionResult";

export type McpToolExecutionCapability = (
	input: ExecuteMcpToolInput,
	context: ToolExecutionContext,
) => Promise<ExecuteMcpToolResult> | ExecuteMcpToolResult;

export type CreateMcpToolHandlersInput = {
	catalog: McpCatalogSnapshot;
	executeTool: McpToolExecutionCapability;
};

export function createMcpToolHandlers(
	input: CreateMcpToolHandlersInput,
): ToolHandler<Record<string, JsonValue>>[] {
	return input.catalog.tools
		.filter((tool) => tool.enabled !== false)
		.map((tool) => createMcpToolHandler(tool, input.executeTool));
}

function createMcpToolHandler(
	tool: McpToolDescriptor,
	executeTool: McpToolExecutionCapability,
): ToolHandler<Record<string, JsonValue>> {
	const toolId = toMcpToolId({
		server_id: tool.server_id,
		tool_name: tool.tool_name,
	});
	return {
		spec: {
			tool_id: toolId,
			display_name: tool.display_name ?? tool.tool_name,
			description:
				tool.description ??
				MCP_CALL_TOOL_DESCRIPTION(tool.server_id, tool.tool_name),
			input_schema: normalizeToolInputSchema(tool.input_schema),
			kind: "mcp",
			mutating: tool.read_only === false,
			spec_hash: tool.spec_hash ?? `${toolId}:builtin`,
			source: {
				component: "mcp",
				ref: `${tool.server_id}.${tool.tool_name}`,
			},
			annotations: {
				read_only: tool.read_only !== false,
				mutating: tool.read_only === false,
			},
		},
		validate(value) {
			return objectArg(value, toolId);
		},
		async execute(args, context) {
			const parsed = parseMcpToolId(toolId);
			if (!parsed) {
				return toolFailure(
					"mcp_tool_id_invalid",
					`MCP tool id ${toolId} is not normalized.`,
					{ tool_id: toolId },
				);
			}
			const result = await executeTool(
				{
					server_id: parsed.server_id,
					tool_name: parsed.tool_name,
					arguments_json: args,
					cancellation: context.cancellation,
					provenance: context.provenance,
				},
				context,
			);
			return mcpResultToToolResult(result, context, parsed);
		},
	};
}

async function mcpResultToToolResult(
	result: ExecuteMcpToolResult,
	context: ToolExecutionContext,
	identity: { server_id: string; tool_name: string },
): Promise<ToolResult> {
	const persisted = await persistMcpObservation(result, context, identity);
	if (!persisted.ok) {
		return toolFailure(persisted.code, persisted.message, {
			kind: "mcp.tool_result.persistence_failed",
			server_id: identity.server_id,
			tool_name: identity.tool_name,
		});
	}
	const structured: Record<string, JsonValue> = {
		kind: "mcp.tool_result",
		server_id: identity.server_id,
		tool_name: identity.tool_name,
		body_kind: persisted.body_kind,
		...(persisted.body_kind === "content_items"
			? { content_items: persisted.content_items }
			: { structured: persisted.structured }),
	};
	if (!result.ok) {
		return {
			ok: false,
			summary: result.message,
			structured,
			...(persisted.images?.length ? { images: persisted.images } : {}),
			contentRefs:
				persisted.artifact_ids.length > 0
					? persisted.artifact_ids
					: undefined,
			error: {
				code: result.code,
				message: result.message,
				retryable: false,
			},
		};
	}
	return {
		ok: true,
		summary: result.summary,
		structured,
		...(persisted.images?.length ? { images: persisted.images } : {}),
		contentRefs:
			persisted.artifact_ids.length > 0
				? persisted.artifact_ids
				: undefined,
	};
}

type PersistedMcpObservation =
	| {
			ok: true;
			body_kind: "structured";
			structured: JsonValue;
			artifact_ids: string[];
			images?: ModelToolResultImagePart[];
	  }
	| {
			ok: true;
			body_kind: "content_items";
			content_items: JsonValue[];
			artifact_ids: string[];
			images?: ModelToolResultImagePart[];
	  }
	| { ok: false; code: string; message: string };

async function persistMcpObservation(
	result: ExecuteMcpToolResult,
	context: ToolExecutionContext,
	identity: { server_id: string; tool_name: string },
): Promise<PersistedMcpObservation> {
	const hasContentItems =
		(result.content?.length ?? 0) > 0 ||
		(result.ok &&
			(result.modelText !== undefined || result.uiText !== undefined));
	if (!hasContentItems) {
		return persistMcpStructured(
			result.structured ?? null,
			context,
			identity,
		);
	}
	const observedItems = observedMcpContentItems(result);
	// Validate the complete image batch before persisting any image artifact.
	const decoded = new Map<number, ReturnType<typeof decodeMcpImage>>();
	try {
		let totalImageBytes = 0;
		for (let index = 0; index < observedItems.length; index++) {
			const item = observedItems[index];
			if (!item || !isMcpImage(item.role)) continue;
			if (index >= 4096 || decoded.size >= TOOL_RESULT_IMAGE_LIMITS.maxImages)
				throw new Error("MCP image count limit exceeded.");
			const image = decodeMcpImage(item.value, item.mime);
			totalImageBytes += image.bytes.length;
			if (totalImageBytes > TOOL_RESULT_IMAGE_LIMITS.maxBytes) throw new Error("MCP image byte limit exceeded.");
			decoded.set(index, image);
		}
	} catch {
		return { ok: false, code: "mcp_image_invalid", message: "MCP returned an invalid, unsupported, or oversized image. PNG, JPEG, or WebP images must match their declared MIME and fit the image limits." };
	}

	const artifactIds: string[] = [];
	const contentItems: JsonValue[] = [];
	const images: ModelToolResultImagePart[] = [];
	for (let index = 0; index < observedItems.length; index += 1) {
		const item = observedItems[index];
		if (!item) continue;
		const image = decoded.get(index);
		if (image) {
			if (!context.writeArtifact) return { ok: false, code: "mcp_result_artifact_persistence_unavailable", message: "MCP image Artifact persistence is unavailable." };
			const persisted = await persistMcpImage(image, context, index);
			images.push(persisted);
			artifactIds.push(persisted.artifact_id);
			contentItems.push({ role: item.role, ...persisted });
			continue;
		}
		const persisted = await persistMcpContentItem(item, context, identity);
		if (!persisted.ok) return persisted;
		contentItems.push(persisted.item);
		if (persisted.artifact_id) artifactIds.push(persisted.artifact_id);
	}

	const aggregateBytes = jsonValueUtf8Bytes(contentItems);
	if (aggregateBytes <= MAX_INLINE_OUTPUT_PAYLOAD_BYTES) {
		return {
			ok: true,
			body_kind: "content_items",
			content_items: contentItems,
			artifact_ids: uniqueStrings(artifactIds),
			...(images.length ? { images } : {}),
		};
	}
	const aggregate = await persistMcpArtifact({
		context,
		role: "mcp.tool.result.content_items",
		value: contentItems,
		mime: "application/json",
		identity,
	});
	if (!aggregate.ok) return aggregate;
	return {
		ok: true,
		body_kind: "content_items",
		content_items: [
			artifactLocator({
				role: "mcp.tool.result.content_items",
				mime: "application/json",
				artifact_id: aggregate.artifact_id,
				size_bytes: aggregateBytes,
				preview: previewJson(contentItems),
			}),
		],
		artifact_ids: uniqueStrings([...artifactIds, aggregate.artifact_id]),
		...(images.length ? { images } : {}),
	};
}

type ObservedMcpContentItem = {
	role: string;
	value: JsonValue;
	mime?: string;
	force_artifact?: boolean;
};

function observedMcpContentItems(
	result: ExecuteMcpToolResult,
): ObservedMcpContentItem[] {
	const items: ObservedMcpContentItem[] = [];
	for (const content of result.content ?? []) {
		items.push({
			role: content.role,
			value: content.value,
			mime: content.mime,
			force_artifact: content.storage_preference === "file",
		});
	}
	if (result.structured !== undefined) {
		appendDistinctObservedItem(items, {
			role: "mcp.tool.result.structured",
			value: result.structured,
			mime: "application/json",
		});
	}
	if (result.ok && result.modelText !== undefined) {
		appendDistinctObservedItem(items, {
			role: "mcp.tool.result.model_text",
			value: result.modelText,
			mime: "text/plain",
		});
	}
	if (result.ok && result.uiText !== undefined) {
		appendDistinctObservedItem(items, {
			role: "mcp.tool.result.ui_text",
			value: result.uiText,
			mime: "text/plain",
		});
	}
	return items;
}

function appendDistinctObservedItem(
	items: ObservedMcpContentItem[],
	item: ObservedMcpContentItem,
): void {
	const normalized = safeJsonNormalized(item.value);
	if (
		items.some(
			(candidate) => safeJsonNormalized(candidate.value) === normalized,
		)
	) {
		return;
	}
	items.push(item);
}

async function persistMcpStructured(
	structured: JsonValue,
	context: ToolExecutionContext,
	identity: { server_id: string; tool_name: string },
): Promise<PersistedMcpObservation> {
	const sizeBytes = jsonValueUtf8Bytes(structured);
	if (sizeBytes <= MAX_INLINE_OUTPUT_PAYLOAD_BYTES) {
		return {
			ok: true,
			body_kind: "structured",
			structured,
			artifact_ids: [],
		};
	}
	const persisted = await persistMcpArtifact({
		context,
		role: "mcp.tool.result.structured",
		value: structured,
		mime: "application/json",
		identity,
	});
	if (!persisted.ok) return persisted;
	return {
		ok: true,
		body_kind: "structured",
		structured: artifactLocator({
			role: "mcp.tool.result.structured",
			mime: "application/json",
			artifact_id: persisted.artifact_id,
			size_bytes: sizeBytes,
			preview: previewJson(structured),
		}),
		artifact_ids: [persisted.artifact_id],
	};
}

async function persistMcpContentItem(
	item: ObservedMcpContentItem,
	context: ToolExecutionContext,
	identity: { server_id: string; tool_name: string },
): Promise<
	| { ok: true; item: JsonValue; artifact_id?: string }
	| { ok: false; code: string; message: string }
> {
	const sizeBytes = jsonValueUtf8Bytes(item.value);
	const artifactRequired =
		item.force_artifact === true ||
		isBinaryMcpContent(item) ||
		sizeBytes > MAX_INLINE_OUTPUT_PAYLOAD_BYTES;
	if (!artifactRequired) {
		return {
			ok: true,
			item: {
				role: item.role,
				...(item.mime ? { mime: item.mime } : {}),
				value: item.value,
			},
		};
	}
	const persisted = await persistMcpArtifact({
		context,
		role: item.role,
		value: item.value,
		mime: item.mime ?? "application/json",
		identity,
	});
	if (!persisted.ok) return persisted;
	return {
		ok: true,
		item: artifactLocator({
			role: item.role,
			mime: item.mime,
			artifact_id: persisted.artifact_id,
			size_bytes: sizeBytes,
			preview:
				isBinaryMcpContent(item) ? undefined : previewJson(item.value),
		}),
		artifact_id: persisted.artifact_id,
	};
}

async function persistMcpArtifact(input: {
	context: ToolExecutionContext;
	role: string;
	value: JsonValue;
	mime: string;
	identity: { server_id: string; tool_name: string };
}): Promise<
	| { ok: true; artifact_id: string }
	| { ok: false; code: string; message: string }
> {
	if (!input.context.writeArtifact) {
		return {
			ok: false,
			code: "mcp_result_artifact_persistence_unavailable",
			message: `MCP tool ${input.identity.server_id}.${input.identity.tool_name} returned binary or oversized content, but Artifact persistence is unavailable.`,
		};
	}
	const artifactId = await input.context.writeArtifact({
		role: input.role,
		value: input.value,
		mime: input.mime,
		storage_preference: "file",
	});
	if (!artifactId) {
		return {
			ok: false,
			code: "mcp_result_artifact_persistence_failed",
			message: `MCP tool ${input.identity.server_id}.${input.identity.tool_name} Artifact persistence returned no locator.`,
		};
	}
	return { ok: true, artifact_id: artifactId };
}

function artifactLocator(input: {
	role: string;
	mime?: string;
	artifact_id: string;
	size_bytes: number;
	preview?: string;
}): JsonValue {
	return {
		role: input.role,
		...(input.mime ? { mime: input.mime } : {}),
		artifact_id: input.artifact_id,
		size_bytes: input.size_bytes,
		...(input.preview !== undefined
			? { preview: input.preview, preview_truncated: true }
			: {}),
	};
}

function previewJson(value: JsonValue): string {
	const text = typeof value === "string" ? value : safeJsonNormalized(value);
	return boundedUtf8TextPreview(text, MODEL_VISIBLE_TEXT_LIMIT, {
		mode: "head_tail",
	}).text;
}

function isBinaryMcpContent(item: ObservedMcpContentItem): boolean {
	const mime = item.mime?.toLowerCase();
	if (mime) {
		return !(
			mime.startsWith("text/") ||
			mime === "application/json" ||
			mime.endsWith("+json") ||
			mime === "application/xml" ||
			mime.endsWith("+xml") ||
			mime === "application/javascript" ||
			mime === "application/yaml" ||
			mime === "application/x-yaml"
		);
	}
	if (!item.value || typeof item.value !== "object" || Array.isArray(item.value)) {
		return false;
	}
	const type = item.value.type;
	return type === "image" || type === "audio" || type === "blob";
}

function uniqueStrings(values: readonly string[]): string[] {
	return [...new Set(values)];
}
