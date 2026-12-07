import type { JsonValue } from "../../core";
import type { NodeResultRow } from "../../storage";

type DisplayValueSource = Pick<NodeResultRow, "value_kind" | "json_body">;

export function displayedValueKind(source: DisplayValueSource): NodeResultRow["value_kind"];
export function displayedValueKind(source?: DisplayValueSource): NodeResultRow["value_kind"] | undefined;
export function displayedValueKind(source?: DisplayValueSource) {
	return source?.value_kind === "json" && typeof source.json_body === "string"
		? "text"
		: source?.value_kind;
}

export function jsonValueKindName(value: JsonValue | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value !== "object") return typeof value;
	return typeof value.kind === "string" ? value.kind : "object";
}
