import type { AdapterStreamInput } from "../adapter";
import { type ModelLimits, resolveModelLimits } from "../../../core";

export function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

export function sumOptionalNumbers(
	left: number | undefined,
	right: number | undefined,
): number | undefined {
	if (left === undefined && right === undefined) return undefined;
	return (left ?? 0) + (right ?? 0);
}

export function stringFrom(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

export function numberFrom(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value)
		? value
		: undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requestLimits(input: AdapterStreamInput): ModelLimits {
	return input.request.limits ?? resolveModelLimits(input.request.model);
}
