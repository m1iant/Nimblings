import type { JsonValue } from "../../core";
import { WebToolExecutionError } from "./webErrors";

export const WEB_SEARCH_QUERY_MAX_CHARS = 1_000;

export const WEB_SEARCH_MAX_DOMAINS = 10;

export const WEB_SEARCH_MAX_RESULTS = 10;

export const WEB_SEARCH_DEFAULT_RESULTS = 5;

export const WEB_SEARCH_MAX_RECENCY_DAYS = 3_650;

export const WEB_SEARCH_TOTAL_TIMEOUT_MS = 15_000;

export const WEB_FETCH_TOTAL_TIMEOUT_MS = 30_000;

export const WEB_FETCH_DNS_TIMEOUT_MS = 5_000;

export const WEB_FETCH_DNS_ATTEMPTS = 2;

export const WEB_FETCH_CONNECT_TIMEOUT_MS = 8_000;

export const WEB_FETCH_HEADERS_TIMEOUT_MS = 15_000;

/** Connection attempts per hop: the next admitted address, or the only one again. */
export const WEB_FETCH_CONNECT_ATTEMPTS = 3;

export const WEB_FETCH_MAX_REDIRECTS = 5;

/** Bytes read from the wire and kept after decompression; a larger body is truncated, not refused. */
export const WEB_FETCH_MAX_WIRE_BYTES = 2_097_152;

export const WEB_FETCH_MAX_DECODED_BYTES = 2_097_152;

export const WEB_MODEL_TEXT_MAX_BYTES = 32_000;

export const WEB_STRUCTURED_MAX_BYTES = 64_000;

export const WEB_URL_MAX_CHARS = 2_048;

export function boundedDurationMs(startedAt: number, finishedAt: number, maxMs: number): number {
	if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt)) return 0;
	return Math.max(0, Math.min(maxMs, Math.round(finishedAt - startedAt)));
}

export function assertStructuredResultBounded(value: JsonValue): void {
	const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
	if (bytes > WEB_STRUCTURED_MAX_BYTES) {
		throw new WebToolExecutionError({
			code: "web_result_too_large",
			message:
				"Normalized Web result exceeded the durable structured-result limit.",
			detail: { max_bytes: WEB_STRUCTURED_MAX_BYTES, actual_bytes: bytes },
		});
	}
}
