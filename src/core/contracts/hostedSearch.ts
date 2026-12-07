import { z } from "zod";
import { safeStringPrefix } from "../util/wellFormedText";

const TEXT_LIMIT = 2_048;
const SOURCE_LIMIT = 100;
const QUERY_LIMIT = 20;
const text = z.string().max(TEXT_LIMIT);
const url = text.refine(
	(value) => safeHostedSearchUrl(value) !== undefined,
	"Expected an HTTP(S) source URL without credentials.",
);

export const hostedSearchActivitySchema = z
	.object({
		provider_tool_call_id: z.string().min(1).max(TEXT_LIMIT),
		tool_id: z.literal("tool:web.search"),
		status: text.optional(),
		action: z
			.object({
				type: text.optional(),
				query: text.optional(),
				queries: z.array(text).max(QUERY_LIMIT).optional(),
				url: url.optional(),
				pattern: text.optional(),
				sources: z
					.array(z.object({ url, title: text.optional() }).strict())
					.max(SOURCE_LIMIT)
					.optional(),
			})
			.strict()
			.optional(),
		omitted: z
			.object({
				text_chars: z.number().int().nonnegative().optional(),
				queries: z.number().int().nonnegative().optional(),
				sources: z.number().int().nonnegative().optional(),
			})
			.strict()
			.optional(),
	})
	.strict();

export type HostedSearchActivity = z.infer<typeof hostedSearchActivitySchema>;

/** Select provider-owned fields only. Missing fields stay missing, including sources. */
export function normalizeHostedSearchActivity(
	value: unknown,
): HostedSearchActivity | undefined {
	const input = object(value);
	if (
		input?.tool_id !== "tool:web.search" ||
		typeof input.provider_tool_call_id !== "string" ||
		!input.provider_tool_call_id ||
		input.provider_tool_call_id.length > TEXT_LIMIT
	)
		return undefined;
	const omitted: NonNullable<HostedSearchActivity["omitted"]> = {};
	const priorOmitted = object(input.omitted);
	for (const key of ["text_chars", "queries", "sources"] as const) {
		const count = priorOmitted?.[key];
		if (typeof count === "number" && Number.isSafeInteger(count) && count > 0)
			omitted[key] = count;
	}
	const boundedText = (raw: unknown) => {
		if (typeof raw !== "string") return undefined;
		const value = raw.trim();
		const bounded = safeStringPrefix(value, TEXT_LIMIT);
		if (bounded.length < value.length)
			omitted.text_chars =
				(omitted.text_chars ?? 0) + value.length - bounded.length;
		return bounded || undefined;
	};
	const action = object(input.action);
	let selected: HostedSearchActivity["action"];
	if (action) {
		selected = {};
		for (const key of ["type", "query", "pattern"] as const) {
			const value = boundedText(action[key]);
			if (value !== undefined) selected[key] = value;
		}
		const sourceUrl = safeHostedSearchUrl(action.url);
		if (sourceUrl) selected.url = sourceUrl;
		if (Array.isArray(action.queries)) {
			selected.queries = [];
			for (const query of action.queries) {
				if (selected.queries.length >= QUERY_LIMIT) {
					omitted.queries = (omitted.queries ?? 0) + 1;
					continue;
				}
				const value = boundedText(query);
				if (value !== undefined) selected.queries.push(value);
				else omitted.queries = (omitted.queries ?? 0) + 1;
			}
		}
		if (Array.isArray(action.sources)) {
			selected.sources = [];
			for (const source of action.sources) {
				const record = object(source);
				const sourceUrl = safeHostedSearchUrl(record?.url);
				if (!sourceUrl || selected.sources.length >= SOURCE_LIMIT) {
					omitted.sources = (omitted.sources ?? 0) + 1;
					continue;
				}
				const title = boundedText(record?.title);
				selected.sources.push({ url: sourceUrl, ...(title ? { title } : {}) });
			}
		}
	}
	const status = boundedText(input.status);
	return {
		provider_tool_call_id: input.provider_tool_call_id,
		tool_id: "tool:web.search",
		...(status ? { status } : {}),
		...(selected ? { action: selected } : {}),
		...(Object.keys(omitted).length ? { omitted } : {}),
	};
}

/** Partial provider updates add facts; absence never erases an earlier query or source list. */
export function mergeHostedSearchActivity(
	previous: HostedSearchActivity | undefined,
	incoming: HostedSearchActivity,
): HostedSearchActivity {
	if (!previous) return incoming;
	if (previous.provider_tool_call_id !== incoming.provider_tool_call_id)
		throw new Error("Hosted search identity mismatch.");
	return {
		...previous,
		...incoming,
		...(previous.action || incoming.action
			? { action: { ...previous.action, ...incoming.action } }
			: {}),
		...(previous.omitted || incoming.omitted
			? { omitted: { ...previous.omitted, ...incoming.omitted } }
			: {}),
	};
}

export function safeHostedSearchUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > TEXT_LIMIT) return undefined;
	try {
		const parsed = new URL(value);
		return (parsed.protocol === "https:" || parsed.protocol === "http:") &&
			parsed.hostname &&
			!parsed.username &&
			!parsed.password &&
			parsed.href.length <= TEXT_LIMIT
			? parsed.href
			: undefined;
	} catch {
		return undefined;
	}
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
