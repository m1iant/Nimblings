import type { JsonValue } from "../core";
import { utf8PrefixWithinByteLimit } from "../core";
import type { ToolArtifactWriteInput, ToolExecutionContext } from "./types";
import { safeJsonNormalized } from "./requestIdentity";

const charCodeAt = Function.prototype.call.bind(
	String.prototype.charCodeAt,
) as (value: string, index: number) => number;
const sliceString = Function.prototype.call.bind(String.prototype.slice) as (
	value: string,
	start: number,
	end?: number,
) => string;
const bufferByteLength = Buffer.byteLength;
const mathCeil = Math.ceil;
const mathMax = Math.max;

export type BoundedTextPreview = {
	text: string;
	bytes: number;
	truncated: boolean;
	omittedBytes?: number;
};

export type BoundedTextPreviewOptions = {
	mode?: "head" | "head_tail";
	omissionMarker?: (omittedBytes: number) => string;
};

export type ToolArtifactWriteRequest = {
	role: string;
	value: JsonValue;
	mime?: string;
	inlineByteLimit?: number;
	sizeBytes?: number;
	storagePreference?: ToolArtifactWriteInput["storage_preference"];
	forceFile?: boolean;
};

export function boundedUtf8TextPreview(
	text: string,
	maxBytes: number,
	options: BoundedTextPreviewOptions = {},
): BoundedTextPreview {
	const bytes = bufferByteLength(text, "utf8");
	if (bytes <= maxBytes) {
		return { text, bytes, truncated: false };
	}
	if (maxBytes <= 0)
		return { text: "", bytes, truncated: true, omittedBytes: bytes };
	if (options.mode === "head_tail") {
		return boundedHeadTailUtf8Preview(text, maxBytes, bytes, options);
	}
	const head = utf8PrefixWithinByteLimit(text, maxBytes);
	return {
		text: head.text,
		bytes,
		truncated: true,
		omittedBytes: bytes - head.bytes,
	};
}

export function jsonValueUtf8Bytes(value: JsonValue): number {
	return bufferByteLength(
		typeof value === "string" ? value : safeJsonNormalized(value),
		"utf8",
	);
}

export async function writeToolArtifact(
	context: ToolExecutionContext,
	input: ToolArtifactWriteRequest,
): Promise<string | undefined> {
	if (!context.writeArtifact) return undefined;
	const sizeBytes = input.sizeBytes ?? jsonValueUtf8Bytes(input.value);
	const storagePreference =
		input.storagePreference ??
		(input.forceFile ||
		(input.inlineByteLimit !== undefined && sizeBytes > input.inlineByteLimit)
			? "file"
			: undefined);
	return context.writeArtifact({
		role: input.role,
		value: input.value,
		mime: input.mime,
		storage_preference: storagePreference,
	});
}

function boundedHeadTailUtf8Preview(
	text: string,
	maxBytes: number,
	totalBytes: number,
	options: BoundedTextPreviewOptions,
): BoundedTextPreview {
	const markerFor =
		options.omissionMarker ??
		((omittedBytes: number) => `\n...[truncated ${omittedBytes} byte(s)]...\n`);
	let omittedBytes = totalBytes;
	for (let iteration = 0; iteration < 4; iteration++) {
		const marker = markerFor(omittedBytes);
		const markerBytes = bufferByteLength(marker, "utf8");
		if (markerBytes >= maxBytes) break;
		const contentBudget = maxBytes - markerBytes;
		const headBudget = mathCeil(contentBudget / 2);
		const tailBudget = contentBudget - headBudget;
		const head = utf8PrefixWithinByteLimit(text, headBudget);
		const tail = takeUtf8Suffix(text, tailBudget);
		const nextOmittedBytes = mathMax(0, totalBytes - head.bytes - tail.bytes);
		const nextMarker = markerFor(nextOmittedBytes);
		const preview = `${head.text}${nextMarker}${tail.text}`;
		if (bufferByteLength(preview, "utf8") <= maxBytes) {
			return {
				text: preview,
				bytes: totalBytes,
				truncated: true,
				omittedBytes: nextOmittedBytes,
			};
		}
		omittedBytes = nextOmittedBytes;
	}
	const head = utf8PrefixWithinByteLimit(text, maxBytes);
	return {
		text: head.text,
		bytes: totalBytes,
		truncated: true,
		omittedBytes: totalBytes - head.bytes,
	};
}

function takeUtf8Suffix(
	text: string,
	maxBytes: number,
): { text: string; bytes: number } {
	if (maxBytes <= 0) return { text: "", bytes: 0 };
	let bytes = 0;
	let result = "";
	for (let index = text.length; index > 0; ) {
		const last = charCodeAt(text, index - 1);
		const width =
			last >= 0xdc00 &&
			last <= 0xdfff &&
			index > 1 &&
			charCodeAt(text, index - 2) >= 0xd800 &&
			charCodeAt(text, index - 2) <= 0xdbff
				? 2
				: 1;
		const char = sliceString(text, index - width, index);
		const charBytes = bufferByteLength(char, "utf8");
		if (bytes + charBytes > maxBytes) break;
		result = `${char}${result}`;
		bytes += charBytes;
		index -= width;
	}
	return { text: result, bytes };
}
