import type { JsonValue } from "../../../core";
import type { SessionDbHandle, StorageTransaction } from "../../../storage";
import { completeToolInvocationInTx } from "../../../storage/operations/toolInvocationWriter";
import { prepareToolResultItemInTx } from "../../../storage/operations/toolResultItemWriter";
import type { ToolResult } from "../../../tools";

/**
 * Completes a non-fenced model-origin ToolInvocation through the same normalized
 * ToolResult item boundary as production. Tests must supply the model-visible
 * ToolResult explicitly so this fixture cannot invent or preserve a legacy
 * raw result shape.
 */
export function completeTestModelToolInvocationInTx(
	tx: StorageTransaction,
	input: {
		tool_invocation_id: string;
		outcome: "success" | "failure" | "denied" | "invalid";
		tool_result: ToolResult;
		result_item_id?: string;
		detail?: JsonValue;
		operation_status?: "finished" | "crashed";
		terminal_at?: string;
	},
): { result_item_id?: string } {
	if (input.tool_result.ok !== (input.outcome === "success")) {
		throw new Error(
			`Test ToolResult outcome mismatch for ${input.tool_invocation_id}.`,
		);
	}
	const prepared = prepareToolResultItemInTx(tx, {
		tool_invocation_id: input.tool_invocation_id,
		result: input.tool_result,
		item_id: input.result_item_id,
		created_at: input.terminal_at,
	});
	return completeToolInvocationInTx(tx, {
		tool_invocation_id: input.tool_invocation_id,
		outcome: input.outcome,
		result: input.tool_result.structured,
		error: input.tool_result.error as unknown as JsonValue | undefined,
		result_item_id: input.result_item_id,
		prepared_result_item: prepared,
		detail: input.detail,
		operation_status: input.operation_status,
		terminal_at: input.terminal_at,
	});
}

export function completeTestModelToolInvocation(
	db: SessionDbHandle,
	input: Parameters<typeof completeTestModelToolInvocationInTx>[1],
): { result_item_id?: string } {
	return db.transaction((tx) =>
		completeTestModelToolInvocationInTx(tx, input),
	);
}
