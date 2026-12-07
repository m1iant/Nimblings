import type { JsonValue } from "../util/jsonValue";
export type ToolError = {
	code: string;
	message: string;
	retryable?: boolean;
	detail_json?: JsonValue;
};

export type ToolResult = {
	ok: boolean;
	summary: string;
	modelText?: string;
	uiText?: string;
	structured?: JsonValue;
	contentRefs?: string[];
	images?: import("./conversationInput").ModelToolResultImagePart[];
	error?: ToolError;
	/**
	 * Internal dispatcher ownership. `deferred` leaves the normalized Tool
	 * Operation running for a later fact-owner transition; `already_terminal`
	 * means the handler committed that transition atomically with its domain
	 * facts. This is never a replacement for durable status.
	 */
	completion?: "deferred" | "already_terminal";
};
