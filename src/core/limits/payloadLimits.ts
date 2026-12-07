import type { JsonValue } from "../util/jsonValue";
import { stableJson } from "../util/stableJson";
import { utf8ByteLength } from "../util/utf8";

export const MODEL_VISIBLE_TEXT_LIMIT = 64 * 1024;
export const MAX_TOOL_INPUT_BYTES = 1024 * 1024;
export const MAX_INLINE_OUTPUT_PAYLOAD_BYTES = 1024 * 1024;

export function sortedJsonByteLength(value: JsonValue): number {
	return utf8ByteLength(stableJson(value));
}

export function assertToolInputWithinLimit(value: JsonValue): void {
	const bytes = sortedJsonByteLength(value);
	if (bytes <= MAX_TOOL_INPUT_BYTES) return;
	throw new PayloadAdmissionError(
		"tool_input_too_large",
		`Tool input is ${bytes} bytes; the maximum is ${MAX_TOOL_INPUT_BYTES} bytes. Use an explicit attachment or resource locator instead.`,
		{ actual_bytes: bytes, maximum_bytes: MAX_TOOL_INPUT_BYTES },
	);
}

/** Shared payload admission error retained under its established public name. */
export class PayloadAdmissionError extends Error {
	readonly code: string;
	readonly detail: Readonly<Record<string, number | string>>;

	constructor(
		code: string,
		message: string,
		detail: Readonly<Record<string, number | string>> = {},
	) {
		super(message);
		this.name = "StorageAdmissionError";
		this.code = code;
		this.detail = detail;
	}
}
