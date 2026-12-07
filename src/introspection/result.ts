import type { JsonValue } from "../core";
import type { ToolResult } from "../core";
import { asObject, IntrospectionReadError } from "./contentRead";
import { formatIntrospectionModelText } from "./modelText";
import { budgetIntrospectionEnvelope } from "./budget";
import { grepIntrospectionValue } from "./grep";
import type { IntrospectionRequest, IntrospectionDomain } from "./contract";

export function buildIntrospectionResult(
	domain: IntrospectionDomain,
	view: string,
	value: JsonValue,
	snapshotEventSeq: number,
	request?: IntrospectionRequest,
): ToolResult {
	const envelope = {
		kind: "introspection.result",
		// Line, character and grep text is YAML; results saved before carry no marker.
		text_format: "yaml",
		domain,
		view,
		snapshot_event_seq: snapshotEventSeq,
		data: request?.grep ? grepIntrospectionValue(value, request.grep) : value,
	};
	const maxTokens = request?.max_output_tokens ?? 10000;
	const budget = maxTokens * 4;
	const bounded = budgetIntrospectionEnvelope(envelope, budget);
	// A body read that does not fit is refused with its size and how to split it;
	// list views stay bounded and marked incomplete; narrowing the filter gets the rest.
	if (request && !request.grep && isBodyRead(view, request) && (!bounded || asObject(bounded.output).omitted === true)) {
		const wholeTokens = Math.ceil(Buffer.byteLength(formatIntrospectionModelText(envelope)) / 4);
		throw new IntrospectionReadError(
			"introspection_output_too_large",
			`This read renders about ${wholeTokens} tokens; max_output_tokens is ${maxTokens}. Read less at a time: ${splitAdvice(domain, view, request)}`,
		);
	}
	const structured = bounded ?? {
		...envelope, data: {selection_complete:false, reason:"This selection cannot fit the output budget. If needed, select one object/field or raise max_output_tokens."},
		output:{max_output_tokens:maxTokens, omitted:true, selection_complete:false},
	};
	const modelText = formatIntrospectionModelText(structured);

	return {
		ok: true,
		summary: `Read ${domain} ${view}.`,
		structured,
		modelText,
	};
}
/** Body reads return one selected value or field; lists return identities, bounded to the budget (narrow the filter for the rest). */
function isBodyRead(view: string, request: IntrospectionRequest): boolean {
	if (request.read !== undefined || request.field !== undefined) return true;
	if (view === "program") return true;
	if (view === "nodes" && Array.isArray(request.fields) && request.fields.length > 0) return true;
	return false;
}

function splitAdvice(domain: IntrospectionDomain, view: string, request: IntrospectionRequest): string {
	if (domain === "graph" && view === "program")
		return "use read.json_pointer to select one part (for example /contract, /nodes/0 or /edges), read.depth 1 at that pointer to list its entries with sizes, or read.start_char with max_chars to page through the text.";
	if (domain === "graph" && view === "nodes")
		return `request fewer node_ids (now ${Array.isArray(request.node_ids) ? request.node_ids.length : "all"}) or one field per call, or add read.start_line with max_lines (or start_char with max_chars) for a long prompt or code body.`;
	if (domain === "graph" && view === "variables")
		return "request one name per call, or use read.json_pointer to select part of the value.";
	return "add read.start_line with max_lines or read.start_char with max_chars to page through the body, use read.json_pointer to select one part, or grep for the lines you need.";
}

export function buildIntrospectionFailure(error: IntrospectionReadError): ToolResult {
	return {
		ok: false,
		summary: error.message,
		error: { code: error.code, message: error.message, retryable: true },
	};
}
export function boundedList(
	items: readonly JsonValue[],
	options: { more?: boolean; total?: number; max?: number; defer?: boolean; scanComplete?: boolean; scanned?: number } = {},
): JsonValue {
	const visible = options.defer ? [...items] : items.slice(0, options.max ?? 60);
	const incomplete = Boolean(options.more) || visible.length < items.length;
	return {
		items: visible,
		returned: visible.length,
		...(options.total !== undefined ? { total: options.total } : {}),
		complete: !incomplete,
		...(options.scanComplete !== undefined ? {scan_complete:options.scanComplete}:{}),
		...(options.scanned !== undefined ? {scanned:options.scanned}:{}),
		...(incomplete
			? {
					guidance:
						"Some objects are outside this selection. If the task needs them, narrow by owner, object ID, name, status or event range.",
				}
			: {}),
	};
}
