import type { MediaPreviewDescriptor } from "../../core";

export const MEDIA_SIGNATURE_PROBE_BYTES = 1024;

function ascii(bytes: Uint8Array, offset: number, length: number): string {
	if (offset < 0 || offset + length > bytes.byteLength) return "";
	let out = "";
	for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]!);
	return out;
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
	if (bytes.byteLength < prefix.length) return false;
	for (let i = 0; i < prefix.length; i++) {
		if (bytes[i] !== prefix[i]) return false;
	}
	return true;
}

function hasAscii(bytes: Uint8Array, text: string, offset = 0): boolean {
	if (offset + text.length > bytes.byteLength) return false;
	for (let i = 0; i < text.length; i++) {
		if (bytes[offset + i] !== text.charCodeAt(i)) return false;
	}
	return true;
}

function containsAsciiToken(bytes: Uint8Array, token: string): boolean {
	if (token.length === 0 || bytes.byteLength < token.length) return false;
	const end = bytes.byteLength - token.length;
	for (let i = 0; i <= end; i++) {
		let matched = true;
		for (let j = 0; j < token.length; j++) {
			if (bytes[i + j] !== token.charCodeAt(j)) {
				matched = false;
				break;
			}
		}
		if (matched) return true;
	}
	return false;
}

function readFtypBrands(bytes: Uint8Array): Set<string> | undefined {
	if (bytes.byteLength < 12 || !hasAscii(bytes, "ftyp", 4)) return undefined;
	const boxSize =
		((bytes[0]! << 24) >>> 0) +
		(bytes[1]! << 16) +
		(bytes[2]! << 8) +
		bytes[3]!;
	const limit = boxSize >= 12 && boxSize <= bytes.byteLength ? boxSize : bytes.byteLength;
	const brands = new Set<string>();
	brands.add(ascii(bytes, 8, 4));
	for (let offset = 16; offset + 4 <= limit; offset += 4) {
		brands.add(ascii(bytes, offset, 4));
	}
	return brands;
}

const MP4_BRANDS = new Set([
	"isom",
	"iso2",
	"iso3",
	"iso4",
	"iso5",
	"iso6",
	"mp41",
	"mp42",
	"avc1",
	"av01",
	"hev1",
	"hvc1",
	"M4V ",
	"M4A ",
	"M4B ",
	"M4P ",
	"mp71",
	"dash",
	"msnv",
	"3gp4",
	"3gp5",
	"3gp6",
	"f4v ",
]);

const QUICKTIME_BRANDS = new Set(["qt  ", ...MP4_BRANDS]);

function hasAnyBrand(brands: Set<string> | undefined, allowed: ReadonlySet<string>): boolean {
	if (!brands) return false;
	for (const brand of brands) {
		if (allowed.has(brand)) return true;
	}
	return false;
}

function hasPdfMagic(bytes: Uint8Array): boolean {
	let start = 0;
	if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
		start = 3;
	}
	return (
		start + 8 <= bytes.byteLength &&
		hasAscii(bytes, "%PDF-", start) &&
		bytes[start + 5]! >= 0x31 &&
		bytes[start + 5]! <= 0x32 &&
		bytes[start + 6] === 0x2e &&
		bytes[start + 7]! >= 0x30 &&
		bytes[start + 7]! <= 0x39
	);
}

function hasEbmlMagic(bytes: Uint8Array): boolean {
	return hasPrefix(bytes, [0x1a, 0x45, 0xdf, 0xa3]);
}

function hasMp3Sync(bytes: Uint8Array): boolean {
	if (hasAscii(bytes, "ID3", 0)) return bytes.byteLength >= 10;
	return bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
}

function hasAacAdtsSync(bytes: Uint8Array): boolean {
	return bytes.byteLength >= 4 && bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0;
}

/**
 * Validates that the leading bytes of a file plausibly match the canonical passive
 * media MIME type before issuing a streaming URL or serving inline media.
 */
export function matchesMediaSignature(bytes: Uint8Array, descriptor: MediaPreviewDescriptor): boolean {
	if (bytes.byteLength === 0) return false;
	switch (descriptor.mime) {
		case "application/pdf":
			return hasPdfMagic(bytes);
		case "image/png":
			return hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		case "image/jpeg":
			return hasPrefix(bytes, [0xff, 0xd8, 0xff]);
		case "image/gif":
			return hasAscii(bytes, "GIF87a", 0) || hasAscii(bytes, "GIF89a", 0);
		case "image/webp":
			return hasAscii(bytes, "RIFF", 0) && hasAscii(bytes, "WEBP", 8);
		case "image/avif": {
			const brands = readFtypBrands(bytes);
			return Boolean(brands && (brands.has("avif") || brands.has("avis")));
		}
		case "image/bmp":
			return hasAscii(bytes, "BM", 0);
		case "image/x-icon":
			return hasPrefix(bytes, [0x00, 0x00, 0x01, 0x00]) || hasPrefix(bytes, [0x00, 0x00, 0x02, 0x00]);
		case "audio/wav":
			return (hasAscii(bytes, "RIFF", 0) || hasAscii(bytes, "RF64", 0)) && hasAscii(bytes, "WAVE", 8);
		case "audio/flac":
			return hasAscii(bytes, "fLaC", 0);
		case "audio/ogg":
		case "audio/opus":
		case "video/ogg":
			return hasAscii(bytes, "OggS", 0);
		case "audio/mpeg":
			return hasMp3Sync(bytes);
		case "audio/aac":
			return hasAacAdtsSync(bytes) || hasAnyBrand(readFtypBrands(bytes), MP4_BRANDS);
		case "audio/mp4":
		case "video/mp4":
			return hasAnyBrand(readFtypBrands(bytes), MP4_BRANDS);
		case "video/quicktime":
			return (
				hasAnyBrand(readFtypBrands(bytes), QUICKTIME_BRANDS) ||
				(bytes.byteLength >= 8 &&
					(hasAscii(bytes, "moov", 4) ||
						hasAscii(bytes, "wide", 4) ||
						hasAscii(bytes, "mdat", 4) ||
						hasAscii(bytes, "free", 4)))
			);
		case "audio/webm":
		case "video/webm":
			return hasEbmlMagic(bytes) && containsAsciiToken(bytes, "webm");
		case "video/x-matroska":
			return (
				hasEbmlMagic(bytes) &&
				(containsAsciiToken(bytes, "matroska") || containsAsciiToken(bytes, "webm"))
			);
		default:
			return false;
	}
}
