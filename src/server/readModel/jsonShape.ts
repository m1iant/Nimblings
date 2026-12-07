import type { JsonValue } from "../../core";

export function hasNestedValues(value: JsonValue): boolean {
	if (value === null || typeof value !== "object") return false;
	const children = Array.isArray(value) ? value : Object.values(value);
	return children.some((child) => child !== null && typeof child === "object");
}

export function hasValueKind(
	value: JsonValue,
	kind: "string" | "number" | "boolean",
): boolean {
	if (matchesPrimitiveKind(value, kind)) return true;
	if (value === null || typeof value !== "object") return false;
	const children = Array.isArray(value) ? value : Object.values(value);
	return children.some((child) => hasValueKind(child, kind));
}

function matchesPrimitiveKind(
	value: unknown,
	kind: "string" | "number" | "boolean",
): boolean {
	if (kind === "string") return typeof value === "string";
	if (kind === "number") return typeof value === "number";
	return typeof value === "boolean";
}
