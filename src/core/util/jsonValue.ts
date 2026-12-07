import { z } from "zod";

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export type JsonObject = { readonly [key: string]: JsonValue };

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
	z.union([
		z.string(),
		z.number().finite(),
		z.boolean(),
		z.null(),
		z.array(jsonValueSchema),
		z.record(z.string(), jsonValueSchema),
	]),
);

export const jsonObjectSchema = z.record(z.string(), jsonValueSchema);

export function isJsonSafe(value: unknown): value is JsonValue {
	return jsonValueSchema.safeParse(value).success;
}

export function assertJsonSafe(value: unknown, label = "value"): JsonValue {
	const parsed = jsonValueSchema.safeParse(value);
	if (!parsed.success) {
		throw new Error(`${label} must be JSON-safe`);
	}
	return parsed.data;
}

export function jsonValueKind(
	value: JsonValue,
): "string" | "number" | "boolean" | "object" | "array" | "null" {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "string") return "string";
	if (typeof value === "number") return "number";
	if (typeof value === "boolean") return "boolean";
	return "object";
}

/** Checks object shape only, without inspecting properties or JSON safety. */
export function isJsonObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Accepts ordinary and null-prototype records without reading properties. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!isJsonObject(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Returns the same non-array object without inspecting its prototype or values. */
export function asJsonObject(value: unknown): JsonObject | undefined {
	return isJsonObject(value) ? value : undefined;
}

export function stringField(
	record: Record<string, unknown> | undefined,
	key: string,
): string | undefined {
	const value = record?.[key];
	return typeof value === "string" ? value : undefined;
}

export function booleanField(
	record: Record<string, JsonValue> | undefined,
	key: string,
): boolean | undefined {
	const value = record?.[key];
	return typeof value === "boolean" ? value : undefined;
}

export function stringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}
