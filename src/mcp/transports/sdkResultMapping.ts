import type {
	CallToolResult, CompatibilityCallToolResult, ContentBlock,
	ListToolsResult, ListResourcesResult, ListResourceTemplatesResult, ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { JsonValue } from "../../core";
import type {
	ExecuteMcpToolResult, McpListToolsResponse, McpResourceDescriptor,
	McpResourceTemplateDescriptor, McpResultContent, McpServerId, McpToolName,
	ReadMcpResourceResult,
} from "../types";
import { metadata, pruneUndefined, toJsonValue, toOptionalJsonValue } from "./sdkRequests";

type SdkCallToolResult = CallToolResult | CompatibilityCallToolResult;

/** One role namespace for MCP tool content, whichever transport delivered it. */
const MCP_TOOL_CONTENT_ROLE_PREFIX = "mcp.tool.result";
type SdkMappingProfile = Readonly<{
	kind: "stdio" | "http";
	summarize(input: Parameters<typeof summarizeToolResult>[0]): string;
	readResource(response: ReadResourceResult, serverId: McpServerId, requestedUri: string): ReadMcpResourceResult;
}>;

export const STDIO_MAPPING_PROFILE: SdkMappingProfile = {
	kind: "stdio",
	summarize: summarizeToolResult,
	readResource: mapStdioResourceRead,
};

export const HTTP_MAPPING_PROFILE: SdkMappingProfile = {
	kind: "http",
	summarize: (input) => input.text ||
		"MCP tool " + input.server_id + "." + input.tool_name + " returned " + input.content_count + " content item(s).",
	readResource: (response, serverId, uri) => mapHttpResourceRead(serverId, uri, response),
};

export function mapToolDescriptor(
	tool: ListToolsResult["tools"][number],
	profile: SdkMappingProfile,
): McpListToolsResponse["tools"][number] {
	const stdio = profile.kind === "stdio";
	const schema = toOptionalJsonValue(
		tool.inputSchema,
		stdio ? "MCP tool " + tool.name + " schema" : "tool.inputSchema",
	);
	const descriptor = {
		name: tool.name,
		title: tool.title ?? tool.annotations?.title,
		description: tool.description,
		inputSchema: stdio ? schema ?? ({ type: "object", additionalProperties: true } satisfies JsonValue) : schema,
		annotations: {
			readOnlyHint: tool.annotations?.readOnlyHint,
		},
	};
	return stdio ? pruneUndefined(descriptor) : descriptor;
}

export function mapResourceDescriptor(
	resource: ListResourcesResult["resources"][number],
	profile: SdkMappingProfile,
): Omit<McpResourceDescriptor, "server_id"> {
	const stdio = profile.kind === "stdio";
	const descriptor = {
		uri: resource.uri,
		name: stdio ? resource.title ?? resource.name : resource.name,
		description: resource.description,
		mime: resource.mimeType,
		metadata: metadata({
			...(stdio ? { protocol_name: resource.name } : {}),
			title: resource.title,
			size: resource.size,
			annotations: resource.annotations,
			icons: resource.icons,
			_meta: resource._meta,
		}, stdio ? "MCP payload" : "metadata", stdio ? "any" : "object"),
	};
	return stdio ? pruneUndefined(descriptor) : descriptor;
}

export function mapResourceTemplateDescriptor(
	template: ListResourceTemplatesResult["resourceTemplates"][number],
	profile: SdkMappingProfile,
): Omit<McpResourceTemplateDescriptor, "server_id"> {
	const stdio = profile.kind === "stdio";
	const descriptor = {
		uri_template: template.uriTemplate,
		name: stdio ? template.title ?? template.name : template.name,
		description: template.description,
		mime: template.mimeType,
		metadata: metadata({
			...(stdio ? { protocol_name: template.name } : {}),
			title: template.title,
			annotations: template.annotations,
			icons: template.icons,
			_meta: template._meta,
		}, stdio ? "MCP payload" : "metadata", stdio ? "any" : "object"),
	};
	return stdio ? pruneUndefined(descriptor) : descriptor;
}

export function mapToolResult(
	result: SdkCallToolResult,
	input: { server_id: McpServerId; tool_name: McpToolName },
	profile: SdkMappingProfile,
): ExecuteMcpToolResult {
	if (profile.kind === "stdio" && "toolResult" in result) {
		const toolResult = toOptionalJsonValue(result.toolResult, "MCP legacy toolResult");
		const structured = toJsonValue({
			kind: "mcp.legacy_tool_result",
			server_id: input.server_id,
			tool_name: input.tool_name,
			toolResult,
		}, "MCP payload");
		return {
			ok: true,
			summary: `MCP tool ${input.server_id}.${input.tool_name} returned a legacy result.`,
			structured,
			content: toolResult
				? [
						{
							role: "mcp.tool.result.legacy",
							value: toolResult,
							mime: "application/json",
							storage_preference: "file",
						},
					]
				: undefined,
		};
	}
	const value = result as CallToolResult;
	const content = (result as CallToolResult).content.map((item) => mapToolContent(item, profile));
	const text = content
		.filter((item) => item.role === MCP_TOOL_CONTENT_ROLE_PREFIX + ".text")
		.map((item) => item.value)
		.filter((item): item is string => typeof item === "string" && (profile.kind === "stdio" || Boolean(item)))
		.join("\n");
	const rawStructured = toOptionalJsonValue(
		value.structuredContent,
		profile.kind === "stdio" ? "MCP structuredContent" : "structuredContent",
	);
	const fallback = (): JsonValue => ({
		kind: "mcp.tool_result",
		server_id: input.server_id,
		tool_name: input.tool_name,
		...(profile.kind === "http" ? { content_count: content.length } : {}),
	});
	const structured = profile.kind === "stdio" ? rawStructured ?? fallback() : rawStructured;
	const summary = profile.summarize({
		...input, text, content_count: content.length,
		has_structured: value.structuredContent !== undefined,
	});
	if (value.isError) return {
		ok: false, code: "mcp_tool_error", message: summary, structured, content,
	};
	return {
		ok: true,
		summary,
		modelText: text || undefined,
		...(profile.kind === "http" ? { uiText: text || undefined } : {}),
		structured: structured ?? fallback(),
		content,
	};
}

function mapToolContent(block: ContentBlock, profile: SdkMappingProfile): McpResultContent {
	const role = MCP_TOOL_CONTENT_ROLE_PREFIX;
	if (block.type === "text") return {
		role: role + ".text", value: block.text, mime: "text/plain", storage_preference: "inline",
	};
	if (block.type === "image" || block.type === "audio") {
		const value = {
			type: block.type, data: block.data, mimeType: block.mimeType,
		};
		return {
			role: role + "." + block.type,
			value: profile.kind === "stdio" ? value : toJsonValue({ ...value, annotations: block.annotations, _meta: block._meta }, "tool.content." + block.type),
			mime: block.mimeType,
			storage_preference: "file",
		};
	}
	if (block.type === "resource") return {
		role: role + ".resource",
		value: resourceContentToJson(block.resource, profile),
		mime: block.resource.mimeType,
		storage_preference: "file",
	};
	// Stdio historically treats an unrecognized block as a resource link; HTTP has an unknown role.
	if (block.type === "resource_link" || profile.kind === "stdio") {
		const link = block as Extract<ContentBlock, { type: "resource_link" }>;
		return {
			role: role + ".resource_link",
			value: toJsonValue({
				type: "resource_link", uri: link.uri, name: link.name, title: link.title,
				description: link.description, mimeType: link.mimeType, size: link.size,
				annotations: link.annotations, icons: link.icons, _meta: link._meta,
			}, profile.kind === "stdio" ? "MCP payload" : "tool.content.resource_link"),
			mime: link.mimeType,
			storage_preference: "inline",
		};
	}
	return {
		role: role + ".unknown",
		value: toJsonValue(block, "tool.content.unknown"),
		storage_preference: "file",
	};
}

function resourceContentToJson(
	content: ReadResourceResult["contents"][number] | Extract<ContentBlock, { type: "resource" }>["resource"],
	profile: SdkMappingProfile,
): JsonValue {
	if ("text" in content) return toJsonValue({
		uri: content.uri, text: content.text, mimeType: content.mimeType, _meta: content._meta,
	}, profile.kind === "stdio" ? "MCP payload" : "resource.text");
	return toJsonValue({
		uri: content.uri, blob: content.blob, mimeType: content.mimeType, _meta: content._meta,
	}, profile.kind === "stdio" ? "MCP payload" : "resource.blob");
}

function emptyReadResult(serverId: McpServerId, uri: string): Extract<ReadMcpResourceResult, { ok: false }> {
	return {
		ok: false,
		code: "mcp_resource_empty",
		message: "MCP resource " + serverId + ":" + uri + " returned no content.",
		structured: { server_id: serverId, uri },
	};
}

function mapStdioResourceRead(
	response: ReadResourceResult,
	serverId: McpServerId,
	requestedUri: string,
): ReadMcpResourceResult {
	const contents = response.contents.map(normalizeReadResourceContent);
	if (contents.length === 0) {
		return emptyReadResult(serverId, requestedUri);
	}

	const first = contents[0];
	return {
		ok: true,
		resource: {
			server_id: serverId,
			uri: first.uri,
			mime: first.mime,
		},
		content: {
			role: "mcp.resource.content",
			value:
				contents.length === 1
					? first.value
					: toJsonValue(contents.map((content) =>
								pruneUndefined({
									uri: content.uri,
									mime: content.mime,
									value: content.value,
								}),
							), "MCP payload"),
			mime: first.mime,
			storage_preference: "file",
		},
		summary: `Read MCP resource ${requestedUri}.`,
	};
}

function normalizeReadResourceContent(
	content: ReadResourceResult["contents"][number],
): { uri: string; mime?: string; value: JsonValue } {
	return {
		uri: content.uri,
		mime: content.mimeType,
		value:
			"text" in content
				? content.text
				: toJsonValue({
						uri: content.uri,
						blob: content.blob,
						mimeType: content.mimeType,
						_meta: content._meta,
					}, "MCP payload"),
	};
}

function mapHttpResourceRead(
	serverId: McpServerId,
	requestedUri: string,
	result: ReadResourceResult,
): ReadMcpResourceResult {
	if (result.contents.length === 0) {
		return emptyReadResult(serverId, requestedUri);
	}

	const first = result.contents[0];
	const resource: McpResourceDescriptor = {
		server_id: serverId,
		uri: first.uri || requestedUri,
		mime: first.mimeType,
		metadata: metadata({ _meta: first._meta }, "metadata", "object"),
	};
	const content: McpResultContent =
		result.contents.length === 1
			? normalizeResourceContent(first)
			: {
					role: "mcp.resource.contents",
					value: toJsonValue(
						result.contents.map((content) => resourceContentToJson(content, HTTP_MAPPING_PROFILE)),
						"resource.contents",
					),
					mime: "application/json",
					storage_preference: "file",
				};

	return {
		ok: true,
		resource,
		content,
		summary: `Read MCP resource ${requestedUri}.`,
	};
}

function normalizeResourceContent(
	content: ReadResourceResult["contents"][number],
): McpResultContent {
	if ("text" in content) {
		if (content._meta) {
			return {
				role: "mcp.resource.content",
				value: resourceContentToJson(content, HTTP_MAPPING_PROFILE),
				mime: content.mimeType,
				storage_preference: "file",
			};
		}
		return {
			role: "mcp.resource.content",
			value: content.text,
			mime: content.mimeType,
			storage_preference: "file",
		};
	}
	return {
		role: "mcp.resource.content",
		value: resourceContentToJson(content, HTTP_MAPPING_PROFILE),
		mime: content.mimeType,
		storage_preference: "file",
	};
}

function summarizeToolResult(input: {
	server_id: McpServerId;
	tool_name: McpToolName;
	text: string;
	content_count: number;
	has_structured: boolean;
}): string {
	const compactText = compact(input.text);
	if (compactText) return truncate(compactText, 240);
	if (input.has_structured) {
		return `MCP tool ${input.server_id}.${input.tool_name} returned structured content.`;
	}
	return `MCP tool ${input.server_id}.${input.tool_name} returned ${input.content_count} content item(s).`;
}

function compact(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 1)}...` : value;
}
