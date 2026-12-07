import { WebToolExecutionError } from "./webErrors";

export function boundedString(
	value: unknown,
	maxBytes: number,
): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.replace(/\s+/g, " ").trim();
	if (normalized.length === 0) return undefined;
	return truncateUtf8(normalized, maxBytes);
}

export function truncateUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	let low = 0;
	let high = value.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		const candidate = safeUtf16Prefix(value, middle);
		if (Buffer.byteLength(candidate, "utf8") <= maxBytes) low = middle;
		else high = middle - 1;
	}
	return safeUtf16Prefix(value, low);
}

function safeUtf16Prefix(value: string, length: number): string {
	let end = Math.min(length, value.length);
	if (
		end > 0 &&
		end < value.length &&
		value.charCodeAt(end - 1) >= 0xd800 &&
		value.charCodeAt(end - 1) <= 0xdbff
	) {
		end -= 1;
	}
	return value.slice(0, end);
}

export function normalizeFetchedText(
	value: string,
	mediaType: string,
	truncated: boolean,
): string {
	if (isHtmlMediaType(mediaType)) {
		return withoutControlCharacters(htmlToText(value));
	}
	// A truncated JSON body cannot parse; it is still returned as the text that arrived.
	if (
		!truncated &&
		(mediaType === "application/json" || mediaType.endsWith("+json"))
	) {
		try {
			JSON.parse(value);
		} catch {
			throw new WebToolExecutionError({
				code: "web_json_invalid",
				message: "Web fetch response declared JSON but was not valid JSON.",
			});
		}
	}
	return withoutControlCharacters(value.replace(/\r\n?/g, "\n")).trim();
}

export function isHtmlMediaType(mediaType: string): boolean {
	return mediaType === "text/html" || mediaType === "application/xhtml+xml";
}

/** Drops C0 control characters other than tab and newline: they carry no text and cost six bytes each in JSON. */
function withoutControlCharacters(value: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point.
	return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

function htmlToText(value: string): string {
	return decodeHtmlEntities(
		value
			.replace(/<!--[\s\S]*?-->/g, " ")
			.replace(
				/<(?:head|script|style|noscript|template)\b[^>]*>[\s\S]*?<\/(?:head|script|style|noscript|template)\s*>/gi,
				" ",
			)
			.replace(/<(?:br|hr)\s*\/?>/gi, "\n")
			.replace(/<\/(?:p|div|li|section|article|h[1-6]|tr)>/gi, "\n")
			.replace(/<[^>]+>/g, " "),
	)
		.replace(/[ \t]+/g, " ")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function htmlTitle(value: string): string | undefined {
	const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(value)?.[1];
	return boundedString(title ? decodeHtmlEntities(title) : undefined, 512);
}

function decodeHtmlEntities(value: string): string {
	return value
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&#(\d{1,7});/g, (ignoredMatch, digits: string) =>
			safeCodePoint(Number.parseInt(digits, 10)),
		)
		.replace(/&#x([0-9a-f]{1,6});/gi, (ignoredMatch, digits: string) =>
			safeCodePoint(Number.parseInt(digits, 16)),
		);
}

function safeCodePoint(value: number): string {
	return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
		? String.fromCodePoint(value)
		: "�";
}
