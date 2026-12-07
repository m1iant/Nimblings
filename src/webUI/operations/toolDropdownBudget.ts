import { readableToolValue } from "../components/readableToolValue";

export const DROPDOWN_BUDGET_LIMITS = Object.freeze({
	records: 5,
	lines: 12,
	characters: 2_000,
});

export type DropdownOmission = {
	records: number;
	lines: number;
	characters: number;
};

type BudgetedText = {
	text?: string;
	truncated: boolean;
};

export type DropdownBudgetTotals = {
	record_count: number;
	line_count: number;
	char_count: number;
	omission?: DropdownOmission;
};

/** One combined accumulator is shared by every field in one Dropdown. */
export class ToolDropdownBudget {
	private records = 0;
	private lines = 0;
	private characters = 0;
	private readonly omitted: DropdownOmission = {
		records: 0,
		lines: 0,
		characters: 0,
	};

	takeText(
		value: string | undefined,
		options: {
			record?: boolean;
			minimumVisibleCharacters?: number;
			omittedSuffix?: string;
		} = {},
	): BudgetedText {
		if (!value) return { truncated: false };
		const totalLines = visualLineCount(value);
		if (
			(options.record && this.records >= DROPDOWN_BUDGET_LIMITS.records) ||
			this.lines >= DROPDOWN_BUDGET_LIMITS.lines ||
			this.characters >= DROPDOWN_BUDGET_LIMITS.characters
		) {
			this.omitWholeText(value, options);
			return { truncated: true };
		}

		const remainingLines = DROPDOWN_BUDGET_LIMITS.lines - this.lines;
		const remainingCharacters =
			DROPDOWN_BUDGET_LIMITS.characters - this.characters;
		const lineBounded = prefixWithinLines(value, remainingLines);
		const text = lineBounded.slice(0, remainingCharacters);
		const minimumVisibleCharacters = Math.min(
			value.length,
			Math.max(0, options.minimumVisibleCharacters ?? 0),
		);
		if (text.length < minimumVisibleCharacters) {
			this.omitWholeText(value, options);
			return { truncated: true };
		}
		const usedLines = visualLineCount(text);
		if (options.record) this.records += 1;
		this.lines += usedLines;
		this.characters += text.length;

		const omittedCharacters = value.length - text.length;
		const omittedLines = Math.max(0, totalLines - usedLines);
		this.omitted.characters += omittedCharacters;
		this.omitted.lines += omittedLines;
		return {
			text: text || undefined,
			truncated: omittedCharacters > 0 || omittedLines > 0,
		};
	}

	takeStructured(value: JsonValue | undefined): BudgetedText {
		if (value === undefined) return { truncated: false };
		const records = structuredRecords(value);
		const serializedValue = readableToolValue(value);
		const remainingRecords = Math.max(
			0,
			DROPDOWN_BUDGET_LIMITS.records - this.records,
		);
		if (remainingRecords === 0) {
			this.omitted.records += records.length;
			this.omitted.lines += visualLineCount(serializedValue);
			this.omitted.characters += serializedValue.length;
			return { truncated: true };
		}
		const used = records.slice(0, remainingRecords);
		const selected = reconstructStructuredValue(value, used);
		const serialized = readableToolValue(selected);
		this.records += used.length;
		this.omitted.records += Math.max(0, records.length - used.length);
		this.omitted.lines += Math.max(
			0,
			visualLineCount(serializedValue) - visualLineCount(serialized),
		);
		this.omitted.characters += Math.max(
			0,
			serializedValue.length - serialized.length,
		);
		const visible = this.takeText(serialized);
		return {
			...visible,
			truncated: visible.truncated || used.length < records.length,
		};
	}

	private omitWholeText(
		value: string,
		options: { record?: boolean; omittedSuffix?: string },
	): void {
		if (options.record) this.omitted.records += 1;
		this.omitted.lines += visualLineCount(value);
		this.omitted.characters += value.length;
		if (options.omittedSuffix) {
			this.omitted.lines += visualLineCount(options.omittedSuffix);
			this.omitted.characters += options.omittedSuffix.length;
		}
	}

	addPersistedOmission(input: { records?: number; lines?: number; characters?: number }): void {
		if (Number.isSafeInteger(input.records) && Number(input.records) > 0) {
			this.omitted.records += Number(input.records);
		}
		if (
			Number.isSafeInteger(input.lines) &&
			Number(input.lines) > 0
		) {
			this.omitted.lines += Number(input.lines);
		}
		if (
			Number.isSafeInteger(input.characters) &&
			Number(input.characters) > 0
		) {
			this.omitted.characters += Number(input.characters);
		}
	}

	omission(): DropdownOmission | undefined {
		return this.omitted.records > 0 ||
			this.omitted.lines > 0 ||
			this.omitted.characters > 0
			? { ...this.omitted }
			: undefined;
	}

	/** Exact aggregate observed by the same accumulator that selects compact text. */
	accounting(): DropdownBudgetTotals {
		const omission = this.omission();
		return {
			record_count: this.records + (omission?.records ?? 0),
			line_count: this.lines + (omission?.lines ?? 0),
			char_count: this.characters + (omission?.characters ?? 0),
			...(omission ? { omission } : {}),
		};
	}
}

/** Generic Tool fields and Conversation Tool rows share this structured owner. */
export function consumeToolDropdownValue(
	budget: ToolDropdownBudget,
	value: JsonValue | undefined,
): BudgetedText {
	return typeof value === "string"
		? budget.takeText(value, { record: true })
		: budget.takeStructured(value);
}

type StructuredRecord =
	| { kind: "array"; index: number; value: JsonValue }
	| { kind: "object"; key: string; value: JsonValue }
	| { kind: "scalar"; value: JsonValue };

function structuredRecords(value: JsonValue): StructuredRecord[] {
	if (Array.isArray(value)) {
		return value.length > 0
			? value.map((item, index) => ({ kind: "array", index, value: item }))
			: [{ kind: "scalar", value }];
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value);
		return entries.length > 0
			? entries.map(([key, item]) => ({ kind: "object", key, value: item }))
			: [{ kind: "scalar", value }];
	}
	return [{ kind: "scalar", value }];
}

function reconstructStructuredValue(
	original: JsonValue,
	records: readonly StructuredRecord[],
): JsonValue {
	if (Array.isArray(original)) {
		return records.flatMap((record) =>
			record.kind === "array" ? [record.value] : [],
		);
	}
	if (original && typeof original === "object") {
		return Object.fromEntries(
			records.flatMap((record) =>
				record.kind === "object" ? [[record.key, record.value]] : [],
		),
		) as Record<string, JsonValue>;
	}
	return records[0]?.value ?? null;
}

export function exceedsDropdownBudget(input: {
	record_count: number;
	line_count: number;
	char_count: number;
}): boolean {
	return (
		input.record_count > DROPDOWN_BUDGET_LIMITS.records ||
		input.line_count > DROPDOWN_BUDGET_LIMITS.lines ||
		input.char_count > DROPDOWN_BUDGET_LIMITS.characters
	);
}

function prefixWithinLines(value: string, maxLines: number): string {
	if (maxLines <= 0) return "";
	let lines = 1;
	for (let index = 0; index < value.length; index += 1) {
		if (value[index] !== "\n") continue;
		lines += 1;
		if (lines > maxLines) return value.slice(0, index);
	}
	return value;
}

function visualLineCount(value: string): number {
	if (!value) return 0;
	let lines = 1;
	for (const character of value) if (character === "\n") lines += 1;
	return lines;
}
import type { JsonValue } from "../../core";
