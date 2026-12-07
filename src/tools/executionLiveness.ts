// Bounded local reads settle as soon as the user cancels or interrupts, even if the handler never returns. There is no time limit:
// a read that is neither cancelled nor interrupted is left to its handler for as long as it takes.
import { createToolCancellationController } from "./cancellation";
import { FILE_READ_TOOL_ID, SEARCH_GLOB_TOOL_ID, SEARCH_GREP_TOOL_ID } from "./toolIds";
import type { AnyToolHandler, ToolCancellationReason, ToolExecutionContext, ToolResult } from "./types";

// A read_only annotation alone is not a deadline: graph.run and remote tools have
// different lifetime contracts. Limit this guard to bounded local file reads and searches.
const boundedLocalReads = new Set([FILE_READ_TOOL_ID, SEARCH_GLOB_TOOL_ID, SEARCH_GREP_TOOL_ID]);

export async function raceLocalReadWithCancellation(
	handler: AnyToolHandler,
	input: unknown,
	context: ToolExecutionContext,
): Promise<ToolResult> {
	if (!boundedLocalReads.has(handler.spec.tool_id) || handler.spec.annotations?.read_only !== true || handler.spec.annotations?.mutating === true) {
		return handler.execute(input, context);
	}
	const cancellation = createToolCancellationController();
	let stop: ((reason: ToolCancellationReason) => void) | undefined;
	const stopped = new Promise<ToolResult>((resolve) => {
		stop = (reason) => {
			const outcome = reason === "host_closing" ? "cancelled" : reason;
			const message = `Local read ${outcome} before completion.`;
			resolve({ ok: false, summary: message, error: { code: `tool_${outcome}`, message, retryable: false } });
			cancellation.abort(reason);
		};
	});
	// The token API has no unsubscribe. Release the closure's controller reference on settlement.
	context.cancellation?.onAbort?.((reason) => stop?.(reason));
	if (context.cancellation?.aborted) stop?.(context.cancellation.reason ?? "cancelled");
	try {
		if (cancellation.aborted) return await stopped;
		return await Promise.race([
			Promise.resolve().then(() => handler.execute(input, { ...context, cancellation })),
			stopped,
		]);
	} finally {
		stop = undefined;
	}
}
