import { createBrotliDecompress, createGunzip } from "node:zlib";
import { WEB_FETCH_MAX_DECODED_BYTES, WEB_FETCH_MAX_WIRE_BYTES } from "./webLimits";
import { WebToolExecutionError } from "./webErrors";
import { type WebHttpsResponse } from "./transport";
import { raceWithAbort } from "../abortScope";

export function singleHeader(
	response: WebHttpsResponse,
	name: string,
): string | undefined {
	const values = response.headers[name] ?? [];
	if (values.length === 0) return undefined;
	if (values.length !== 1) {
		throw new WebToolExecutionError({
			code: "web_response_headers_invalid",
			message: `Web fetch response contains ambiguous ${name} headers.`,
		});
	}
	return values[0]?.trim();
}

export function parseContentLength(response: WebHttpsResponse): number | undefined {
	const value = singleHeader(response, "content-length");
	if (value === undefined) return undefined;
	if (!/^\d+$/.test(value)) {
		throw new WebToolExecutionError({
			code: "web_response_headers_invalid",
			message: "Web fetch response content-length is invalid.",
		});
	}
	const length = Number(value);
	if (!Number.isSafeInteger(length)) {
		throw new WebToolExecutionError({
			code: "web_response_headers_invalid",
			message: "Web fetch response content-length is invalid.",
		});
	}
	return length;
}

/** Reads at most WEB_FETCH_MAX_WIRE_BYTES; a longer body is cut there and marked truncated. */
export async function readWireBody(
	body: AsyncIterable<Uint8Array>,
	signal: AbortSignal,
): Promise<{ bytes: Buffer; truncated: boolean }> {
	const chunks: Buffer[] = [];
	let total = 0;
	let truncated = false;
	const iterator = body[Symbol.asyncIterator]();
	let completed = false;
	let iteratorClosed = false;
	const closeIterator = () => {
		if (iteratorClosed) return;
		iteratorClosed = true;
		closeWebBodyIterator(iterator);
	};
	try {
		while (true) {
			const next = await raceWithAbort(() => iterator.next(), signal, {
				abortError: () => new Error("aborted"),
				onAbort: closeIterator,
			});
			if (next.done) {
				completed = true;
				break;
			}
			const buffer = Buffer.from(next.value);
			const room = WEB_FETCH_MAX_WIRE_BYTES - total;
			if (buffer.byteLength > room) {
				chunks.push(buffer.subarray(0, room));
				total += room;
				truncated = true;
				break;
			}
			total += buffer.byteLength;
			chunks.push(buffer);
		}
	} finally {
		if (!completed) closeIterator();
	}
	return { bytes: Buffer.concat(chunks, total), truncated };
}

function closeWebBodyIterator(iterator: AsyncIterator<Uint8Array>): void {
	try {
		const returned = iterator.return?.();
		if (returned) void Promise.resolve(returned).catch(() => undefined);
	} catch {
		// Iterator cleanup is best-effort and must never delay cancellation.
	}
}

/**
 * Decompresses as a stream and stops at WEB_FETCH_MAX_DECODED_BYTES, so a large page (or a compression
 * bomb) yields its beginning instead of an error. A stream that ends early (cut by readWireBody, or the
 * server stopped) emits what it decoded and then fails on the missing end; that text is kept and marked
 * truncated. A stream that yields nothing is a decode failure.
 */
export async function decodeBody(
	wire: Buffer,
	contentEncoding: string | undefined,
	wireTruncated: boolean,
): Promise<{ bytes: Buffer; truncated: boolean; endedEarly: boolean }> {
	const encoding = contentEncoding?.toLowerCase() ?? "identity";
	if (encoding === "identity") {
		return wire.byteLength > WEB_FETCH_MAX_DECODED_BYTES
			? {
					bytes: wire.subarray(0, WEB_FETCH_MAX_DECODED_BYTES),
					truncated: true,
					endedEarly: false,
				}
			: { bytes: wire, truncated: wireTruncated, endedEarly: false };
	}
	if (encoding !== "gzip" && encoding !== "br") {
		throw new WebToolExecutionError({
			code: "web_content_encoding_denied",
			message: "Web fetch response content encoding is not supported.",
		});
	}
	const stream = encoding === "gzip" ? createGunzip() : createBrotliDecompress();
	return await new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let settled = false;
		const finish = (truncated: boolean, endedEarly = false) => {
			if (settled) return;
			settled = true;
			stream.destroy();
			resolve({ bytes: Buffer.concat(chunks, total), truncated, endedEarly });
		};
		stream.on("data", (chunk: Buffer) => {
			if (settled) return;
			const room = WEB_FETCH_MAX_DECODED_BYTES - total;
			if (chunk.byteLength > room) {
				chunks.push(chunk.subarray(0, room));
				total += room;
				finish(true);
				return;
			}
			chunks.push(chunk);
			total += chunk.byteLength;
		});
		stream.on("end", () => finish(wireTruncated));
		stream.on("error", () => {
			if (settled) return;
			if (total > 0) {
				finish(true, !wireTruncated);
				return;
			}
			settled = true;
			stream.destroy();
			reject(
				new WebToolExecutionError({
					code: "web_decode_failed",
					message: `Web fetch response could not be decompressed (${encoding}).`,
				}),
			);
		});
		stream.end(wire);
	});
}

/**
 * Decodes with the declared character set (HTTP header or HTML meta); a UTF-16 byte order mark wins when
 * nothing is declared. Otherwise strict UTF-8 is tried and windows-1252 (which accepts every byte) is the
 * fallback. A truncated body may end inside a multi-byte character; streaming decode drops that
 * incomplete tail instead of failing.
 */
export function decodeText(
	bytes: Buffer,
	declaredCharset: string | undefined,
	truncated: boolean,
): { value: string; charset: string } {
	const bom =
		bytes[0] === 0xff && bytes[1] === 0xfe
			? "utf-16le"
			: bytes[0] === 0xfe && bytes[1] === 0xff
				? "utf-16be"
				: undefined;
	if (!declaredCharset && bom) {
		const decoder = new TextDecoder(bom);
		return { value: decoder.decode(bytes, { stream: truncated }), charset: bom };
	}
	if (declaredCharset) {
		let decoder: TextDecoder;
		try {
			decoder = new TextDecoder(declaredCharset, { fatal: true });
		} catch {
			throw new WebToolExecutionError({
				code: "web_charset_denied",
				message: "Web fetch response charset is not supported.",
				detail: { charset: declaredCharset },
			});
		}
		try {
			return {
				value: decoder.decode(bytes, { stream: truncated }),
				charset: decoder.encoding,
			};
		} catch {
			throw new WebToolExecutionError({
				code: "web_text_invalid",
				message: `Web fetch response was not valid ${decoder.encoding} text.`,
				detail: { charset: decoder.encoding },
			});
		}
	}
	try {
		return {
			value: new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
				stream: truncated,
			}),
			charset: "utf-8",
		};
	} catch {
		return {
			value: new TextDecoder("windows-1252").decode(bytes),
			charset: "windows-1252",
		};
	}
}

/**
 * The charset an HTML page declares in its first 2 KB (`<meta charset>` or the http-equiv form). A meta
 * declaration of UTF-16 means UTF-8 (HTML standard): a page readable as ASCII cannot be UTF-16.
 */
export function htmlMetaCharset(bytes: Buffer): string | undefined {
	const head = bytes.subarray(0, 2048).toString("latin1");
	const match = /<meta\b[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(
		head,
	);
	const charset = match?.[1]?.toLowerCase();
	return charset?.startsWith("utf-16") ? "utf-8" : charset;
}

export function parseContentType(
	value: string | undefined,
): { mediaType: string; charset?: string } | undefined {
	if (!value || value.length > 256) return undefined;
	const [rawMediaType, ...parameters] = value.split(";");
	const mediaType = rawMediaType?.trim().toLowerCase();
	if (!mediaType) return undefined;
	const charsetParameter = parameters
		.map((parameter) => parameter.trim())
		.find((parameter) => parameter.toLowerCase().startsWith("charset="));
	const charset = charsetParameter
		?.slice("charset=".length)
		.trim()
		.replace(/^['"]|['"]$/g, "")
		.toLowerCase();
	return { mediaType, charset: charset || undefined };
}

/** Every text/* type (plain text, source code, Markdown, CSV, HTML), JSON and XML. */
export function isAcceptedMediaType(mediaType: string): boolean {
	return (
		mediaType.startsWith("text/") ||
		mediaType === "application/xhtml+xml" ||
		mediaType === "application/json" ||
		mediaType.endsWith("+json") ||
		mediaType === "application/xml" ||
		mediaType.endsWith("+xml")
	);
}
