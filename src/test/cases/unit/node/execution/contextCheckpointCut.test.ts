import { describe, expect, it } from "vitest";

import { isRetainedToolResult, keepsAfterCheckpoint } from "../../../../../execution/context/contextCheckpointCut";

// Every combination of the four inputs, with the expected answer written out (bound = 5). The callers' own
// covered-result test and the combinations "covered and retained" / "compaction output and covered" are
// exercised through the three real entry points in context-checkpoint-history.test.ts and
// ai-node-context-compaction.test.ts.
const cases: Array<[string, Parameters<typeof keepsAfterCheckpoint>[0], boolean]> = [
	["ordinary entry, no checkpoint, not retained, no ordinal", { isCompactionOutput: false, checkpoint: undefined, retained: false, ordinal: undefined }, true],
	["ordinary entry, no checkpoint, not retained, below the bound", { isCompactionOutput: false, checkpoint: undefined, retained: false, ordinal: 4 }, true],
	["ordinary entry, no checkpoint, not retained, at the bound", { isCompactionOutput: false, checkpoint: undefined, retained: false, ordinal: 5 }, true],
	["ordinary entry, no checkpoint, not retained, above the bound", { isCompactionOutput: false, checkpoint: undefined, retained: false, ordinal: 6 }, true],
	["ordinary entry, no checkpoint, retained, no ordinal", { isCompactionOutput: false, checkpoint: undefined, retained: true, ordinal: undefined }, true],
	["ordinary entry, no checkpoint, retained, below the bound", { isCompactionOutput: false, checkpoint: undefined, retained: true, ordinal: 4 }, true],
	["ordinary entry, no checkpoint, retained, at the bound", { isCompactionOutput: false, checkpoint: undefined, retained: true, ordinal: 5 }, true],
	["ordinary entry, no checkpoint, retained, above the bound", { isCompactionOutput: false, checkpoint: undefined, retained: true, ordinal: 6 }, true],
	["ordinary entry, checkpoint, not retained, no ordinal", { isCompactionOutput: false, checkpoint: { covered_through_ordinal: 5 }, retained: false, ordinal: undefined }, true],
	["ordinary entry, checkpoint, not retained, below the bound", { isCompactionOutput: false, checkpoint: { covered_through_ordinal: 5 }, retained: false, ordinal: 4 }, false],
	["ordinary entry, checkpoint, not retained, at the bound", { isCompactionOutput: false, checkpoint: { covered_through_ordinal: 5 }, retained: false, ordinal: 5 }, false],
	["ordinary entry, checkpoint, not retained, above the bound", { isCompactionOutput: false, checkpoint: { covered_through_ordinal: 5 }, retained: false, ordinal: 6 }, true],
	["ordinary entry, checkpoint, retained, no ordinal", { isCompactionOutput: false, checkpoint: { covered_through_ordinal: 5 }, retained: true, ordinal: undefined }, true],
	["ordinary entry, checkpoint, retained, below the bound", { isCompactionOutput: false, checkpoint: { covered_through_ordinal: 5 }, retained: true, ordinal: 4 }, true],
	["ordinary entry, checkpoint, retained, at the bound", { isCompactionOutput: false, checkpoint: { covered_through_ordinal: 5 }, retained: true, ordinal: 5 }, true],
	["ordinary entry, checkpoint, retained, above the bound", { isCompactionOutput: false, checkpoint: { covered_through_ordinal: 5 }, retained: true, ordinal: 6 }, true],
	["compaction output, no checkpoint, not retained, no ordinal", { isCompactionOutput: true, checkpoint: undefined, retained: false, ordinal: undefined }, false],
	["compaction output, no checkpoint, not retained, below the bound", { isCompactionOutput: true, checkpoint: undefined, retained: false, ordinal: 4 }, false],
	["compaction output, no checkpoint, not retained, at the bound", { isCompactionOutput: true, checkpoint: undefined, retained: false, ordinal: 5 }, false],
	["compaction output, no checkpoint, not retained, above the bound", { isCompactionOutput: true, checkpoint: undefined, retained: false, ordinal: 6 }, false],
	["compaction output, no checkpoint, retained, no ordinal", { isCompactionOutput: true, checkpoint: undefined, retained: true, ordinal: undefined }, false],
	["compaction output, no checkpoint, retained, below the bound", { isCompactionOutput: true, checkpoint: undefined, retained: true, ordinal: 4 }, false],
	["compaction output, no checkpoint, retained, at the bound", { isCompactionOutput: true, checkpoint: undefined, retained: true, ordinal: 5 }, false],
	["compaction output, no checkpoint, retained, above the bound", { isCompactionOutput: true, checkpoint: undefined, retained: true, ordinal: 6 }, false],
	["compaction output, checkpoint, not retained, no ordinal", { isCompactionOutput: true, checkpoint: { covered_through_ordinal: 5 }, retained: false, ordinal: undefined }, false],
	["compaction output, checkpoint, not retained, below the bound", { isCompactionOutput: true, checkpoint: { covered_through_ordinal: 5 }, retained: false, ordinal: 4 }, false],
	["compaction output, checkpoint, not retained, at the bound", { isCompactionOutput: true, checkpoint: { covered_through_ordinal: 5 }, retained: false, ordinal: 5 }, false],
	["compaction output, checkpoint, not retained, above the bound", { isCompactionOutput: true, checkpoint: { covered_through_ordinal: 5 }, retained: false, ordinal: 6 }, false],
	["compaction output, checkpoint, retained, no ordinal", { isCompactionOutput: true, checkpoint: { covered_through_ordinal: 5 }, retained: true, ordinal: undefined }, false],
	["compaction output, checkpoint, retained, below the bound", { isCompactionOutput: true, checkpoint: { covered_through_ordinal: 5 }, retained: true, ordinal: 4 }, false],
	["compaction output, checkpoint, retained, at the bound", { isCompactionOutput: true, checkpoint: { covered_through_ordinal: 5 }, retained: true, ordinal: 5 }, false],
	["compaction output, checkpoint, retained, above the bound", { isCompactionOutput: true, checkpoint: { covered_through_ordinal: 5 }, retained: true, ordinal: 6 }, false],
];

describe("checkpoint cut: the shared keep/drop rule", () => {
	it.each(cases)("%s", (ignoredName, input, keep) => {
		expect(keepsAfterCheckpoint(input)).toBe(keep);
	});

	it("retains a tool result only by its invocation id or provider call id, and never with nothing retained", () => {
		const kept = new Set(["invocation_a", "call_b"]);
		expect(isRetainedToolResult({ toolInvocationId: "invocation_a" }, kept)).toBe(true);
		expect(isRetainedToolResult({ toolCallId: "call_b" }, kept)).toBe(true);
		expect(isRetainedToolResult({ toolInvocationId: "other", toolCallId: "other" }, kept)).toBe(false);
		expect(isRetainedToolResult(undefined, kept)).toBe(false);
		expect(isRetainedToolResult({ toolInvocationId: "invocation_a" }, new Set())).toBe(false);
	});
});
