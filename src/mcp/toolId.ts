import type { McpServerId, McpToolId, McpToolName } from "./types";

const MCP_TOOL_ID_PATTERN = /^mcp:([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)$/;
const MCP_SERVER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

export type McpToolIdParts = {
	server_id: McpServerId;
	tool_name: McpToolName;
};

export function toMcpToolId(parts: McpToolIdParts): McpToolId {
	assertMcpServerId(parts.server_id);
	assertMcpToolName(parts.tool_name);
	return `mcp:${parts.server_id}.${parts.tool_name}`;
}

export function parseMcpToolId(toolId: string): McpToolIdParts | null {
	const match = MCP_TOOL_ID_PATTERN.exec(toolId);
	if (!match) return null;
	return { server_id: match[1], tool_name: match[2] };
}

export function assertMcpServerId(serverId: string): void {
	if (!MCP_SERVER_ID_PATTERN.test(serverId)) {
		throw new Error(
			`MCP server_id ${JSON.stringify(serverId)} must use letters, numbers, "_" or "-".`,
		);
	}
}

export function assertMcpToolName(toolName: string): void {
	if (!MCP_TOOL_NAME_PATTERN.test(toolName)) {
		throw new Error(
			`MCP tool_name ${JSON.stringify(toolName)} must use letters, numbers, ".", "_" or "-".`,
		);
	}
}
