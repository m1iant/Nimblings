import {
	boundToolArgumentsForModel,
	TOOL_OUTPUT_BYTE_HARD_CAP,
	type JsonValue,
	utf8PrefixWithinByteLimit,
} from "../core";
import {
	TOOL_EXECUTION_PROMPT,
	TOOL_RESULT_PROMPT,
	type PromptSegment,
	TOOL_RESULT_FALLBACK_TEXT,
} from "../prompts";
import { type ToolResultFollowupSnapshot } from "./types";
import { introspectionGraphReadProjector } from "./graphReadProjection";
import { AI_NODE_COMPLETE_TOOL_ID, AI_NODE_COMPLETED_SUMMARY } from "../tools";
import { asObject, budgetIntrospectionEnvelope, formatIntrospectionModelText } from "../introspection";


/**
 * Saved evidence remains unchanged; this copy records actual model-visible ranges.
 * Only results saved with the current text format are re-rendered; an earlier
 * result is shortened from its saved text by the generic projection instead.
 */
export function introspectionProjector(source: ToolResultFollowupSnapshot): ((bytes:number)=>ToolResultFollowupSnapshot | undefined) | undefined {
	const envelope = asObject(source.structured);
	if (!source.ok || envelope.kind !== "introspection.result" || envelope.text_format !== "yaml") return undefined;
	return (bytes) => {
		const visible = budgetIntrospectionEnvelope(envelope,bytes,true);
		return visible ? {...source,structured:visible,modelText:formatIntrospectionModelText(visible)} : undefined;
	};
}


export const MAX_TOOL_RESULT_PROJECTION_BYTES = TOOL_OUTPUT_BYTE_HARD_CAP;

type Rendered = { followup: ToolResultFollowupSnapshot; segment: PromptSegment };

/** Raised only when native tool arguments must stay intact and alone exceed the budget; callers keep the result whole. */
export class ToolResultProjectionBudgetError extends Error {
	constructor(detail?: string) { super(detail ?? "Native tool arguments alone exceed the model projection limit; the result is kept intact."); }
}

/**
 * Same rule as the provider adapters: a native function-call pair needs a call id
 * (provider metadata first, then the tool call id) and a non-empty provider tool
 * name. Anything else is sent as a plain prompt segment.
 */
export function isNativeToolResult(followup: Pick<ToolResultFollowupSnapshot, "providerMetadata" | "toolCallId">): boolean {
	const metadata = record(followup.providerMetadata);
	const callId = typeof metadata?.provider_call_id === "string" && metadata.provider_call_id ? metadata.provider_call_id : followup.toolCallId;
	return typeof metadata?.provider_tool_name === "string" && metadata.provider_tool_name.length > 0 && Boolean(callId);
}

/** The one output body a native pair carries: modelText, else structured JSON, else the summary, else the adapters' fallback line. */
export function toolResultProviderOutput(followup: Pick<ToolResultFollowupSnapshot, "toolId" | "ok" | "modelText" | "structured" | "summary" | "contentRefs">): string {
	return followup.modelText || (followup.structured ? JSON.stringify(followup.structured) : followup.summary || TOOL_RESULT_FALLBACK_TEXT(followup.toolId, followup.ok ? "succeeded" : "failed", followup.contentRefs));
}

/**
 * Text-budget estimate of what the provider receives for this followup: a native
 * pair counts its arguments plus one output body, anything else counts the prompt
 * segment (title and text), each plus a fixed 64-byte allowance. Images are
 * budgeted separately and the durable `tool_result` object never travels, so this
 * is not the exact wire size; the request-time token estimator counts the same text.
 */
export function toolResultProviderBytes(followup: ToolResultFollowupSnapshot, segment?: { title?: string; text?: string }): number {
	if (isNativeToolResult(followup))
		return 64 + Buffer.byteLength(JSON.stringify(followup.toolArguments ?? {}), "utf8") + Buffer.byteLength(toolResultProviderOutput(followup), "utf8");
	return 64 + Buffer.byteLength(`${segment?.title ?? ""}\n\n${segment?.text ?? ""}`, "utf8");
}

/**
 * Project a result whole. Graph Variable reads are bounded at every write
 * (256 KiB per variable), so the model sees exactly the stored value instead of
 * a clipped projection that would claim to be the whole value.
 */
export function renderWholeToolResultFollowup(source: ToolResultFollowupSnapshot): Rendered {
	return render(completionAcknowledged(source));
}

/**
 * An accepted tool:ai_node.complete stores the result it was given, which is exactly its own arguments: the
 * model sees that result once, as the call it made, and the output only acknowledges it. Its arguments are the
 * node result itself, so they are never omitted for size.
 */
function completionAcknowledged(source: ToolResultFollowupSnapshot): ToolResultFollowupSnapshot {
	if (source.toolId !== AI_NODE_COMPLETE_TOOL_ID || !source.ok) return source;
	const { structured: ignoredStructured, modelText: ignoredModelText, ...rest } = source;
	return { ...rest, summary: AI_NODE_COMPLETED_SUMMARY };
}

/** Bound one model projection, leaving its durable ToolResult and identities intact. */
export function renderBoundedToolResultFollowup(source: ToolResultFollowupSnapshot, options: BoundedProjectionOptions = {}): Rendered {
	if (source.toolId === AI_NODE_COMPLETE_TOOL_ID && source.ok) {
		source = completionAcknowledged(source);
		options = { ...options, preserveToolArguments: true };
	}
	const limit = options.maxBytes ?? MAX_TOOL_RESULT_PROJECTION_BYTES;
	if (!Number.isSafeInteger(limit) || limit < 256 || limit > MAX_TOOL_RESULT_PROJECTION_BYTES)
		throw new Error("Invalid tool result projection byte budget.");
	const bounded = boundToolArguments(source, options);
	source = bounded.source;
	const argumentsOmitted = bounded.argumentsOmitted;
	const contentBudget = limit - Math.min(1024, Math.floor(limit / 4)) + (options.preserveToolArguments || source.toolArguments === undefined || !isNativeToolResult(source)
		? 0 : Buffer.byteLength(JSON.stringify(source.toolArguments), "utf8"));
	const candidate = argumentsOmitted
		? { ...source, structured: { ...(record(source.structured) ?? {}), tool_arguments_omitted: true } }
		: source;
	const whole = renderIfWithinLimit(candidate, contentBudget);
	if (whole) return whole;
	const narrowed = narrowStructuredResult(candidate, contentBudget);
	if (narrowed) return narrowed;
	// A shape the behavioral projector cannot narrow (for example a depth view
	// without lists) falls back to ordinary truncation below; it never fails.
	return fitTruncatedResult(truncationPlan(source, limit, argumentsOmitted), contentBudget, options);
}

type BoundedProjectionOptions = {
	maxBytes?: number;
	/** Adaptive batch projection cannot change the actual native tool arguments. */
	preserveToolArguments?: boolean;
};

/**
 * The call is repeated as the model wrote it; only arguments over their own limit are shortened, and they
 * do not take the result's budget. A batch narrowing keeps them exact and counts them in its budget.
 */
function boundToolArguments(source: ToolResultFollowupSnapshot, options: BoundedProjectionOptions): { source: ToolResultFollowupSnapshot; argumentsOmitted: boolean } {
	let argumentsOmitted = false;
	if (!options.preserveToolArguments && source.toolArguments !== undefined) {
		const bounded = boundToolArgumentsForModel(source.toolArguments);
		argumentsOmitted = bounded.omitted;
		if (bounded.omitted) source = { ...source, toolArguments: bounded.value };
	}
	return { source, argumentsOmitted };
}

/** The whole result rendered, when it fits. Only a native call pair sends the arguments; other results are measured without them. */
function renderIfWithinLimit(candidate: ToolResultFollowupSnapshot, contentBudget: number): Rendered | undefined {
	if (fitsJsonBudget(isNativeToolResult(candidate) ? candidate : { ...candidate, toolArguments: undefined }, contentBudget)) {
		const normal = render(candidate);
		if (renderedBytes(normal) <= contentBudget) return normal;
	}
	return undefined;
}

/** Introspection and Graph reads with a dedicated narrowing: the largest narrowing that fits, by bisection. */
function narrowStructuredResult(candidate: ToolResultFollowupSnapshot, contentBudget: number): Rendered | undefined {
	const behavioral = introspectionProjector(candidate) ?? introspectionGraphReadProjector(candidate);
	if (!behavioral) return undefined;
	let low = 1, high = contentBudget;
	let best: Rendered | undefined;
	while (low <= high) {
		const middle = Math.floor((low + high) / 2), narrowed = behavioral(middle);
		if (!narrowed) { low = middle + 1; continue; }
		const projected = render(narrowed);
		if (renderedBytes(projected) <= contentBudget) { best = projected; low = middle + 1; }
		else high = middle - 1;
	}
	return best;
}

/**
 * What an ordinary truncation keeps: which body is cut, its original size, the visible metadata and the
 * shortening note. `base` and `structured` are shared with the fitting step, which may drop fields from them.
 */
type TruncationPlan = {
	source: ToolResultFollowupSnapshot;
	file: ReturnType<typeof fileCoordinates>;
	program: ReturnType<typeof graphProgramCoordinates>;
	sourceBody: string;
	previewOnly: boolean;
	originalBytes: number;
	keepsTail: boolean;
	shortenedReason: (keptBytes: number) => string;
	base: ToolResultFollowupSnapshot;
	structured: Record<string, JsonValue>;
};

function truncationPlan(source: ToolResultFollowupSnapshot, limit: number, argumentsOmitted: boolean): TruncationPlan {
	const file = fileCoordinates(source);
	const program = graphProgramCoordinates(source);
	const sourceBody = file ? source.modelText ?? "" : source.modelText || (source.structured !== undefined
		? jsonPreview(source.structured) : source.summary || "");
	const summary = prefix(source.summary ?? "", 1024);
	const metadata = visibleMetadata(source, true);
	const legacyFile = source.toolId === "tool:file.read" && !file;
	// The original size follows the same choice as the body: the stored text when there
	// is one, else the whole structured result (its bounded preview is only fallback text).
	const previewOnly = !file && !source.modelText && source.structured !== undefined;
	const originalBytes = source.modelText ? Buffer.byteLength(source.modelText, "utf8")
		: source.structured !== undefined ? Buffer.byteLength(JSON.stringify(source.structured), "utf8") : Buffer.byteLength(sourceBody, "utf8");
	const identity = source.toolInvocationId ?? source.toolCallId;
	// The variable's name comes from the call arguments, or from the stored result when the arguments were not kept.
	const variableName = source.toolId.startsWith("tool:flow.variables.") ? (record(source.toolArguments)?.name ?? record(source.structured)?.name) : undefined;
	const nextStep = variableName !== undefined
		? `The stored variable is complete; read it in parts with introspection.flow {current:true, view:"variables", names:[${JSON.stringify(String(variableName))}], field:"value", read:{start_char, max_chars}} and continue from the coordinates that tool returns.`
		: "Re-read a smaller range or fewer fields instead of repeating this call.";
	const shortenedReason = (keptBytes: number) => limit < 4096
		? `Output shortened (${keptBytes}/${originalBytes} bytes). Re-read a smaller range.`
		: `Tool output shortened for model context: ${source.toolId}${identity ? ` (${identity})` : ""} returned ${originalBytes} bytes; ${previewOnly ? `${keptBytes} bytes of a structured preview shown (not source bytes)` : `${keptBytes} shown, ${Math.max(0, originalBytes - keptBytes)} omitted`}; the model-visible limit is ${limit} bytes. The stored result is unchanged. ${nextStep}`;
	const projection = { omitted: true, reason: shortenedReason(0) };
	const structured = { ...metadata, model_projection: projection } as Record<string, JsonValue>;
	if (legacyFile) {
		if (structured.range) structured.source_range = structured.range;
		delete structured.range;
		delete structured.continuation;
		structured.read_guidance = "This is a partial excerpt of an older File result without byte coordinates. Reread the needed range using path and start_line; no byte continuation is inferred.";
	}
	const base: ToolResultFollowupSnapshot = {
		toolId: source.toolId, toolInvocationId: source.toolInvocationId, toolCallId: source.toolCallId,
		ok: source.ok, summary: legacyFile ? "Partial excerpt of a stored File result; reread omitted content as needed." : summary, structured,
		contentRefs: source.contentRefs?.slice(0, 16), images: source.images,
		...(source.toolArguments !== undefined ? { toolArguments: source.toolArguments } : {}),
		...(source.providerMetadata ? { providerMetadata: providerIdentity(source.providerMetadata) } : {}),
	};
	if (argumentsOmitted) structured.tool_arguments_omitted = true;
	if (source.contentRefs && source.contentRefs.length > 16) structured.content_refs_omitted = source.contentRefs.length - 16;
	const keepsTail = !file && !program && TAIL_PRESERVING_TOOL_IDS.has(source.toolId);
	return { source, file, program, sourceBody, previewOnly, originalBytes, keepsTail, shortenedReason, base, structured };
}

/** One truncated rendering keeping `bytes` of the body; file reads and Graph program pages move their continuation. */
function buildTruncatedResult(plan: TruncationPlan, bytes: number): Rendered {
	const { file, program, sourceBody, previewOnly, originalBytes, keepsTail, shortenedReason, base, structured } = plan;
	const cut = keepsTail ? middleTruncateWithStats(sourceBody, bytes) : { text: prefix(sourceBody, bytes), keptBytes: undefined };
	const body = cut.text;
	const bodyBytes = Buffer.byteLength(body, "utf8");
	// Kept source bytes exclude the generated omission marker of a head-and-tail cut.
	const keptBytes = cut.keptBytes ?? bodyBytes;
	const visible: Record<string, JsonValue> = { ...structured, model_projection: { omitted: true, reason: shortenedReason(keptBytes) } };
	// The whole body fit (only stored duplicates such as previews were left out): nothing to re-read.
	if (!previewOnly && keptBytes >= originalBytes) delete visible.model_projection;
	if (file) {
		// The next read starts after what the model actually saw, not after the
		// larger stored preview. The original hash still fences the source.
		const end = file.start + bodyBytes;
		visible.range = { ...file.range, end_byte: end,
			line_count: body ? body.split(/\r\n|\n|\r/).length - (/[\r\n]$/.test(body) ? 1 : 0) : 0 };
		if (end < file.size) visible.continuation = { start_byte: end, expected_sha256: file.hash };
		else delete visible.continuation;
		visible.truncated = file.start > 0 || end < file.size;
	}
	if (program) {
		const end = program.start + body.length;
		const page = { ...program.page, end_chars: end } as Record<string, JsonValue>;
		if (end < program.total) page.next_read = { ...program.selector, program_offset: end };
		else delete page.next_read;
		visible.program_page = page;
		visible.truncated = end < program.total;
	}
	return render({ ...base, ...(file ? { summary: `Model-visible file bytes ${file.start}-${file.start + bodyBytes} of ${file.size}.` } : {}),
		...(program ? { summary: `Graph program teammates ${program.start}-${program.start + body.length} of ${program.total}.` } : {}),
		structured: visible, modelText: body || "[Tool output omitted from model context.]" });
}

/**
 * Tries the zero-byte rendering first, drops descriptive fields while even that does not fit, then finds the
 * largest body that fits by bisection (which accounts for JSON escaping of the body).
 */
function fitTruncatedResult(plan: TruncationPlan, contentBudget: number, options: BoundedProjectionOptions): Rendered {
	const { source, sourceBody, base, structured } = plan;
	const build = (bytes: number) => buildTruncatedResult(plan, bytes);
	let low = 0, high = Math.min(Buffer.byteLength(sourceBody, "utf8"), contentBudget);
	let best = build(0);
	if (renderedBytes(best) > contentBudget) {
		// Optional descriptive fields cannot crowd out exact identity/status.
		base.summary = undefined;
		if (base.contentRefs?.length) { structured.content_refs_omitted = source.contentRefs?.length ?? 0; base.contentRefs = undefined; }
		best = build(0);
	}
	if (renderedBytes(best) > contentBudget && !options.preserveToolArguments) {
		// Very small configured budgets cannot carry file locators or a verbose omission object. Keep
		// the call identity/arguments native and the result truthful, rather than raising the cap to 4 KiB.
		return render({ ...base, summary: undefined, contentRefs: undefined, structured: undefined,
			modelText: "[Output omitted.]" });
	}
	if (renderedBytes(best) > contentBudget) {
		// Native arguments must reach the provider unchanged; a batch narrowing that
		// cannot fit them is reported to the caller, which keeps the result intact.
		if (options.preserveToolArguments && base.toolArguments !== undefined) throw new ToolResultProjectionBudgetError();
		// Identity and status alone: every descriptive field goes, nothing fails.
		for (const key of Object.keys(structured))
			if (!["ok", "truncated", "model_projection", "tool_arguments_omitted", "content_refs_omitted"].includes(key)) delete structured[key];
		best = build(0);
	}
	while (low <= high) {
		const middle = Math.floor((low + high) / 2);
		const candidate = build(middle);
		if (renderedBytes(candidate) <= contentBudget) { best = candidate; low = middle + 1; }
		else high = middle - 1;
	}
	return best;
}

function render(result: ToolResultFollowupSnapshot): Rendered {
	const followup = withVisibleToolStatus(result);
	return { followup, segment: TOOL_RESULT_PROMPT({ ...followup,
		structuredText: followup.structured && !(record(followup.structured)?.kind === "introspection.result" && followup.modelText !== undefined) ? JSON.stringify(followup.structured) : undefined }) };
}

function renderedBytes(result: Rendered): number {
	return toolResultProviderBytes(result.followup, result.segment);
}

function withVisibleToolStatus(result: ToolResultFollowupSnapshot): ToolResultFollowupSnapshot {
	const metadata = visibleMetadata(result);
	if (result.ok && Object.keys(metadata).length === 1) return result;
	const body = result.modelText || (result.structured ? JSON.stringify(result.structured) : result.summary || "");
	const failure = !result.ok && result.summary && result.summary !== body ? result.summary : undefined;
	return { ...result, modelText: TOOL_EXECUTION_PROMPT({ metadata: JSON.stringify(metadata), failure, body: body || undefined }) };
}

function visibleMetadata(result: ToolResultFollowupSnapshot, bounded = false): Record<string, JsonValue> {
	const metadata: Record<string, JsonValue> = { ok: result.ok };
	const data = record(result.structured);
	if (!data) return metadata;
	for (const key of ["truncated", "text_truncated", "model_text_truncated"]) if (data[key] === true) metadata[key] = true;
	// A foreground command's exit code, wall time and truncation are the first lines of its text.
	const keys = result.toolId === "tool:shell.exec"
		? ["status", "readiness", "process_ref"]
		: result.toolId === "tool:file.read"
			? ["path", "encoding", "size_bytes", "line_count", "range", "source_range", "read_guidance", "sha256", "limits", "continuation"] : [];
	for (const key of keys) if (data[key] !== undefined && fitsJsonBudget(data[key], 4096)) metadata[key] = data[key];
	for (const key of ["tool_arguments_omitted", "content_refs_omitted"])
		if (typeof data[key] === "boolean" || typeof data[key] === "number") metadata[key] = data[key];
	if (data.model_projection && fitsJsonBudget(data.model_projection, 1024)) metadata.model_projection = data.model_projection;
	if (result.toolId.startsWith("tool:graph.") && (bounded || data.model_projection || data.program_page)) {
		Object.assign(metadata, graphCoordinates(data));
	}
	return metadata;
}

/** Keep exact selection/update authority; never imply an omitted Graph program is complete. */
function graphCoordinates(data: Record<string, JsonValue>): Record<string, JsonValue> {
	const output: Record<string, JsonValue> = {};
	const keys = ["graph_id", "graph_preview_id", "graph_version_id", "graph_snapshot_id",
		"preview_hash", "base_preview_id", "base_preview_hash", "latest_preview_id",
		"selected_preview_id", "selected_version_id", "selected_snapshot_id", "confirmed_graph_version_id",
		"selected_kind", "status", "kind", "revision_ordinal",
		"total_count", "total_revision_count", "snapshot_event_seq", "flow_run_id"];
	const coordinates = (value: Record<string, JsonValue>) => {
		const selected: Record<string, JsonValue> = {};
		for (const key of keys) {
			const part = value[key];
			if ((part === null || typeof part === "string" || typeof part === "number" || typeof part === "boolean") && fitsJsonBudget(part, 512)) selected[key] = part;
		}
		return selected;
	};
	Object.assign(output, coordinates(data));
	for (const key of ["graph", "selected_preview", "selected_version"]) {
		const child = record(data[key]);
		if (!child) continue;
		const selected = coordinates(child);
		if (Object.keys(selected).length && fitsJsonBudget({ ...output, [key]: selected }, 8192)) output[key] = selected;
	}
	for (const key of ["program_read", "program_page"]) {
		if (data[key] && fitsJsonBudget(data[key], 4096)) output[key] = data[key];
	}
	return output;
}

function graphProgramCoordinates(source: ToolResultFollowupSnapshot): {
	start: number; total: number; page: Record<string, JsonValue>; selector: Record<string, JsonValue>;
} | undefined {
	if (source.toolId !== "tool:graph.inspect" || source.modelText === undefined) return undefined;
	const data = record(source.structured), page = record(data?.program_page);
	if (!page || typeof page.offset_chars !== "number" || typeof page.end_chars !== "number" ||
		typeof page.total_chars !== "number" || page.end_chars - page.offset_chars !== source.modelText.length ||
		typeof data?.graph_id !== "string") return undefined;
	const selector: Record<string, JsonValue> = { graph_id: data.graph_id };
	if (typeof data.graph_preview_id === "string") selector.graph_preview_id = data.graph_preview_id;
	else if (typeof data.graph_version_id === "string") selector.graph_version_id = data.graph_version_id;
	else return undefined;
	return { start: page.offset_chars, total: page.total_chars, page, selector };
}

function fileCoordinates(source: ToolResultFollowupSnapshot): { start: number; size: number; hash: string; range: Record<string, JsonValue> } | undefined {
	if (source.toolId !== "tool:file.read" || source.modelText === undefined) return undefined;
	const data = record(source.structured), range = record(data?.range);
	if (!range || typeof range.start_byte !== "number" || typeof range.end_byte !== "number" ||
		typeof data?.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(data.sha256) || typeof data.size_bytes !== "number" ||
		range.end_byte - range.start_byte !== Buffer.byteLength(source.modelText, "utf8")) return undefined;
	return { start: range.start_byte, size: data.size_bytes, hash: data.sha256, range };
}

/** Command-style outputs keep their head and tail: errors and summaries usually sit at the end. */
const TAIL_PRESERVING_TOOL_IDS = new Set(["tool:shell.exec"]);

/**
 * Keep the first ~60% and last ~40% of the byte budget around an explicit omission marker, and report how many
 * source bytes the cut kept (the marker is not source text).
 */
export function middleTruncateWithStats(value: string, bytes: number): { text: string; keptBytes: number } {
	const total = Buffer.byteLength(value, "utf8");
	if (total <= bytes) return { text: value, keptBytes: total };
	if (bytes < 64) { const text = prefix(value, bytes); return { text, keptBytes: Buffer.byteLength(text, "utf8") }; }
	const probe = (omitted: number) => `\n... ${omitted} bytes omitted ...\n`;
	const markerBytes = Buffer.byteLength(probe(total), "utf8");
	const available = Math.max(0, bytes - markerBytes);
	const headBytes = Math.floor(available * 0.6);
	const tailBytes = available - headBytes;
	const head = prefix(value, headBytes);
	const tail = utf8Suffix(value, tailBytes);
	const kept = Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8");
	return { text: `${head}${probe(total - kept)}${tail}`, keptBytes: kept };
}

function utf8Suffix(value: string, bytes: number): string {
	if (bytes <= 0) return "";
	const buffer = Buffer.from(value, "utf8");
	if (buffer.length <= bytes) return value;
	let start = buffer.length - bytes;
	// Skip UTF-8 continuation bytes so the suffix starts at a UTF-8 character boundary.
	while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
	return buffer.subarray(start).toString("utf8");
}

function record(value: unknown): Record<string, JsonValue> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, JsonValue> : undefined;
}
function prefix(value: string, bytes: number): string { return utf8PrefixWithinByteLimit(value, bytes).text; }

function providerIdentity(data: Record<string, JsonValue>): Record<string, JsonValue> {
	const identity: Record<string, JsonValue> = {};
	for (const key of ["provider_call_id", "provider_item_id", "provider_tool_name"]) {
		const value = data[key];
		if (typeof value === "string") identity[key] = value;
	}
	return identity;
}

/** Stops before large strings, excessive breadth/depth or full serialization. */
function fitsJsonBudget(value: unknown, limit: number): boolean {
	let remaining = limit, nodes = 0;
	const visit = (part: unknown, depth: number): boolean => {
		if (++nodes > 4096 || depth > 32 || remaining <= 0) return false;
		if (part === undefined) return true;
		if (part === null || typeof part !== "object") {
			if (typeof part === "string" && part.length > remaining) return false;
			remaining -= Buffer.byteLength(JSON.stringify(part), "utf8");
			return remaining >= 0;
		}
		remaining -= 2;
		if (Array.isArray(part)) {
			for (const item of part) { remaining--; if (!visit(item, depth + 1)) return false; }
		} else {
			for (const key in part) {
				if (!Object.hasOwn(part, key)) continue;
				remaining -= 2;
				if (!visit(key, depth + 1) || !visit((part as Record<string, unknown>)[key], depth + 1)) return false;
			}
		}
		return remaining >= 0;
	};
	return visit(value, 0);
}

/** A bounded, explicitly partial structured fallback, never a giant JSON stringify. */
function jsonPreview(value: JsonValue): string {
	let remaining = 12 * 1024, nodes = 0;
	const visit = (part: JsonValue, depth: number): JsonValue => {
		if (remaining <= 0 || ++nodes > 256 || depth > 8) return "[omitted]";
		if (typeof part === "string") { const text = prefix(part, Math.max(0, remaining)); remaining -= Buffer.byteLength(text, "utf8"); return text === part ? text : `${text}[omitted]`; }
		if (part === null || typeof part !== "object") { remaining -= 32; return part; }
		const output: JsonValue[] | Record<string, JsonValue> = Array.isArray(part) ? [] : {};
		for (const key in part) {
			if (!Object.hasOwn(part, key)) continue;
			if (remaining <= 0 || nodes > 256) break;
			remaining -= key.length + 8;
			const child = (part as Record<string, JsonValue>)[key];
			if (child === undefined) continue;
			const item = visit(child, depth + 1);
			if (Array.isArray(output)) output.push(item);
			else Object.defineProperty(output, prefix(key, 256), { value: item, enumerable: true, configurable: true });
		}
		return output;
	};
	return JSON.stringify(visit(value, 0));
}
