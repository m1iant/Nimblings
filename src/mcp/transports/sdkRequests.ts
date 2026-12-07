import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";

import { type JsonValue, assertJsonSafe } from "../../core";
import { createMcpAbortSignal } from "../cancellation";
import type { McpCallToolInput } from "../types";

export function pruneUndefined<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map((item) => pruneUndefined(item)) as T;
	}
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, entryValue]) => entryValue !== undefined)
			.map(([key, entryValue]) => [key, pruneUndefined(entryValue)]),
	) as T;
}

export function toJsonValue(value: unknown, label: string): JsonValue {
	return assertJsonSafe(pruneUndefined(value), label);
}

export function toOptionalJsonValue(
	value: unknown,
	label: string,
): JsonValue | undefined {
	if (value === undefined) return undefined;
	return toJsonValue(value, label);
}

export function metadata(
	value: unknown,
	label: string,
	empty: "any" | "object",
): JsonValue | undefined {
	const pruned = pruneUndefined(value);
	const object = Boolean(pruned && typeof pruned === "object" && !Array.isArray(pruned));
	if (!pruned || ((empty === "any" || object) && Object.keys(pruned).length === 0)) {
		return undefined;
	}
	return toJsonValue(pruned, label);
}

export function requestOptionsWithCancellation(
	base: RequestOptions | undefined,
	cancellation: McpCallToolInput["cancellation"],
): RequestOptions | undefined {
	const signal = createMcpAbortSignal(cancellation);
	if (!base && !signal) return undefined;
	const options: RequestOptions & { signal?: AbortSignal } = {
		...(base ?? {}),
		...(signal ? { signal } : {}),
	};
	return options;
}

/**
 * Whether the server declared this capability when it initialized. Both
 * transports skip a request for a capability the server did not declare.
 */
export function serverDeclaresCapability(
	capabilities: ServerCapabilities | undefined,
	capability: "tools" | "resources",
): boolean {
	return Boolean(capabilities?.[capability]);
}

type PaginationPolicy = Readonly<{
	server_id: string;
}>;

export async function* paginateSdk<TResponse extends { nextCursor?: string | undefined }>(
	request: (cursor: string | undefined) => Promise<TResponse>,
	policy: PaginationPolicy,
): AsyncGenerator<TResponse> {
	let cursor: string | undefined;
	const seen = new Set<string>();
	do {
		const response = await request(cursor);
		yield response;
		cursor = response.nextCursor;
		if (cursor) {
			if (seen.has(cursor)) {
				throw new Error(
					`MCP server ${policy.server_id} repeated pagination cursor ${cursor}.`
				);
			}
			seen.add(cursor);
		}
	} while (cursor);
}

/** HTTP maps only after every raw page has been collected. */
export async function collectSdkPages<TResponse extends { nextCursor?: string | undefined }, TItem>(
	request: (cursor: string | undefined) => Promise<TResponse>,
	select: (page: TResponse) => readonly TItem[],
	policy: PaginationPolicy,
): Promise<TItem[]> {
	const items: TItem[] = [];
	for await (const page of paginateSdk(request, policy)) {
		items.push(...select(page));
	}
	return items;
}
