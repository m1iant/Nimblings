import { stringField, isJsonObject, jsonValueKind, type JsonValue } from "../../core";
import {
	jsonArray,
	jsonRecord,
	uniqueStrings,
} from "../readModel/sharedReadHelpers";
import type {
	TypeScriptExecutionDiagnosticsSummaryDTO,
	TypeScriptExecutionJsonSummaryDTO,
	TypeScriptExecutionResultSummaryDTO,
} from "./operationRouteContracts";

const TYPESCRIPT_DIAGNOSTIC_CODE_LIMIT = 8;

export function typeScriptExecutionResultSummary(
	value: JsonValue | undefined,
): TypeScriptExecutionResultSummaryDTO | undefined {
	const summary = typeScriptExecutionJsonSummary(value);
	if (!summary) return undefined;
	const record = jsonRecord(value);
	if (!record) return summary;
	const writes = jsonArray(record.writes);
	return {
		...summary,
		has_value_field: "value" in record,
		has_writes_field: "writes" in record,
		write_count: writes.length > 0 ? writes.length : undefined,
	};
}

export function typeScriptExecutionDiagnosticsSummary(
	value: JsonValue | undefined,
): TypeScriptExecutionDiagnosticsSummaryDTO | undefined {
	if (value === undefined) return undefined;
	const values = Array.isArray(value) ? value : [value];
	if (values.length === 0) return undefined;
	const records = values.filter(isJsonObject);
	const codes = uniqueStrings(
		records
			.map((record) => stringField(record, "code"))
			.filter((code): code is string => code !== undefined),
	);
	const severities = records.map((record) => stringField(record, "severity"));
	return {
		count: values.length,
		codes: codes.slice(0, TYPESCRIPT_DIAGNOSTIC_CODE_LIMIT),
		codes_truncated: codes.length > TYPESCRIPT_DIAGNOSTIC_CODE_LIMIT,
		code_limit: TYPESCRIPT_DIAGNOSTIC_CODE_LIMIT,
		severity_counts: {
			error: severities.filter((severity) => severity === "error").length,
			warning: severities.filter((severity) => severity === "warning").length,
			info: severities.filter((severity) => severity === "info").length,
			unknown: severities.filter(
				(severity) => !typeScriptDiagnosticSeverity(severity),
			).length,
		},
		has_messages: records.some(
			(record) => stringField(record, "message") !== undefined,
		),
		has_paths: records.some((record) => "path" in record),
		has_structured: records.some((record) => "structured" in record),
	};
}

function typeScriptExecutionJsonSummary(
	value: JsonValue | undefined,
): TypeScriptExecutionJsonSummaryDTO | undefined {
	if (value === undefined) return undefined;
	const flags = jsonValuePresenceFlags(value);
	const summary: TypeScriptExecutionJsonSummaryDTO = {
		value_kind: jsonValueKind(value),
		...flags,
	};
	if (Array.isArray(value)) {
		summary.item_count = value.length;
		return summary;
	}
	if (isJsonObject(value)) {
		summary.key_count = Object.keys(value).length;
	}
	return summary;
}

function jsonValuePresenceFlags(
	value: JsonValue,
): Omit<
	TypeScriptExecutionJsonSummaryDTO,
	"value_kind" | "key_count" | "item_count"
> {
	const values = Array.isArray(value)
		? value
		: isJsonObject(value)
			? Object.values(value)
			: [];
	return {
		has_string_values: values.some((item) => typeof item === "string"),
		has_number_values: values.some((item) => typeof item === "number"),
		has_boolean_values: values.some((item) => typeof item === "boolean"),
		has_null_values: values.some((item) => item === null),
		has_array_values: values.some((item) => Array.isArray(item)),
		has_object_values: values.some(isJsonObject),
	};
}

function typeScriptDiagnosticSeverity(value: string | undefined): boolean {
	return value === "error" || value === "warning" || value === "info";
}
