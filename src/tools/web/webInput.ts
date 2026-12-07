import type { JsonValue } from "../../core";

export function strictObject(
	value: JsonValue,
	keys: readonly string[],
): Record<string, JsonValue> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("input must be an object");
	}
	const record = value as Record<string, JsonValue>;
	const allowed = new Set(keys);
	const unexpected = Object.keys(record).find((key) => !allowed.has(key));
	if (unexpected) throw new Error(`unexpected input field: ${unexpected}`);
	return record;
}

export function optionalBoundedInteger(
	value: JsonValue | undefined,
	name: string,
	minimum: number,
	maximum: number,
): number | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < minimum ||
		value > maximum
	) {
		throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
	}
	return value;
}
