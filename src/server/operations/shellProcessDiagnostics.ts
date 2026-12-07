import { hasNestedValues, hasValueKind } from "../readModel/jsonShape";
import { isJsonObject, jsonValueKind, type JsonValue } from "../../core";
import type { ShellProcessDiagnosticSummaryDTO } from "./operationRouteContracts";

export function shellProcessDiagnosticSummaryDTO(
	value: JsonValue | undefined,
): ShellProcessDiagnosticSummaryDTO | undefined {
	if (value === undefined) return undefined;
	const kind = jsonValueKind(value);
	const summary: ShellProcessDiagnosticSummaryDTO = {
		json_kind: kind,
		has_code: hasKnownField(value, "code"),
		has_message: hasKnownField(value, "message"),
		has_retryable: hasKnownField(value, "retryable"),
		has_nested_values: hasNestedValues(value),
		has_string_values: hasValueKind(value, "string"),
		has_number_values: hasValueKind(value, "number"),
		has_boolean_values: hasValueKind(value, "boolean"),
	};
	if (kind === "object" && isJsonObject(value)) {
		summary.field_count = Object.keys(value).length;
	}
	if (kind === "array" && Array.isArray(value)) {
		summary.item_count = value.length;
	}
	return summary;
}

function hasKnownField(value: JsonValue, field: string): boolean {
	return isJsonObject(value) && Object.hasOwn(value, field);
}
