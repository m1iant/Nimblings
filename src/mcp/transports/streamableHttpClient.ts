import {
	HTTP_MAPPING_PROFILE,
	mapToolDescriptor,
	mapResourceDescriptor,
	mapResourceTemplateDescriptor,
	mapToolResult,
} from "./sdkResultMapping";
import {
	collectSdkPages,
	toJsonValue,
	toOptionalJsonValue,
	requestOptionsWithCancellation,
	serverDeclaresCapability,
} from "./sdkRequests";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
	StreamableHTTPClientTransport,
	type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type {
	CallToolResult,
	Implementation,
	ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import { type JsonValue } from "../../core";
import { mcpCancellationReason, mcpCancellationToolResult } from "../cancellation";
import type {
	ExecuteMcpToolResult,
	McpCallToolInput,
	McpConnectInput,
	McpDisconnectResult,
	McpInitializeResult,
	McpListResourceTemplatesResponse,
	McpListResourcesResponse,
	McpListToolsResponse,
	McpProtocolClient,
	McpReadResourceInput,
	McpServerConfig,
	McpServerId,
	ReadMcpResourceResult,
} from "../types";

type StreamableHttpMcpServerConfig = McpServerConfig & {
	transport: Extract<McpServerConfig["transport"], { kind: "streamable_http" }>;
};

const CLIENT_INFO: Implementation = {
	name: "nimblings-mcp-streamable-http-client",
	version: "0.1.0",
};

export type CreateStreamableHttpMcpClientOptions = {
	clientInfo?: Implementation;
	fetch?: FetchLike;
};

export function createStreamableHttpMcpClient(
	config: McpServerConfig,
	options: CreateStreamableHttpMcpClientOptions = {},
): McpProtocolClient {
	assertStreamableHttpConfig(config);
	return new StreamableHttpMcpClient(config, options);
}

function assertStreamableHttpConfig(
	config: McpServerConfig,
): asserts config is StreamableHttpMcpServerConfig {
	if (config.transport.kind !== "streamable_http") {
		throw new Error(
			`MCP server ${config.server_id} is configured for ${config.transport.kind}, not streamable_http.`,
		);
	}
}

class StreamableHttpMcpClient implements McpProtocolClient {
	readonly serverId: McpServerId;
	readonly transportKind = "streamable_http" as const;

	private sdkClient?: Client;
	private initializeResult?: McpInitializeResult;
	private serverCapabilities?: ServerCapabilities;

	constructor(
		private readonly config: StreamableHttpMcpServerConfig,
		private readonly options: CreateStreamableHttpMcpClientOptions,
	) {
		this.serverId = config.server_id;
	}

	async connect(input: McpConnectInput = {}): Promise<McpInitializeResult> {
		if (this.sdkClient && this.initializeResult) {
			return this.initializeResult;
		}

		const client = new Client(this.options.clientInfo ?? CLIENT_INFO, {
			capabilities: {},
		});
		const transport = new StreamableHTTPClientTransport(
			new URL(this.config.transport.url),
			this.transportOptions(),
		);

		try {
			await client.connect(transport, {
				timeout: input.timeout_ms ?? this.config.transport.timeout_ms,
			});
			this.sdkClient = client;
			this.serverCapabilities = client.getServerCapabilities();
			this.initializeResult = {
				protocol_version: transport.protocolVersion,
				server_info: toOptionalJsonValue(
					client.getServerVersion(),
					"server_info",
				),
				capabilities: toOptionalJsonValue(
					this.serverCapabilities,
					"capabilities",
				),
			};
			return this.initializeResult;
		} catch (error) {
			await safeClose(client);
			this.clearConnection();
			throw error;
		}
	}

	async disconnect(): Promise<McpDisconnectResult> {
		const client = this.sdkClient;
		try {
			await client?.close();
		} finally {
			this.clearConnection();
		}
		return {
			kind: "mcp_disconnect",
			transport_kind: "streamable_http",
			status: client ? "closed" : "not_connected",
		};
	}

	async listTools(): Promise<McpListToolsResponse> {
		if (!serverDeclaresCapability(this.serverCapabilities, "tools")) {
			return { tools: [] };
		}
		const client = this.connectedClient();
		const tools = await collectSdkPages(
			(cursor) => client.listTools(cursor ? { cursor } : undefined, this.requestOptions()),
			(page) => page.tools,
			{ server_id: this.serverId },
		);

		return {
			tools: tools.map((item) => mapToolDescriptor(item, HTTP_MAPPING_PROFILE)),
		};
	}

	async callTool(input: McpCallToolInput): Promise<ExecuteMcpToolResult> {
		if (!serverDeclaresCapability(this.serverCapabilities, "tools")) {
			return failure(
				"mcp_tools_unsupported",
				`MCP server ${this.serverId} does not support tools.`,
				{ server_id: this.serverId },
			);
		}
		const args = toArgumentsRecord(input.arguments_json);
		if (!args.ok) return args.failure;
		const cancellationReason = mcpCancellationReason(input.cancellation);
		if (cancellationReason) {
			return mcpCancellationToolResult(cancellationReason, {
				server_id: this.serverId,
				tool_name: input.name,
			});
		}

		try {
			const result = (await this.connectedClient().callTool(
				{
					name: input.name,
					arguments: args.value,
				},
				CallToolResultSchema,
				this.requestOptions(input.cancellation),
			)) as CallToolResult;
			return mapToolResult(result, { server_id: this.serverId, tool_name: input.name }, HTTP_MAPPING_PROFILE);
		} catch (error) {
			const abortedReason = mcpCancellationReason(input.cancellation);
			if (abortedReason) {
				return mcpCancellationToolResult(abortedReason, {
					server_id: this.serverId,
					tool_name: input.name,
				});
			}
			return failure("mcp_protocol_error", errorMessage(error), {
				server_id: this.serverId,
				tool_name: input.name,
			});
		}
	}

	async listResources(): Promise<McpListResourcesResponse> {
		if (!serverDeclaresCapability(this.serverCapabilities, "resources")) {
			return { resources: [] };
		}
		const client = this.connectedClient();
		const resources = await collectSdkPages(
			(cursor) => client.listResources(cursor ? { cursor } : undefined, this.requestOptions()),
			(page) => page.resources,
			{ server_id: this.serverId },
		);

		return {
			resources: resources.map((item) => mapResourceDescriptor(item, HTTP_MAPPING_PROFILE)),
		};
	}

	async readResource(
		input: McpReadResourceInput,
	): Promise<ReadMcpResourceResult> {
		if (!serverDeclaresCapability(this.serverCapabilities, "resources")) {
			return failure(
				"mcp_resources_unsupported",
				`MCP server ${this.serverId} does not support resources.`,
				{ server_id: this.serverId, uri: input.uri },
			);
		}

		try {
			const result = await this.connectedClient().readResource(
				{ uri: input.uri },
				this.requestOptions(),
			);
			return HTTP_MAPPING_PROFILE.readResource(result, this.serverId, input.uri);
		} catch (error) {
			return failure("mcp_protocol_error", errorMessage(error), {
				server_id: this.serverId,
				uri: input.uri,
			});
		}
	}

	async listResourceTemplates(): Promise<McpListResourceTemplatesResponse> {
		if (!serverDeclaresCapability(this.serverCapabilities, "resources")) {
			return { resourceTemplates: [] };
		}
		const client = this.connectedClient();
		const resourceTemplates = await collectSdkPages(
			(cursor) => client.listResourceTemplates(cursor ? { cursor } : undefined, this.requestOptions()),
			(page) => page.resourceTemplates,
			{ server_id: this.serverId },
		);

		return {
			resourceTemplates: resourceTemplates.map((item) => mapResourceTemplateDescriptor(item, HTTP_MAPPING_PROFILE)),
		};
	}

	private connectedClient(): Client {
		if (!this.sdkClient) {
			throw new Error(`MCP server ${this.serverId} is not connected.`);
		}
		return this.sdkClient;
	}

	private requestOptions(
		cancellation?: McpCallToolInput["cancellation"],
	): { timeout?: number; signal?: AbortSignal } | undefined {
		return requestOptionsWithCancellation(
			this.config.transport.timeout_ms ? { timeout: this.config.transport.timeout_ms } : undefined,
			cancellation,
		);
	}

	private transportOptions(): StreamableHTTPClientTransportOptions {
		return {
			fetch: this.options.fetch,
			requestInit: this.config.transport.headers
				? { headers: { ...this.config.transport.headers } }
				: undefined,
		};
	}

	private clearConnection(): void {
		this.sdkClient = undefined;
		this.initializeResult = undefined;
		this.serverCapabilities = undefined;
	}
}

function toArgumentsRecord(
	value: JsonValue,
):
	| { ok: true; value: Record<string, unknown> | undefined }
	| { ok: false; failure: Extract<ExecuteMcpToolResult, { ok: false }> } {
	if (value === null) return { ok: true, value: undefined };
	if (isPlainObject(value)) {
		return { ok: true, value: { ...(value as Record<string, unknown>) } };
	}
	return {
		ok: false,
		failure: failure(
			"mcp_invalid_arguments",
			"MCP tool arguments must be a JSON object or null.",
			{ arguments_json: value },
		),
	};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function failure(
	code: string,
	message: string,
	structured?: JsonValue | Record<string, JsonValue>,
): Extract<ExecuteMcpToolResult, { ok: false }> {
	return {
		ok: false,
		code,
		message,
		structured: structured
			? toJsonValue(structured, "failure.structured")
			: undefined,
	};
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

async function safeClose(client: Client): Promise<void> {
	try {
		await client.close();
	} catch {
		// Best-effort cleanup after failed initialization.
	}
}
