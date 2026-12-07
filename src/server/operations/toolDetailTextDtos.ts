import { stringField, type JsonValue } from "../../core";
import {
	jsonArray,
	jsonRecord,
	numberField,
} from "../readModel/sharedReadHelpers";
import type { SearchOperationMatchSpanDTO } from "./operationRouteContracts";

export const FILE_READ_DETAIL_PREVIEW_CHARS = 64_000;
export const SEARCH_DETAIL_TOTAL_CHARS = 64_000;
export const SEARCH_DETAIL_LINE_PREVIEW_CHARS = 16_000;
const SEARCH_DETAIL_MATCH_SPAN_LIMIT = 1_000;

/**
 * Treat persisted span data as untrusted. Any malformed, unsorted,
 * overlapping, zero-width, out-of-range or text-inconsistent span makes the
 * whole line plain text; partial highlighting would assert a false match.
 */
export function searchMatchSpansDTO(
	value: JsonValue | undefined,
	originalText: string,
	visibleText = originalText,
): SearchOperationMatchSpanDTO[] | undefined {
	const values = jsonArray(value);
	if (values.length === 0 || values.length > SEARCH_DETAIL_MATCH_SPAN_LIMIT) {
		return undefined;
	}
	const spans: SearchOperationMatchSpanDTO[] = [];
	for (const value of values) {
		const record = jsonRecord(value);
		const start = safeStringIndex(numberField(record, "start"));
		const end = safeStringIndex(numberField(record, "end"));
		const text = stringField(record, "text");
		if (
			start === undefined ||
			end === undefined ||
			text === undefined ||
			end <= start ||
			end > originalText.length ||
			originalText.slice(start, end) !== text
		) {
			return undefined;
		}
		const previous = spans.at(-1);
		if (previous && start < previous.end) return undefined;
		spans.push({ start, end, text });
	}
	const visible = spans.filter((span) => span.end <= visibleText.length);
	return visible.length > 0 ? visible : undefined;
}

function safeStringIndex(value: number | undefined): number | undefined {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}
