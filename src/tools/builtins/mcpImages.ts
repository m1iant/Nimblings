import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
import {
	CONVERSATION_INPUT_LIMITS,
	type JsonValue,
	type ModelToolResultImagePart,
} from "../../core";
import { inspectInputImage } from "../../core";
import type { ToolExecutionContext } from "../types";

export function isMcpImage(role: string): boolean {
	// A resource's MIME describes its target, not an inline MCP ImageContent.
	// The transport's normalized role retains the original content-block kind.
	return role === "mcp.tool.result.image";
}

export function decodeMcpImage(value: JsonValue, mime?: string) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value.type !== "image" ||
		typeof value.data !== "string"
	)
		throw new Error("MCP image requires an encoded image content block.");
	const data = value.data;
	// Check encoded length before allocating decoded bytes; Buffer's decoder alone is permissive.
	if (
		!data.length ||
		data.length > 4 * Math.ceil(CONVERSATION_INPUT_LIMITS.maxImageBytes / 3) ||
		data.length % 4 !== 0 ||
		!/^[A-Za-z0-9+/]*={0,2}$/.test(data)
	)
		throw new Error("MCP image has invalid or oversized base64 data.");
	const bytes = Buffer.from(data, "base64");
	if (bytes.toString("base64") !== data)
		throw new Error("MCP image has nonnormalized base64 data.");
	const image = inspectToolImageBytes(bytes);
	if (
		(mime && mime.toLowerCase() !== image.mime) ||
		(value.mimeType !== undefined && value.mimeType !== image.mime)
	)
		throw new Error("MCP image MIME does not match its bytes.");
	return image;
}

export type InspectedToolImage = ReturnType<typeof inspectToolImageBytes>;

/** Checks real PNG/JPEG/WebP bytes, dimensions and PNG pixel data; throws a reason the caller can show. */
export function inspectToolImageBytes(bytes: Buffer) {
	const image = inspectInputImage(bytes);
	if (image.mime === "image/png")
		validatePngScanlines(bytes, image.width, image.height);
	else if (image.mime === "image/jpeg") validateJpegStructure(bytes);
	else validateWebpBitstreams(bytes);
	if (image.mime !== "image/png") decodePixels(bytes, image);
	return {
		bytes,
		...image,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
}

const requirePackage = createRequire(import.meta.url);

/**
 * Decodes JPEG/WebP once to prove the pixel data is whole; the decoded pixels are
 * discarded and the original bytes are what gets stored. inspectInputImage has
 * already bounded the size (8192 per side, 32 million pixels) before this runs.
 */
function decodePixels(bytes: Buffer, image: { mime: string; width: number; height: number }): void {
	let decoded: { width: number; height: number };
	try {
		decoded = image.mime === "image/jpeg"
			? (requirePackage("jpeg-js") as typeof import("jpeg-js")).decode(bytes, {
					useTArray: true,
					tolerantDecoding: false,
					maxResolutionInMP: CONVERSATION_INPUT_LIMITS.maxImagePixels / 1_000_000,
					maxMemoryUsageInMB: 512,
				})
			: (requirePackage("@cwasm/webp") as typeof import("@cwasm/webp")).decode(bytes);
	} catch (error) {
		const detail = error instanceof Error && error.message ? ` (${error.message.replace(/\.$/, "")})` : "";
		throw new Error(`${image.mime === "image/jpeg" ? "JPEG" : "WebP"} pixel data could not be decoded${detail}.`);
	}
	if (decoded.width !== image.width || decoded.height !== image.height)
		throw new Error("Decoded image size does not match its header.");
}

/**
 * JPEG structure without a decoder: tables before the first scan, a scan header
 * that names frame components, entropy-coded data after every scan header, and
 * EOI as the last marker. It names the broken part; decodePixels then catches
 * damaged scan data that keeps this shape.
 */
function validateJpegStructure(bytes: Buffer): void {
	let offset = 2;
	let frameComponents: Set<number> | undefined;
	let arithmetic = false;
	let quantization = false;
	let huffman = false;
	let scans = 0;
	while (offset + 2 <= bytes.length) {
		if (bytes[offset] !== 0xff) throw new Error("JPEG has data outside a segment.");
		while (bytes[offset] === 0xff) offset++;
		const marker = bytes[offset++] ?? 0;
		if (marker === 0xd9) {
			if (offset !== bytes.length) throw new Error("JPEG has data after its end marker.");
			if (!scans) throw new Error("JPEG has no image scan.");
			return;
		}
		if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
		if (offset + 2 > bytes.length) throw new Error("JPEG segment is truncated.");
		const length = bytes.readUInt16BE(offset);
		if (length < 2 || offset + length > bytes.length) throw new Error("JPEG segment is truncated.");
		if (marker === 0xdb) quantization = true;
		else if (marker === 0xc4) huffman = true;
		else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
			frameComponents = new Set();
			for (let index = 0; index < (bytes[offset + 7] ?? 0); index++)
				frameComponents.add(bytes[offset + 8 + index * 3] ?? -1);
			arithmetic = marker >= 0xc9;
		} else if (marker === 0xda) {
			const count = bytes[offset + 2] ?? 0;
			if (!frameComponents || count < 1 || count > 4 || length !== 6 + 2 * count)
				throw new Error("JPEG scan header is invalid.");
			for (let index = 0; index < count; index++)
				if (!frameComponents.has(bytes[offset + 3 + index * 2] ?? -1))
					throw new Error("JPEG scan names a component the frame does not have.");
			if (!quantization || (!huffman && !arithmetic))
				throw new Error("JPEG is missing its quantization or Huffman tables.");
			// Entropy-coded data runs to the next marker other than a stuffed 0xFF00 or a restart marker.
			let end = offset + length;
			while (end + 1 < bytes.length && !(bytes[end] === 0xff && bytes[end + 1] !== 0x00 &&
				!((bytes[end + 1] ?? 0) >= 0xd0 && (bytes[end + 1] ?? 0) <= 0xd7))) end++;
			if (end === offset + length) throw new Error("JPEG scan has no image data.");
			scans++;
			offset = end;
			continue;
		}
		offset += length;
	}
	throw new Error("JPEG end marker is missing.");
}

/**
 * WebP bitstream headers, checked before decoding so the error names the part: every chunk fits the RIFF size,
 * a lossy VP8 frame is a shown key frame whose first partition fits the chunk,
 * and a lossless VP8L frame has data after its 5-byte header.
 */
function validateWebpBitstreams(bytes: Buffer): void {
	let offset = 12;
	let frames = 0;
	while (offset < bytes.length) {
		if (offset + 8 > bytes.length) throw new Error("WebP chunk header is truncated.");
		const kind = bytes.toString("ascii", offset, offset + 4);
		const length = bytes.readUInt32LE(offset + 4);
		const start = offset + 8;
		const next = start + length + (length % 2);
		if (start + length > bytes.length || next > bytes.length) throw new Error("WebP chunk is truncated.");
		if (kind === "VP8 ") {
			const tag = bytes.readUIntLE(start, 3);
			if ((tag & 1) !== 0 || ((tag >> 1) & 7) > 3 || !((tag >> 4) & 1))
				throw new Error("WebP lossy frame is not a shown key frame.");
			if (length < 10 + (tag >>> 5)) throw new Error("WebP lossy frame data is shorter than its header says.");
			frames++;
		} else if (kind === "VP8L") {
			if (length <= 5) throw new Error("WebP lossless frame has no image data.");
			frames++;
		}
		offset = next;
	}
	if (frames !== 1) throw new Error("WebP must contain exactly one image frame.");
}

/** Validate PNG compression and complete scanlines without changing the observed pixels. */
function validatePngScanlines(
	bytes: Buffer,
	width: number,
	height: number,
): void {
	const depth = bytes[24] ?? 0;
	const channels =
		({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[
			bytes[25] ?? -1
		] ?? 0;
	const passes =
		bytes[28] === 1
			? [
					[0, 0, 8, 8],
					[4, 0, 8, 8],
					[0, 4, 4, 8],
					[2, 0, 4, 4],
					[0, 2, 2, 4],
					[1, 0, 2, 2],
					[0, 1, 1, 2],
				]
			: [[0, 0, 1, 1]];
	const rows: { count: number; size: number }[] = [];
	for (const [x = 0, y = 0, dx = 1, dy = 1] of passes) {
		const passWidth = Math.max(0, Math.ceil((width - x) / dx));
		const passHeight = Math.max(0, Math.ceil((height - y) / dy));
		if (passWidth && passHeight)
			rows.push({
				count: passHeight,
				size: Math.ceil((passWidth * channels * depth) / 8) + 1,
			});
	}
	const expected = rows.reduce((sum, row) => sum + row.count * row.size, 0);
	const compressed: Buffer[] = [];
	for (let offset = 8; offset + 12 <= bytes.length; ) {
		const length = bytes.readUInt32BE(offset);
		if (bytes.toString("ascii", offset + 4, offset + 8) === "IDAT")
			compressed.push(bytes.subarray(offset + 8, offset + 8 + length));
		offset += length + 12;
	}
	const decoded = inflateSync(Buffer.concat(compressed), {
		maxOutputLength: expected + 1,
	});
	if (decoded.length !== expected)
		throw new Error("PNG image data is incomplete.");
	let offset = 0;
	for (const row of rows)
		for (let index = 0; index < row.count; index++) {
			if ((decoded[offset] ?? 5) > 4)
				throw new Error("PNG image has invalid scanline filtering.");
			offset += row.size;
		}
}

export function persistMcpImage(
	decoded: InspectedToolImage,
	context: ToolExecutionContext,
	partOrdinal: number,
): Promise<ModelToolResultImagePart> {
	return persistToolResultImage(decoded, context, partOrdinal, "mcp.tool.result.image");
}

/**
 * Stores the observed bytes as this invocation's own immutable Artifact, so a
 * later change to any source file never changes what the result showed.
 */
export async function persistToolResultImage(
	decoded: InspectedToolImage,
	context: ToolExecutionContext,
	partOrdinal: number,
	role: "mcp.tool.result.image" | "tool.image.read.snapshot",
): Promise<ModelToolResultImagePart> {
	if (!context.writeArtifact)
		throw new Error("Tool image Artifact persistence is unavailable.");
	const artifactId = await context.writeArtifact({
		role,
		value: null,
		bytes: decoded.bytes,
		mime: decoded.mime,
		storage_preference: "file",
	});
	if (!artifactId)
		throw new Error("Tool image Artifact persistence returned no locator.");
	return {
		type: "image",
		artifact_id: artifactId,
		sha256: decoded.sha256,
		mime: decoded.mime,
		width: decoded.width,
		height: decoded.height,
		size_bytes: decoded.bytes.byteLength,
		detail: "auto",
		source_tool_invocation_id: context.tool_invocation_id,
		part_ordinal: partOrdinal,
	};
}
