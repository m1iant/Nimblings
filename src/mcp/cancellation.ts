import type {
	ExecuteMcpToolInput,
	ExecuteMcpToolResult,
	McpCancellationReason,
	McpCancellationSignal,
} from "./types";

export function mcpCancellationReason(
	cancellation: McpCancellationSignal | undefined,
): McpCancellationReason | undefined {
	if (!cancellation?.aborted) return undefined;
	return cancellation.reason === "interrupted" ? "interrupted" : "cancelled";
}

export function createMcpAbortSignal(
	cancellation: McpCancellationSignal | undefined,
): AbortSignal | undefined {
	if (!cancellation) return undefined;
	const controller = new AbortController();
	const reason = mcpCancellationReason(cancellation);
	if (reason) {
		controller.abort(reason);
		return controller.signal;
	}
	if (!cancellation.onAbort) return undefined;
	cancellation.onAbort((abortReason) => controller.abort(abortReason === "interrupted" ? "interrupted" : "cancelled"));
	return controller.signal;
}

export function mcpCancellationToolResult(
	reason: McpCancellationReason | "host_closing",
	input?: Pick<ExecuteMcpToolInput, "server_id" | "tool_name">,
): ExecuteMcpToolResult {
	const interrupted = reason === "interrupted";
	return {
		ok: false,
		code: interrupted ? "tool_interrupted" : "tool_cancelled",
		message: interrupted
			? "MCP tool call interrupted."
			: "MCP tool call cancelled.",
		structured: {
			kind: interrupted
				? "mcp.tool_call_interrupted"
				: "mcp.tool_call_cancelled",
			...(input?.server_id ? { server_id: input.server_id } : {}),
			...(input?.tool_name ? { tool_name: input.tool_name } : {}),
		},
	};
}
