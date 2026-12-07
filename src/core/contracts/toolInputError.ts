export type TrustedToolInputDiagnostic = {
	code: string;
	message: string;
	path?: string;
};

const MAX_CODE_CHARS = 96;
const MAX_MESSAGE_CHARS = 800;
const MAX_PATH_CHARS = 320;

/**
 * A first-party validation failure whose bounded diagnostic may cross the Tool
 * invocation boundary. Arbitrary handler throws must remain opaque.
 */
export class TrustedToolInputValidationError extends Error {
	readonly code: string;
	readonly path?: string;

	constructor(diagnostic: TrustedToolInputDiagnostic) {
		const message = boundedText(
			diagnostic.message,
			MAX_MESSAGE_CHARS,
			"Tool input validation failed.",
		);
		super(message);
		this.name = "TrustedToolInputValidationError";
		this.code = boundedCode(diagnostic.code);
		this.path = boundedPath(diagnostic.path);
	}
}

export function isTrustedToolInputValidationError(
	value: unknown,
): value is TrustedToolInputValidationError {
	return value instanceof TrustedToolInputValidationError;
}

function boundedCode(value: string): string {
	const normalized = value.trim();
	if (!/^[a-z0-9_]+$/.test(normalized)) return "tool_input_invalid";
	return normalized.slice(0, MAX_CODE_CHARS) || "tool_input_invalid";
}

function boundedPath(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const normalized = value.trim();
	if (!normalized.startsWith("$")) return undefined;
	return normalized.slice(0, MAX_PATH_CHARS);
}

function boundedText(value: string, limit: number, fallback: string): string {
	const normalized = value.trim();
	return (normalized || fallback).slice(0, limit);
}
