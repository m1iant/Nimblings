import { safeStringPrefix } from "../../core";

/** The most of an error's message the failure record keeps. */
export const FLOW_FAILURE_MESSAGE_CHARS = 2000;

/**
 * The `failure` of a `flow_run.terminal` event: why a Flow was failed by the runtime when no node carries the reason. Every field is
 * non-empty (the event contract requires `kind` and `where`), the message is cut to its limit without splitting a surrogate pair and
 * with lone surrogates replaced. The text is otherwise the original: it is shown as it is, like a node failure.
 */
export function buildFlowRunFailureRecord(input: { kind?: string; message?: string; where?: string }): { kind: string; message: string; where: string } {
	return {
		kind: input.kind || "Error",
		message: safeStringPrefix(input.message || "(no message)", FLOW_FAILURE_MESSAGE_CHARS) || "(no message)",
		where: input.where || "unknown",
	};
}
