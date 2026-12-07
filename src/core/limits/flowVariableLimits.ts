import type { JsonValue } from "../util/jsonValue";

/** One Graph Variable value, JSON-encoded, may occupy at most 256 KiB of UTF-8. */
export const FLOW_VARIABLE_MAX_JSON_BYTES = 262_144;

/** UTF-8 byte length of the JSON encoding of a value. */
export function flowVariableJsonBytes(value: JsonValue): number {
	return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** A readable reason when a value is too large for one variable; undefined when it fits. */
export function flowVariableValueSizeViolation(
	value: JsonValue,
	name: string,
): string | undefined {
	const bytes = flowVariableJsonBytes(value);
	if (bytes <= FLOW_VARIABLE_MAX_JSON_BYTES) return undefined;
	return `Graph Variable ${name} would hold ${bytes} bytes of JSON; the limit is ${FLOW_VARIABLE_MAX_JSON_BYTES} bytes (256 KiB). Keep IDs, counts and short reasons in variables and put long content into files.`;
}

export function assertFlowRunVariableValueSize(value: JsonValue, name: string): void {
	const violation = flowVariableValueSizeViolation(value, name);
	if (violation) throw new Error(`flow_variable_value_too_large: ${violation}`);
}
