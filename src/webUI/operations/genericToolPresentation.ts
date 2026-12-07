import type {
	OperationDetailView,
	ToolInvocationJsonSummaryDTO,
} from "../../server";
import type { JsonValue } from "../../core";
import {
	takeDropdownField,
	type DropdownField,
} from "./operationDropdownFacts";
import { displayStatusText } from "../components/statusText";
import { readableToolText } from "../components/readableToolValue";
import {
	consumeToolDropdownValue,
	ToolDropdownBudget,
} from "./toolDropdownBudget";

type ToolView = Extract<OperationDetailView, { kind: "tool" }>;

/** Catalog instructions are for the model. The transcript only shows the lookup. */
export function teammateAvatarCatalogText(view: OperationDetailView, projected?: boolean): string | undefined {
	if (view.kind !== "tool" || view.tool_id !== "tool:teammate.list" || normalizedToolError(view)) return undefined;
	const record = (value: JsonValue | undefined) =>
		value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
	const result = record(view.structured_value);
	const input = record(view.input_value);
	const catalog = result?.kind === "teammate.icons" || record(result?.structured)?.kind === "teammate.icons";
	const requested = input?.view === "icons" || record(input?.arguments_json)?.view === "icons";
	if (projected || catalog || (requested && (view.outcome === "success" || (!view.outcome && view.operation_status === "finished"))))
		return "Avatar catalog loaded";
}

/** Only unwrap envelopes owned by these tools; business JSON stays intact. */
export function primaryToolResultValue(view: ToolView): JsonValue | undefined {
	const value = view.structured_value;
	if (view.skill) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	if (view.tool_id === "tool:web.fetch" && value.kind === "web.fetch" && typeof value.text === "string") return value.text;
	if (view.tool_id === "tool:web.search" && value.kind === "web.search" && Array.isArray(value.results)) return value.results;
	if (view.tool_id.startsWith("mcp:") && value.kind === "mcp.tool_result") {
		if (value.body_kind === "structured" && value.structured !== undefined) return value.structured;
		if (value.body_kind === "content_items" && Array.isArray(value.content_items)) return value.content_items;
	}
	return value;
}

export type WebFetchPage = {
	title?: string;
	/** The fetched address as recorded; `href` is set only for http(s). */
	source: string;
	href?: string;
};

/**
 * Notebook lays a fetched page out as title, source and excerpt. Title and
 * source come only from the recorded web.fetch result, and only replace a
 * fully visible summary that is the tool's own "title — url" UI text, so the
 * Dropdown budget stays exactly the one Classic consumes.
 */
export function notebookWebFetchPage(
	view: ToolView,
	visibleSummary: { text?: string; truncated: boolean },
	error = normalizedToolError(view),
): WebFetchPage | undefined {
	const value = view.structured_value;
	if (view.tool_id !== "tool:web.fetch") return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (value.kind !== "web.fetch") return undefined;
	if (!visibleSummary.text || visibleSummary.truncated) return undefined;
	const summary = readableToolResult(view, error);
	if (!summary || summary !== view.ui_text) return undefined;
	const title = nonEmptyString(value.title);
	const source = nonEmptyString(value.final_url) ?? nonEmptyString(value.requested_url);
	if (!source || !summary.includes(source) || (title && !summary.includes(title))) return undefined;
	return { title, source, href: httpHref(source) };
}

function nonEmptyString(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function httpHref(value: string): string | undefined {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
	} catch {
		return undefined;
	}
}

export function toolResultExcerptNotice(view: ToolView): string | undefined {
	const value = view.structured_value;
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (view.tool_id === "tool:skill.resource.read" && value.kind === "skill.resource_read" && value.truncated === true) return "The skill resource was truncated by the tool; this is the recorded excerpt.";
	if (view.tool_id === "tool:web.fetch" && value.kind === "web.fetch" && (value.text_truncated === true || value.body_truncated === true)) return "The fetched page was truncated by the tool; this is the recorded excerpt.";
	if (view.tool_id === "tool:web.search" && value.kind === "web.search" && typeof value.omitted_result_count === "number" && value.omitted_result_count > 0) return `${value.omitted_result_count} additional search results were omitted by the tool.`;
	return undefined;
}

export function sameVisibleText(
	left: string | undefined,
	right: string | undefined,
): boolean {
	return Boolean(left && right && left.trim() === right.trim());
}

export function omitRepeatedErrorText(
	value: JsonValue,
	normalizedError: string | undefined,
): JsonValue | undefined {
	if (!normalizedError) return value;
	if (typeof value === "string") {
		return sameVisibleText(value, normalizedError) ? undefined : value;
	}
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		return value.flatMap((item) => {
			const filtered = omitRepeatedErrorText(item, normalizedError);
			return filtered === undefined ? [] : [filtered];
		});
	}
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, item]) => {
			const filtered = omitRepeatedErrorText(item, normalizedError);
			return filtered === undefined ? [] : [[key, filtered]];
		}),
	) as JsonValue;
}

export function normalizedToolError(
	view: Extract<OperationDetailView, { kind: "tool" }>,
): string | undefined {
	return (
		view.error?.message ??
		view.skill?.error_message ??
		view.mcp?.error_message
	)?.trim();
}

export function normalizedToolErrorOmission(
	view: Extract<OperationDetailView, { kind: "tool" }>,
): number | undefined {
	if (view.error?.message) return view.error.message_omitted_chars;
	if (view.skill?.error_message) {
		return view.skill.error_message_omitted_chars;
	}
	if (view.mcp?.error_message) return view.mcp.error_message_omitted_chars;
	return undefined;
}

export function readableToolResult(
	view: Extract<OperationDetailView, { kind: "tool" }>,
	error = normalizedToolError(view),
): string | undefined {
	return [view.ui_text, view.result_summary, view.mcp?.result_summary].find(
		(candidate) => candidate && !sameVisibleText(candidate, error),
	);
}

export function toolInvocationJsonSummaryText(
	summary: ToolInvocationJsonSummaryDTO | undefined,
): string | undefined {
	if (!summary) return undefined;
	if (summary.value_kind === "object") {
		const count = summary.key_count ?? summary.keys?.length ?? 0;
		const keys = summary.keys?.length
			? ` · ${summary.keys.join(", ")}${summary.keys_truncated ? ", …" : ""}`
			: "";
		return `${count} field${count === 1 ? "" : "s"}${keys}`;
	}
	if (summary.value_kind === "array") {
		const count = summary.item_count ?? 0;
		return `${count} item${count === 1 ? "" : "s"}`;
	}
	return displayStatusText(summary.value_kind);
}

export function toolResultText(
	view: ToolView,
	text: string | undefined,
): string | undefined {
	if (text === undefined) return undefined;
	const format = sameVisibleText(text, view.ui_text)
		? view.ui_text_format
		: view.result_summary_format;
	return readableToolText(text, format);
}

/** Both Dropdown rendering and Detailed eligibility consume this exact selection. */
export function takeGenericToolDropdown(
	view: ToolView,
	budget = new ToolDropdownBudget(),
) {
	const error = normalizedToolError(view);
	const primaryValue = primaryToolResultValue(view);
	const structuredValue =
		primaryValue === undefined
			? undefined
			: omitRepeatedErrorText(primaryValue, error);
	// The normalized failure reserves space before optional summaries and previews.
	const visibleError = budget.takeText(error, { record: true });
	const visibleSummary = budget.takeText(
		toolResultText(view, readableToolResult(view, error)),
		{ record: true },
	);
	const consumeFacts = (
		facts: { label: string; value: string | undefined }[],
	): DropdownField[] =>
		facts.flatMap((fact) => {
			if (fact.value === undefined || fact.value === "") return [];
			const selected = takeDropdownField(budget, {
				label: fact.label,
				value: fact.value,
			});
			return selected ? [selected] : [];
		});
	// Result content gets the preview budget. Shape and integrity metadata are
	// available in Detailed and must not crowd out the tool's actual answer.
	const structuredPreview = consumeToolDropdownValue(budget, structuredValue);
	const detailPreview = consumeToolDropdownValue(budget, view.detail_value);
	const inputPreview = consumeToolDropdownValue(budget, view.input_value);
	const rendererFacts = consumeFacts([
		{ label: "Server", value: view.mcp?.server_id },
		{ label: "MCP tool", value: view.mcp?.tool_name },
	]);
	budget.addPersistedOmission({ characters: normalizedToolErrorOmission(view) });
	budget.addPersistedOmission({
		characters: view.skill?.skill_name_omitted_chars,
	});
	return {
		error,
		visibleError,
		visibleSummary,
		rendererFacts,
		inputPreview,
		structuredPreview,
		detailPreview,
		omission: budget.omission(),
	};
}
