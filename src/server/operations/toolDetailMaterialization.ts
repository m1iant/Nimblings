import { uniqueVisibleToolObjectKey } from "./toolKeyNames";
import {
	type JsonValue,
	isJsonObject,
	materializeUserVisibleRuntimeText,
	safeStringPrefix,
	USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
	wellFormedText,
} from "../../core";

export const TOOL_DETAIL_VALUE_MAX_CHARS = 64_000;
const TOOL_DETAIL_VALUE_MAX_DEPTH = 6;
const TOOL_DETAIL_VALUE_MAX_ITEMS = 200;
const TOOL_DETAIL_OBJECT_KEY_MAX_CHARS = 512;

type UserVisibleToolJsonMaterialization = {
	value?: JsonValue;
	omitted: boolean;
	omittedChars: number;
	omittedRecords: number;
};

export type UserVisibleToolTextMaterialization = {
	text: string;
	omitted: boolean;
	omittedChars: number;
};

/** A Tool value as the page shows it: the original strings and keys, cut only by the display budget. */
export function materializeUserVisibleToolJson(
	value: JsonValue | undefined,
): UserVisibleToolJsonMaterialization {
	if (value === undefined) {
		return { omitted: false, omittedChars: 0, omittedRecords: 0 };
	}
	const budgetOmission = { characters: 0, records: 0 };
	const visible = budgetToolJson(value, 0, budgetOmission);
	const bounded = boundJsonValue(visible, TOOL_DETAIL_VALUE_MAX_CHARS);
	const originalSerialized = stableDisplayJson(visible);
	const boundedSerialized = stableDisplayJson(bounded);
	const omittedChars =
		budgetOmission.characters +
		Math.max(0, originalSerialized.length - boundedSerialized.length);
	const omittedRecords =
		budgetOmission.records + countRemovedRecords(visible, bounded);
	return {
		value: bounded,
		omitted: omittedChars > 0 || omittedRecords > 0,
		omittedChars,
		omittedRecords,
	};
}

/** Tool text as the page shows it: the original characters, cut only by the display budget. */
export function materializeUserVisibleToolText(
	value: string,
): UserVisibleToolTextMaterialization {
	return materializeUserVisibleRuntimeText(value);
}

export function userVisibleToolString(value: string): string {
	const materialized = materializeUserVisibleToolText(value);
	return toolTextWithOmissionMarker(materialized).text;
}

export function visibleToolObjectKeys(
	value: Record<string, JsonValue>,
): string[] {
	const seen = Object.create(null) as Record<string, true>;
	return Object.keys(value).map((key) => {
		const visibleKey = uniqueVisibleToolObjectKey(
			visibleToolObjectKey(key).text,
			seen,
		);
		seen[visibleKey] = true;
		return visibleKey;
	});
}

function budgetToolJson(
	value: JsonValue,
	depth: number,
	omission: { characters: number; records: number },
): JsonValue {
	if (typeof value === "string") {
		const materialized = materializeUserVisibleToolText(value);
		const visible = toolTextWithOmissionMarker(materialized);
		omission.characters += materialized.omittedChars + visible.extraOmittedChars;
		return visible.text;
	}
	if (value === null || typeof value !== "object") return value;
	if (depth >= TOOL_DETAIL_VALUE_MAX_DEPTH) {
		omission.records += countJsonRecords(value);
		return "[nested value omitted]";
	}
	if (Array.isArray(value)) {
		const visible = value
			.slice(0, TOOL_DETAIL_VALUE_MAX_ITEMS)
			.map((item) => budgetToolJson(item, depth + 1, omission));
		if (value.length > TOOL_DETAIL_VALUE_MAX_ITEMS) {
			const omitted = value.length - TOOL_DETAIL_VALUE_MAX_ITEMS;
			omission.records += omitted;
			visible.push(`[${omitted} items omitted]`);
		}
		return visible;
	}
	const entries = Object.entries(value).slice(0, TOOL_DETAIL_VALUE_MAX_ITEMS);
	const visible = Object.create(null) as Record<string, JsonValue>;
	for (const [key, item] of entries) {
		const shownKey = visibleToolObjectKey(key);
		omission.characters += shownKey.omittedChars;
		const visibleKey = uniqueVisibleToolObjectKey(shownKey.text, visible);
		visible[visibleKey] = budgetToolJson(item, depth + 1, omission);
	}
	if (Object.keys(value).length > entries.length) {
		const omitted = Object.keys(value).length - entries.length;
		omission.records += omitted;
		const omittedKey = uniqueVisibleToolObjectKey(
			"__omitted_fields__",
			visible,
		);
		visible[omittedKey] = omitted;
	}
	return visible;
}

function toolTextWithOmissionMarker(
	materialized: UserVisibleToolTextMaterialization,
): { text: string; extraOmittedChars: number } {
	if (!materialized.omitted) {
		return { text: materialized.text, extraOmittedChars: 0 };
	}
	const prefix = safeStringPrefix(
		materialized.text,
		USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS - 1,
	);
	return {
		text: `${prefix}…`,
		extraOmittedChars: materialized.text.length - prefix.length,
	};
}

function boundJsonValue(value: JsonValue, maxChars: number): JsonValue {
	if (stableDisplayJson(value).length <= maxChars) return value;
	if (typeof value === "string") return boundedJsonString(value, maxChars);
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		const bounded: JsonValue[] = [];
		for (const item of value) {
			const whole = [...bounded, item];
			if (stableDisplayJson(whole).length <= maxChars) {
				bounded.push(item);
				continue;
			}
			const partial = fitNestedValue(
				item,
				remainingArrayValueChars(bounded, maxChars),
			);
			if (
				partial !== undefined &&
				stableDisplayJson([...bounded, partial]).length <= maxChars
			) {
				bounded.push(partial);
			}
			break;
		}
		return bounded;
	}
	const bounded = Object.create(null) as Record<string, JsonValue>;
	for (const [key, item] of Object.entries(value)) {
		const whole = { ...bounded, [key]: item };
		if (stableDisplayJson(whole).length <= maxChars) {
			bounded[key] = item;
			continue;
		}
		const partial = fitNestedValue(
			item,
			remainingObjectValueChars(bounded, key, maxChars),
		);
		if (
			partial !== undefined &&
			stableDisplayJson({ ...bounded, [key]: partial }).length <= maxChars
		) {
			bounded[key] = partial;
		}
		break;
	}
	return bounded;
}

function fitNestedValue(
	value: JsonValue,
	maxChars: number,
): JsonValue | undefined {
	if (maxChars <= 0) return undefined;
	const bounded = boundJsonValue(value, maxChars);
	return stableDisplayJson(bounded).length <= maxChars ? bounded : undefined;
}

function remainingArrayValueChars(
	values: readonly JsonValue[],
	maxChars: number,
): number {
	return Math.max(0, maxChars - stableDisplayJson([...values]).length - 1);
}

function remainingObjectValueChars(
	value: Record<string, JsonValue>,
	key: string,
	maxChars: number,
): number {
	return Math.max(
		0,
		maxChars -
			stableDisplayJson(value).length -
			stableDisplayJson(key).length -
			2,
	);
}

function boundedJsonString(value: string, maxSerializedChars: number): string {
	let low = 0;
	let high = value.length;
	while (low < high) {
		const next = Math.ceil((low + high) / 2);
		if (
			stableDisplayJson(safeStringPrefix(value, next)).length <=
			maxSerializedChars
		)
			low = next;
		else high = next - 1;
	}
	return safeStringPrefix(value, low);
}

function countRemovedRecords(original: JsonValue, bounded: JsonValue): number {
	if (Array.isArray(original)) {
		if (!Array.isArray(bounded)) return original.length;
		return (
			Math.max(0, original.length - bounded.length) +
			bounded.reduce<number>(
				(total, item, index) =>
					total + countRemovedRecords(original[index] as JsonValue, item),
				0,
			)
		);
	}
	if (isJsonObject(original)) {
		if (!isJsonObject(bounded)) return Object.keys(original).length;
		let removed = 0;
		for (const [key, item] of Object.entries(original)) {
			if (!Object.hasOwn(bounded, key)) removed += 1;
			else removed += countRemovedRecords(item, bounded[key] as JsonValue);
		}
		return removed;
	}
	return 0;
}

function countJsonRecords(value: JsonValue): number {
	if (Array.isArray(value))
		return (
			value.length +
			value.reduce<number>((sum, item) => sum + countJsonRecords(item), 0)
		);
	if (isJsonObject(value))
		return (
			Object.keys(value).length +
			Object.values(value).reduce<number>(
				(sum, item) => sum + countJsonRecords(item),
				0,
			)
		);
	return 1;
}

function stableDisplayJson(value: JsonValue): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

/** A key as shown: at most TOOL_DETAIL_OBJECT_KEY_MAX_CHARS characters, then an ellipsis; the cut is counted. */
function visibleToolObjectKey(key: string): { text: string; omittedChars: number } {
	const whole = wellFormedText(key);
	if (whole.length <= TOOL_DETAIL_OBJECT_KEY_MAX_CHARS) return { text: whole, omittedChars: 0 };
	const kept = safeStringPrefix(whole, TOOL_DETAIL_OBJECT_KEY_MAX_CHARS);
	return { text: `${kept}…`, omittedChars: whole.length - kept.length };
}
