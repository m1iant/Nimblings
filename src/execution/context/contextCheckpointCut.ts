/**
 * The keep/drop rule the three checkpoint cuts share (two in `context-checkpoint-history.ts`, one in
 * `ai-node-model-history.ts`), in its original order:
 * 1. an Item the compaction call itself produced is dropped;
 * 2. without a checkpoint everything else is kept;
 * 3. an entry the checkpoint explicitly retained is kept;
 * 4. otherwise it is kept only when its Item is newer than the checkpoint, or has no durable ordinal
 *    (an in-memory projection).
 * Ordinals here are the durable integer `item_ordinal` values (or undefined), so "kept" for rule 4 is exactly
 * the complement of the pre-render cut's `ordinal !== undefined && ordinal <= bound`.
 * The two rendered cuts also drop a checkpoint's covered results; they test that before calling this.
 */
export function keepsAfterCheckpoint(input: {
	isCompactionOutput: boolean;
	checkpoint: { covered_through_ordinal: number } | null | undefined;
	retained: boolean;
	ordinal: number | undefined;
}): boolean {
	if (input.isCompactionOutput) return false;
	if (!input.checkpoint) return true;
	if (input.retained) return true;
	return input.ordinal === undefined || input.ordinal > input.checkpoint.covered_through_ordinal;
}

/** A tool result the checkpoint retained by its ToolInvocation id or provider tool-call id. */
export function isRetainedToolResult(
	result: { toolInvocationId?: string; toolCallId?: string } | undefined,
	kept: ReadonlySet<string>,
): boolean {
	if (!result || kept.size === 0) return false;
	return Boolean((result.toolInvocationId && kept.has(result.toolInvocationId)) || (result.toolCallId && kept.has(result.toolCallId)));
}
