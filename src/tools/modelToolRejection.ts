import type {
	InvokeModelToolCallInput,
	ToolError,
	ToolInvocationExecution,
	ToolInvocationService,
} from "./types";

/** Record actual rejected calls through the normal durable boundary, without
 * invoking handlers. An invalid response can then be corrected in the same Turn.
 * Storage errors, cancellation and work protection still use their existing paths.
 */
export async function rejectModelToolCalls(input: {
	service: ToolInvocationService;
	calls: readonly InvokeModelToolCallInput[];
	rejection: { invalid: ToolError } | { deny: ToolError };
	beforeNext?: () => Promise<void>;
}): Promise<readonly ToolInvocationExecution[]> {
	const results: ToolInvocationExecution[] = [];
	for (const call of input.calls) {
		if (results.length) await input.beforeNext?.();
		const execution = await input.service.execute({
			tool_id: call.tool_call.tool_id,
			input: call.tool_call.arguments_json,
			model_tool_call_id: call.tool_call.tool_call_id,
			surface: call.surface,
			provenance: call.provenance,
			effectivePolicy: call.effectivePolicy,
			cancellation: call.cancellation,
			tool_invocation_id: call.tool_invocation_id,
			operation_id: call.operation_id,
			...input.rejection,
		});
		if (execution.result.error?.code === "tool_terminal_persistence_failed") {
			throw Object.assign(new Error(execution.result.summary), {
				code: "tool_terminal_persistence_failed",
			});
		}
		results.push(execution);
	}
	return results;
}
