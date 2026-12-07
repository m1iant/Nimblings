import type { JsonValue } from "../../../core";
import {
	type ExecuteMcpToolInput,
	type ExecuteMcpToolResult,
	type McpCallToolInput,
	type McpClientFactory,
	type McpConnectInput,
	type McpInitializeResult,
	type McpListResourceTemplatesResponse,
	type McpListResourcesResponse,
	type McpListToolsResponse,
	type McpProtocolClient,
	type McpServerId,
	type McpToolName,
	type ReadMcpResourceResult,
	assertMcpServerId,
} from "../../../mcp";

export type FixtureMcpServer = {
	server_id: McpServerId;
	display_name?: string;
	enabled?: boolean;
	tools?: readonly FixtureMcpTool[];
	resources?: readonly FixtureMcpResource[];
	resourceTemplates?: readonly FixtureMcpResourceTemplate[];
};

export type FixtureMcpTool = {
	tool_name: McpToolName;
	display_name?: string;
	description?: string;
	input_schema?: JsonValue;
	read_only?: boolean;
	enabled?: boolean;
	result:
		| ExecuteMcpToolResult
		| ((input: ExecuteMcpToolInput) => ExecuteMcpToolResult);
};

export type FixtureMcpResource = {
	uri: string;
	name?: string;
	description?: string;
	mime?: string;
	metadata?: JsonValue;
	content: JsonValue;
};

export type FixtureMcpResourceTemplate = {
	uri_template: string;
	name?: string;
	description?: string;
	mime?: string;
	metadata?: JsonValue;
};

export function createFixtureMcpClientFactory(input: {
	servers: readonly FixtureMcpServer[];
}): McpClientFactory {
	const servers = new Map<string, FixtureMcpServer>();
	for (const server of input.servers) {
		assertMcpServerId(server.server_id);
		if (servers.has(server.server_id)) {
			throw new Error(`Duplicate MCP fixture server_id ${server.server_id}.`);
		}
		servers.set(server.server_id, server);
	}
	return {
		createClient(config) {
			const server = servers.get(config.server_id);
			if (!server) {
				throw new Error(
					`MCP fixture server ${config.server_id} has no matching fixture.`,
				);
			}
			return new FixtureProtocolClient(server);
		},
	};
}

class FixtureProtocolClient implements McpProtocolClient {
	readonly serverId: McpServerId;
	readonly transportKind = "stdio" as const;
	private connected = false;

	constructor(private readonly server: FixtureMcpServer) {
		this.serverId = server.server_id;
	}

	async connect(ignoredInput: McpConnectInput = {}): Promise<McpInitializeResult> {
		this.connected = true;
		return {
			protocol_version: "fixture",
			server_info: {
				server_id: this.server.server_id,
				display_name: this.server.display_name ?? this.server.server_id,
			},
			capabilities: {
				tools: true,
				resources: true,
				resourceTemplates: true,
			},
		};
	}

	async disconnect(): Promise<void> {
		this.connected = false;
	}

	async listTools(): Promise<McpListToolsResponse> {
		this.assertConnected();
		return {
			tools: (this.server.tools ?? []).map((tool) => ({
				name: tool.tool_name,
				title: tool.display_name,
				description: tool.description,
				inputSchema: tool.input_schema,
				annotations: { readOnlyHint: tool.read_only ?? true },
			})),
		};
	}

	async callTool(input: McpCallToolInput): Promise<ExecuteMcpToolResult> {
		this.assertConnected();
		const tool = this.server.tools?.find(
			(candidate) => candidate.tool_name === input.name,
		);
		if (!tool) {
			return failure(
				"mcp_tool_not_found",
				`MCP tool ${this.server.server_id}.${input.name} is not available.`,
				{ server_id: this.server.server_id, tool_name: input.name },
			);
		}
		if (tool.enabled === false) {
			return failure(
				"mcp_tool_disabled",
				`MCP tool ${this.server.server_id}.${input.name} is disabled.`,
				{ server_id: this.server.server_id, tool_name: input.name },
			);
		}
		const result =
			typeof tool.result === "function"
				? tool.result({
						server_id: this.server.server_id,
						tool_name: input.name,
						arguments_json: input.arguments_json,
						provenance: input.provenance,
					})
				: tool.result;
		return normalizeMcpResult(result, this.server.server_id, input.name);
	}

	async listResources(): Promise<McpListResourcesResponse> {
		this.assertConnected();
		return {
			resources: (this.server.resources ?? []).map((resource) => ({
				uri: resource.uri,
				name: resource.name,
				description: resource.description,
				mime: resource.mime,
				metadata: resource.metadata,
			})),
		};
	}

	async readResource(input: { uri: string }): Promise<ReadMcpResourceResult> {
		this.assertConnected();
		const resource = this.server.resources?.find(
			(candidate) => candidate.uri === input.uri,
		);
		if (!resource) {
			return {
				ok: false,
				code: "mcp_resource_not_found",
				message: `MCP resource ${this.server.server_id}:${input.uri} is not available.`,
				structured: { server_id: this.server.server_id, uri: input.uri },
			};
		}
		return {
			ok: true,
			resource: {
				server_id: this.server.server_id,
				uri: resource.uri,
				name: resource.name,
				description: resource.description,
				mime: resource.mime,
				metadata: resource.metadata,
			},
			content: {
				role: "mcp.resource.content",
				value: resource.content,
				mime: resource.mime,
				storage_preference: "file",
			},
			summary: `Read MCP resource ${resource.uri}.`,
		};
	}

	async listResourceTemplates(): Promise<McpListResourceTemplatesResponse> {
		this.assertConnected();
		return {
			resourceTemplates: (this.server.resourceTemplates ?? []).map(
				(template) => ({
					uri_template: template.uri_template,
					name: template.name,
					description: template.description,
					mime: template.mime,
					metadata: template.metadata,
				}),
			),
		};
	}

	private assertConnected(): void {
		if (!this.connected) {
			throw new Error(
				`MCP fixture server ${this.server.server_id} is stopped.`,
			);
		}
	}
}

function normalizeMcpResult(
	result: ExecuteMcpToolResult,
	serverId: McpServerId,
	toolName: McpToolName,
): ExecuteMcpToolResult {
	if (!result.ok) {
		return {
			ok: false,
			code: result.code,
			message: result.message,
			structured: result.structured,
			content: result.content,
		};
	}
	return {
		ok: true,
		summary: result.summary,
		modelText: result.modelText,
		uiText: result.uiText,
		structured:
			result.structured ??
			({
				kind: "mcp.tool_result",
				server_id: serverId,
				tool_name: toolName,
			} satisfies Record<string, JsonValue>),
		content: result.content,
	};
}

function failure(
	code: string,
	message: string,
	structured: Record<string, JsonValue>,
): Extract<ExecuteMcpToolResult, { ok: false }> {
	return { ok: false, code, message, structured };
}

