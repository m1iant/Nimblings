import {
	STDIO_MAPPING_PROFILE,
	mapToolDescriptor,
	mapResourceDescriptor,
	mapResourceTemplateDescriptor,
	mapToolResult,
} from "./sdkResultMapping";
import {
	paginateSdk,
	toJsonValue,
	toOptionalJsonValue,
	requestOptionsWithCancellation,
	serverDeclaresCapability,
} from "./sdkRequests";
import type { ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
	StdioClientTransport,
	type StdioServerParameters,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
	CompatibilityCallToolResultSchema,
	ErrorCode,
	McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { type JsonValue } from "../../core";
import { mcpCancellationReason, mcpCancellationToolResult } from "../cancellation";
import { assertMcpServerId } from "../toolId";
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
	McpToolName,
	ReadMcpResourceResult,
} from "../types";

const STDIO_STOP_GRACE_MS = 2000;

export function createStdioMcpProtocolClient(
	config: McpServerConfig,
): McpProtocolClient {
	return new StdioMcpClient(config);
}

class StdioMcpClient implements McpProtocolClient {
	readonly serverId: McpServerId;
	readonly transportKind = "stdio" as const;

	private client?: Client;
	private transport?: OwnedStdioClientTransport;
	private disconnecting?: Promise<McpDisconnectResult>;
	private connected = false;
	private initializeResult?: McpInitializeResult;
	private requestOptions?: RequestOptions;
	private stderrTail = "";

	constructor(private readonly config: McpServerConfig) {
		assertMcpServerId(config.server_id);
		if (config.transport.kind !== "stdio") {
			throw new Error(
				`MCP server ${config.server_id} is not configured for stdio transport.`,
			);
		}
		this.serverId = config.server_id;
	}

	async connect(input: McpConnectInput = {}): Promise<McpInitializeResult> {
		if (this.connected && this.initializeResult) {
			return this.initializeResult;
		}
		if (this.client || this.transport) {
			const stopped = await this.disconnect();
			if (stopped.status === "failed" || stopped.status === "kill_failed") {
				throw new Error("MCP stdio cleanup must finish before reconnecting.");
			}
		}

		const client = new Client({
			name: "nimblings-mcp-stdio-client",
			version: "0.1.0",
		});
		const transport = new OwnedStdioClientTransport(this.serverParameters());
		this.client = client;
		this.transport = transport;
		this.captureStderr(transport);
		this.requestOptions = requestOptions(input.timeout_ms);

		try {
			await client.connect(transport, this.requestOptions);
		} catch (error) {
			try {
				await this.disconnect();
			} catch {
				// The original connection error is more useful to callers.
			}
			this.connected = false;
			this.initializeResult = undefined;
			throw this.withStderrTail(error);
		}

		this.client = client;
		this.connected = true;
		this.initializeResult = {
			server_info: toOptionalJsonValue(client.getServerVersion(), "MCP server_info"),
			capabilities: toOptionalJsonValue(client.getServerCapabilities(), "MCP server capabilities"),
		};
		return this.initializeResult;
	}

	async disconnect(): Promise<McpDisconnectResult> {
		if (this.disconnecting) return this.disconnecting;
		this.connected = false;
		this.initializeResult = undefined;
		const stopping = this.disconnectOwned();
		this.disconnecting = stopping;
		try {
			return await stopping;
		} finally {
			this.disconnecting = undefined;
		}
	}

	private async disconnectOwned(): Promise<McpDisconnectResult> {
		const client = this.client;
		const transport = this.transport;
		const child = transport?.ownedChild;
		if (child) {
			const result = await hardStopStdioChildProcess(child);
			if (result.status !== "failed" && result.status !== "kill_failed") {
				this.client = undefined;
				this.transport = undefined;
			}
			return result;
		}
		if (client) {
			await client.close();
			this.client = undefined;
			this.transport = undefined;
			return {
				kind: "mcp_disconnect",
				transport_kind: "stdio",
				status: "closed",
			};
		}
		await transport?.close();
		this.transport = undefined;
		return {
			kind: "mcp_disconnect",
			transport_kind: "stdio",
			status: "not_connected",
		};
	}

	async listTools(): Promise<McpListToolsResponse> {
		const client = this.requireClient();
		if (!serverDeclaresCapability(client.getServerCapabilities(), "tools")) return { tools: [] };
		try {
			const tools: Array<McpListToolsResponse["tools"][number]> = [];
			for await (const response of paginateSdk(
				(cursor) => client.listTools(cursor ? { cursor } : undefined, this.requestOptions),
				{ server_id: this.serverId },
			)) {
				tools.push(...response.tools.map((item) => mapToolDescriptor(item, STDIO_MAPPING_PROFILE)));
			}
			return { tools };
		} catch (error) {
			if (isUnsupportedCapabilityError(error)) return { tools: [] };
			throw this.withStderrTail(error);
		}
	}

	async callTool(input: McpCallToolInput): Promise<ExecuteMcpToolResult> {
		const client = this.requireClient();
		const args = normalizeToolArguments(input);
		if (!args.ok) return args.failure;
		const cancellationReason = mcpCancellationReason(input.cancellation);
		if (cancellationReason) {
			return mcpCancellationToolResult(cancellationReason, {
				server_id: this.serverId,
				tool_name: input.name,
			});
		}

		try {
			const result = await client.callTool(
				{ name: input.name, arguments: args.value },
				CompatibilityCallToolResultSchema,
				requestOptionsWithCancellation(this.requestOptions, input.cancellation),
			);
			return mapToolResult(result, {
				server_id: this.serverId,
				tool_name: input.name,
			}, STDIO_MAPPING_PROFILE);
		} catch (error) {
			const abortedReason = mcpCancellationReason(input.cancellation);
			if (abortedReason) {
				return mcpCancellationToolResult(abortedReason, {
					server_id: this.serverId,
					tool_name: input.name,
				});
			}
			return toolFailureFromError(error, {
				server_id: this.serverId,
				tool_name: input.name,
			});
		}
	}

	async listResources(): Promise<McpListResourcesResponse> {
		const client = this.requireClient();
		if (!serverDeclaresCapability(client.getServerCapabilities(), "resources")) return { resources: [] };
		try {
			const resources: Array<McpListResourcesResponse["resources"][number]> =
				[];
			for await (const response of paginateSdk(
				(cursor) => client.listResources( cursor ? { cursor } : undefined, this.requestOptions, ),
				{ server_id: this.serverId },
			)) {
				resources.push(...response.resources.map((item) => mapResourceDescriptor(item, STDIO_MAPPING_PROFILE)));
			}
			return { resources };
		} catch (error) {
			if (isUnsupportedCapabilityError(error)) return { resources: [] };
			throw this.withStderrTail(error);
		}
	}

	async readResource(
		input: McpReadResourceInput,
	): Promise<ReadMcpResourceResult> {
		const client = this.requireClient();
		try {
			const response = await client.readResource(
				{ uri: input.uri },
				this.requestOptions,
			);
			return STDIO_MAPPING_PROFILE.readResource(response, this.serverId, input.uri);
		} catch (error) {
			return resourceFailureFromError(error, this.serverId, input.uri);
		}
	}

	async listResourceTemplates(): Promise<McpListResourceTemplatesResponse> {
		const client = this.requireClient();
		if (!serverDeclaresCapability(client.getServerCapabilities(), "resources")) return { resourceTemplates: [] };
		try {
			const resourceTemplates: Array<
				McpListResourceTemplatesResponse["resourceTemplates"][number]
			> = [];
			for await (const response of paginateSdk(
				(cursor) => client.listResourceTemplates( cursor ? { cursor } : undefined, this.requestOptions, ),
				{ server_id: this.serverId },
			)) {
				resourceTemplates.push(
					...response.resourceTemplates.map((item) => mapResourceTemplateDescriptor(item, STDIO_MAPPING_PROFILE)),
				);
			}
			return { resourceTemplates };
		} catch (error) {
			if (isUnsupportedCapabilityError(error)) return { resourceTemplates: [] };
			throw this.withStderrTail(error);
		}
	}

	private serverParameters(): StdioServerParameters {
		const transport = this.config.transport;
		if (transport.kind !== "stdio") {
			throw new Error(
				`MCP server ${this.config.server_id} is not configured for stdio transport.`,
			);
		}
		return {
			command: transport.command,
			args: transport.args ? [...transport.args] : undefined,
			cwd: transport.cwd,
			env: transport.env ? { ...transport.env } : undefined,
			stderr: "pipe",
		};
	}

	private requireClient(): Client {
		if (!this.connected || !this.client) {
			throw new Error(`MCP stdio server ${this.serverId} is stopped.`);
		}
		return this.client;
	}

	private captureStderr(transport: StdioClientTransport): void {
		const stderr = transport.stderr;
		if (!stderr) return;
		stderr.on("data", (chunk: Buffer | string) => {
			this.stderrTail = trimTail(`${this.stderrTail}${chunk.toString()}`);
		});
	}

	private withStderrTail(error: unknown): unknown {
		const tail = this.stderrTail.trim();
		if (!tail || !(error instanceof Error)) return error;
		const enriched = new Error(`${error.message}\nMCP stdio stderr:\n${tail}`);
		enriched.name = error.name;
		return enriched;
	}

}

/** The SDK clears `_process` before its close attempt proves that the child exited. */
class OwnedStdioClientTransport extends StdioClientTransport {
	ownedChild?: ChildProcess;
	override async start(): Promise<void> {
		const starting = super.start();
		this.ownedChild = childProcessForTransport(this);
		await starting;
	}
}

function requestOptions(
	timeoutMs: number | undefined,
): RequestOptions | undefined {
	if (!timeoutMs || timeoutMs <= 0) return undefined;
	return { timeout: timeoutMs };
}

function childProcessForTransport(
	transport: StdioClientTransport,
): ChildProcess | undefined {
	return (transport as unknown as { _process?: ChildProcess })._process;
}

async function hardStopStdioChildProcess(
	child: ChildProcess,
): Promise<McpDisconnectResult> {
	const startedAt = Date.now();
	const pid = child.pid ?? undefined;
	let closed = childIsClosed(child);
	let escalated = false;
	let sentTerm = false;
	if (!closed) {
		try {
			child.stdin?.end();
		} catch {
			// Closing stdin is best-effort before explicit termination.
		}
		closed = await waitForChildClose(child, STDIO_STOP_GRACE_MS);
	}
	if (!closed && processMayBeAlive(child)) {
		sentTerm = true;
		terminateChild(child, "SIGTERM");
		closed = await waitForChildClose(child, STDIO_STOP_GRACE_MS);
	}
	if (!closed && processMayBeAlive(child)) {
		escalated = true;
		terminateChild(child, "SIGKILL");
		closed = await waitForChildClose(child, STDIO_STOP_GRACE_MS);
	}
	const killFailed = !closed && processMayBeAlive(child);
	return {
		kind: "mcp_disconnect",
		transport_kind: "stdio",
		status: childIsClosed(child)
			? escalated
				? "killed"
				: sentTerm
					? "stopped"
					: "closed"
			: killFailed
				? "kill_failed"
				: "stopped",
		pid,
		stop_signal: "SIGTERM",
		escalated,
		exit_code: child.exitCode,
		signal: child.signalCode,
		duration_ms: Date.now() - startedAt,
	};
}

function childIsClosed(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

function processMayBeAlive(child: ChildProcess): boolean {
	return !childIsClosed(child);
}

function terminateChild(child: ChildProcess, signal: NodeJS.Signals): void {
	try {
		child.kill(signal);
	} catch {
		// The status is derived from the later close observation.
	}
}

async function waitForChildClose(
	child: ChildProcess,
	timeoutMs: number,
): Promise<boolean> {
	if (childIsClosed(child)) return true;
	return await new Promise<boolean>((resolve) => {
		const timeout = setTimeout(() => {
			cleanup();
			resolve(childIsClosed(child));
		}, timeoutMs);
		timeout.unref?.();
		const onClose = () => {
			cleanup();
			resolve(true);
		};
		const cleanup = () => {
			clearTimeout(timeout);
			child.off("close", onClose);
		};
		child.once("close", onClose);
	});
}

function normalizeToolArguments(
	input: McpCallToolInput,
):
	| { ok: true; value: Record<string, unknown> }
	| { ok: false; failure: Extract<ExecuteMcpToolResult, { ok: false }> } {
	const value = input.arguments_json;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return {
			ok: false,
			failure: {
				ok: false,
				code: "mcp_tool_arguments_invalid",
				message: `MCP tool ${input.name} requires object arguments.`,
				structured: {
					kind: "mcp.tool_argument_error",
					tool_name: input.name,
				},
			},
		};
	}
	return { ok: true, value: { ...(value as Record<string, JsonValue>) } };
}

function toolFailureFromError(
	error: unknown,
	input: { server_id: McpServerId; tool_name: McpToolName },
): Extract<ExecuteMcpToolResult, { ok: false }> {
	const normalized = normalizeError(error);
	return {
		ok: false,
		code: "mcp_tool_call_failed",
		message: normalized.message,
		structured: toJsonValue({
			kind: "mcp.tool_call_failed",
			server_id: input.server_id,
			tool_name: input.tool_name,
			sdk_error_code: normalized.sdk_error_code,
		}, "MCP payload"),
	};
}

function resourceFailureFromError(
	error: unknown,
	serverId: McpServerId,
	uri: string,
): Extract<ReadMcpResourceResult, { ok: false }> {
	const normalized = normalizeError(error);
	return {
		ok: false,
		code: "mcp_resource_read_failed",
		message: normalized.message,
		structured: toJsonValue({
			server_id: serverId,
			uri,
			sdk_error_code: normalized.sdk_error_code,
		}, "MCP payload"),
	};
}

function normalizeError(error: unknown): {
	message: string;
	sdk_error_code?: number;
} {
	if (error instanceof McpError) {
		return { message: error.message, sdk_error_code: error.code };
	}
	if (error instanceof Error) {
		return { message: error.message };
	}
	return { message: String(error) };
}

function isUnsupportedCapabilityError(error: unknown): boolean {
	return error instanceof McpError && error.code === ErrorCode.MethodNotFound;
}

function trimTail(value: string): string {
	const max = 4096;
	return value.length > max ? value.slice(value.length - max) : value;
}
