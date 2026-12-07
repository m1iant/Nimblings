import type { JsonValue } from "../../core";

/** The error a tool's own input check throws; the invocation service reads its message (and path, if any). */
export function toolInputError(message: string) {
	return {
		code: "tool_input_invalid",
		message,
		retryable: false,
	};
}

/** `trim: true` returns the value without surrounding whitespace; otherwise the value is returned as written. */
export type StringReadOptions = { trim?: boolean };

export function objectArg(
	value: JsonValue | undefined,
	toolId: string,
): Record<string, JsonValue> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw toolInputError(`${toolId} requires object input.`);
	}
	return value;
}

export function requiredString(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
	options: StringReadOptions = {},
): string {
	const value = record[key];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw toolInputError(`${toolId} requires non-empty ${key}.`);
	}
	return options.trim ? value.trim() : value;
}

export function requiredRawString(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
): string {
	const value = record[key];
	if (typeof value !== "string") {
		throw toolInputError(`${toolId} requires string ${key}.`);
	}
	return value;
}

export function optionalString(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
	options: StringReadOptions = {},
): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw toolInputError(
			`${toolId} optional ${key} must be a non-empty string when provided.`,
		);
	}
	return options.trim ? value.trim() : value;
}

export function optionalStringArray(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
): string[] {
	const value = record[key];
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw toolInputError(`${toolId} optional ${key} must be an array of strings when provided.`);
	}
	const strings = value as string[];
	return strings.filter((item) => item.trim().length > 0);
}

export function optionalBoolean(
	record: Record<string, JsonValue>,
	key: string,
	defaultValue: boolean,
): boolean {
	const value = record[key];
	if (value === undefined) return defaultValue;
	if (typeof value !== "boolean") {
		throw toolInputError(`${key} must be a boolean when provided.`);
	}
	return value;
}

export function optionalPositiveInteger(
	record: Record<string, JsonValue>,
	key: string,
	defaultValue: number,
): number {
	const value = record[key];
	if (value === undefined) return defaultValue;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw toolInputError(`${key} must be a positive integer when provided.`);
	}
	return value;
}

export function optionalNonNegativeInteger(
	record: Record<string, JsonValue>,
	key: string,
	defaultValue: number,
): number {
	const value = record[key];
	if (value === undefined) return defaultValue;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw toolInputError(`${key} must be a non-negative integer when provided.`);
	}
	return value;
}
