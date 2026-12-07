import type { ConversationItemDTO, ConversationItemToolDTO, OperationDTO, OperationDetailView } from "../../server";
import { runtimeRefSchema } from "../../core";
import type { JsonValue } from "../../core";
import { readableToolText } from "../components/readableToolValue";
import { type ToolDisplayOperation } from "../operations/toolDisplayPolicy";


export function graphInspectRecord(value: unknown): Record<string, JsonValue> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, JsonValue> : undefined;
}

/** "L1-185 of 506" for a ranged file read, "12 matches · 3 files" for a search; nothing for other tools. */
export function toolRowProjectionText(tool: Pick<ConversationItemToolDTO, "file_read" | "search"> | undefined): string | undefined {
	const read = tool?.file_read;
	if (read) {
		const span = read.line_count > 0 ? `L${read.start_line}-${read.end_line}` : `L${read.start_line}`;
		const partial = read.truncated || read.start_line > 1 || (read.total_lines !== undefined && read.line_count < read.total_lines);
		return read.total_lines !== undefined && partial ? `${span} of ${read.total_lines}` : span;
	}
	const search = tool?.search;
	if (search && search.match_count !== undefined) {
		const unit = search.search_kind === "glob" ? (search.match_count === 1 ? "path" : "paths") : (search.match_count === 1 ? "match" : "matches");
		return [`${search.match_count} ${unit}`,
			search.search_kind === "grep" && search.file_count !== undefined ? `${search.file_count} ${search.file_count === 1 ? "file" : "files"}` : undefined,
			search.truncated ? "truncated" : undefined].filter(Boolean).join(" · ");
	}
	return undefined;
}

export function runtimeCallPrimaryRepeatsAction(
	action: string,
	primary: string,
): boolean {
	const normalize = (value: string) =>
		value
			.toLowerCase()
			.replace(/\bcommand\b/g, "")
			.replace(/[^a-z0-9]+/g, "");
	return normalize(action) === normalize(primary);
}

export function conversationToolDetailValue(
	item: ConversationItemDTO,
): JsonValue | undefined {
	const detail = item.tool?.detail;
	if (!detail || detail.kind === "none") return undefined;
	if (detail.kind === "json") return detail.value;
	// File/Skill bodies and command output are source content, including real JSON files.
	const toolId = item.tool?.tool_id ?? "";
	return toolId.startsWith("tool:file.") || toolId === "tool:shell.exec" || toolId.startsWith("tool:skill.")
		? detail.text : readableToolText(detail.text);
}

export function conversationToolPersistedOmittedChars(
	item: ConversationItemDTO,
): number {
	return item.tool?.detail?.omitted_chars ?? 0;
}

export function conversationToolPersistedOmittedRecords(
	item: ConversationItemDTO,
): number {
	return item.tool?.detail?.omitted_records ?? 0;
}

export function conversationToolOperation(
	sourceItem: ConversationItemDTO,
	resultItem: ConversationItemDTO | undefined,
): ToolDisplayOperation {
	const tool = sourceItem.tool ?? resultItem?.tool;
	if (!tool) throw new Error("Conversation ToolInvocation is missing Tool facts.");
	const exactAdapter: ToolDisplayOperation = {
		operation_id: tool.tool_invocation_id,
		operation_kind: "tool",
		tool_id: tool.tool_id,
		operation_status: tool.operation_status,
	};
	return exactAdapter;
}

export function conversationToolOperationRef(
	tool: NonNullable<ConversationItemDTO["tool"]>,
	expectedSessionId: string,
): Extract<OperationDTO["target_ref"], { kind: "operation" }> | undefined {
	const parsed = runtimeRefSchema.safeParse(tool.operation_ref);
	if (
		!parsed.success ||
		parsed.data.kind !== "operation" ||
		parsed.data.session_id !== expectedSessionId ||
		parsed.data.operation_id !== tool.tool_invocation_id
	) {
		return undefined;
	}
	return parsed.data;
}

export function conversationToolDetailView(
	sourceItem: ConversationItemDTO,
	resultItem?: ConversationItemDTO,
): OperationDetailView {
	const tool = sourceItem.tool ?? resultItem?.tool;
	if (!tool) throw new Error("Conversation ToolInvocation is missing Tool facts.");
	return {
		kind: "tool",
		tool_invocation_id: tool.tool_invocation_id,
		tool_id: tool.tool_id,
		operation_status: tool.operation_status,
		...(tool.outcome ? { outcome: tool.outcome } : {}),
		has_input: conversationToolDetailValue(sourceItem) !== undefined,
		...(conversationToolDetailValue(sourceItem) !== undefined
			? { input_value: conversationToolDetailValue(sourceItem) }
			: {}),
		...(conversationToolPersistedOmittedChars(sourceItem) > 0
			? { input_value_omitted: true }
			: {}),
		...(resultItem && conversationToolDetailValue(resultItem) !== undefined
			? {
					has_structured: true,
					structured_value: conversationToolDetailValue(resultItem),
				}
			: {}),
		...(resultItem && conversationToolPersistedOmittedChars(resultItem) > 0
			? { structured_value_omitted: true }
			: {}),
	};
}
