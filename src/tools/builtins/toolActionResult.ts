import type { JsonValue } from "../../core";
import type { ToolResult } from "../types";

/** A failed tool result whose summary is the message; never retryable. */
export function toolFailure(
	code: string,
	message: string,
	structured?: JsonValue,
): ToolResult {
	return {
		ok: false,
		summary: message,
		structured,
		error: { code, message, retryable: false },
	};
}
