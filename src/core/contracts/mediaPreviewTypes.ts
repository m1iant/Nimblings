export type MediaPreviewKind = "image" | "audio" | "video" | "pdf";

export type MediaPreviewDescriptor = {
	readonly kind: MediaPreviewKind;
	readonly mime: string;
};

/**
 * Passive media preview cap for raster images (decoded into GPU/CPU bitmap memory).
 * Audio, video, and PDF stream directly via HTTP Range URLs with no Blob size cap.
 */
export const MEDIA_PREVIEW_IMAGE_MAX_BYTES = 50 * 1024 * 1024;

/**
 * Active web/script extensions that MUST NEVER be eligible for inline passive media delivery,
 * even if a caller declares a passive MIME type alongside them.
 */
const ACTIVE_WEB_EXTENSIONS = new Set([
	"html",
	"htm",
	"xhtml",
	"xht",
	"svg",
	"svgz",
	"xml",
	"xsl",
	"xslt",
	"js",
	"mjs",
	"cjs",
	"css",
	"wasm",
	"swf",
	"mht",
	"mhtml",
]);

/**
 * Single source of truth for passive inline-streamable media formats shared by:
 * - Workspace Explorer `POST /workspace/explorer/media-token` & `GET ?preview=1&token=`
 * - Session Artifact `GET/HEAD /sessions/:sid/artifacts/:aid/content?inline=1`
 * - WebUI `filePreview.ts`
 *
 * Security invariant: NEVER add active web content (`html`, `htm`, `svg`, `xml`, `js`, `css`) here.
 */
export const MEDIA_PREVIEW_BY_EXTENSION: Readonly<Record<string, MediaPreviewDescriptor>> = {
	// Raster images
	png: { kind: "image", mime: "image/png" },
	jpg: { kind: "image", mime: "image/jpeg" },
	jpeg: { kind: "image", mime: "image/jpeg" },
	gif: { kind: "image", mime: "image/gif" },
	webp: { kind: "image", mime: "image/webp" },
	avif: { kind: "image", mime: "image/avif" },
	ico: { kind: "image", mime: "image/x-icon" },
	bmp: { kind: "image", mime: "image/bmp" },
	// Audio
	mp3: { kind: "audio", mime: "audio/mpeg" },
	wav: { kind: "audio", mime: "audio/wav" },
	ogg: { kind: "audio", mime: "audio/ogg" },
	oga: { kind: "audio", mime: "audio/ogg" },
	m4a: { kind: "audio", mime: "audio/mp4" },
	flac: { kind: "audio", mime: "audio/flac" },
	aac: { kind: "audio", mime: "audio/aac" },
	opus: { kind: "audio", mime: "audio/opus" },
	weba: { kind: "audio", mime: "audio/webm" },
	// Video
	mp4: { kind: "video", mime: "video/mp4" },
	m4v: { kind: "video", mime: "video/mp4" },
	webm: { kind: "video", mime: "video/webm" },
	mov: { kind: "video", mime: "video/quicktime" },
	ogv: { kind: "video", mime: "video/ogg" },
	mkv: { kind: "video", mime: "video/x-matroska" },
	// Documents (passive browser-rendered PDF)
	pdf: { kind: "pdf", mime: "application/pdf" },
};

/** Dot-prefixed extension -> MIME map for Node HTTP file serving. */
export const MEDIA_PREVIEW_EXTENSION_MIMES: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries(MEDIA_PREVIEW_BY_EXTENSION).map(([ext, desc]) => [`.${ext}`, desc.mime]),
);

const MEDIA_PREVIEW_BY_MIME: Readonly<Record<string, MediaPreviewDescriptor>> = {
	"image/png": { kind: "image", mime: "image/png" },
	"image/jpeg": { kind: "image", mime: "image/jpeg" },
	"image/jpg": { kind: "image", mime: "image/jpeg" },
	"image/gif": { kind: "image", mime: "image/gif" },
	"image/webp": { kind: "image", mime: "image/webp" },
	"image/avif": { kind: "image", mime: "image/avif" },
	"image/x-icon": { kind: "image", mime: "image/x-icon" },
	"image/vnd.microsoft.icon": { kind: "image", mime: "image/x-icon" },
	"image/bmp": { kind: "image", mime: "image/bmp" },
	"audio/mpeg": { kind: "audio", mime: "audio/mpeg" },
	"audio/mp3": { kind: "audio", mime: "audio/mpeg" },
	"audio/wav": { kind: "audio", mime: "audio/wav" },
	"audio/wave": { kind: "audio", mime: "audio/wav" },
	"audio/x-wav": { kind: "audio", mime: "audio/wav" },
	"audio/ogg": { kind: "audio", mime: "audio/ogg" },
	"application/ogg": { kind: "audio", mime: "audio/ogg" },
	"audio/mp4": { kind: "audio", mime: "audio/mp4" },
	"audio/x-m4a": { kind: "audio", mime: "audio/mp4" },
	"audio/flac": { kind: "audio", mime: "audio/flac" },
	"audio/x-flac": { kind: "audio", mime: "audio/flac" },
	"audio/aac": { kind: "audio", mime: "audio/aac" },
	"audio/x-aac": { kind: "audio", mime: "audio/aac" },
	"audio/opus": { kind: "audio", mime: "audio/opus" },
	"audio/webm": { kind: "audio", mime: "audio/webm" },
	"video/mp4": { kind: "video", mime: "video/mp4" },
	"video/x-m4v": { kind: "video", mime: "video/mp4" },
	"video/webm": { kind: "video", mime: "video/webm" },
	"video/quicktime": { kind: "video", mime: "video/quicktime" },
	"video/ogg": { kind: "video", mime: "video/ogg" },
	"video/x-matroska": { kind: "video", mime: "video/x-matroska" },
	"video/matroska": { kind: "video", mime: "video/x-matroska" },
	"application/pdf": { kind: "pdf", mime: "application/pdf" },
};

/**
 * Explicit compatible declared-MIME sets for each canonical MIME.
 * Prevents cross-container mismatches (e.g. `.mp4` with `video/webm`) while
 * allowing legitimate container aliases (e.g. `.ogv` with `application/ogg`,
 * `.opus` with `audio/ogg`, `.m4a` with `video/mp4` / `audio/x-m4a`).
 */
const COMPATIBLE_DECLARED_MIMES: Readonly<Record<string, ReadonlySet<string>>> = {
	"image/png": new Set(["image/png"]),
	"image/jpeg": new Set(["image/jpeg", "image/jpg"]),
	"image/gif": new Set(["image/gif"]),
	"image/webp": new Set(["image/webp"]),
	"image/avif": new Set(["image/avif"]),
	"image/x-icon": new Set(["image/x-icon", "image/vnd.microsoft.icon"]),
	"image/bmp": new Set(["image/bmp", "image/x-ms-bmp"]),
	"audio/mpeg": new Set(["audio/mpeg", "audio/mp3"]),
	"audio/wav": new Set(["audio/wav", "audio/wave", "audio/x-wav"]),
	"audio/ogg": new Set(["audio/ogg", "application/ogg", "audio/opus"]),
	"audio/mp4": new Set(["audio/mp4", "audio/x-m4a", "video/mp4"]),
	"audio/flac": new Set(["audio/flac", "audio/x-flac"]),
	"audio/aac": new Set(["audio/aac", "audio/x-aac", "audio/mp4"]),
	"audio/opus": new Set(["audio/opus", "audio/ogg", "application/ogg"]),
	"audio/webm": new Set(["audio/webm", "video/webm"]),
	"video/mp4": new Set(["video/mp4", "video/x-m4v"]),
	"video/webm": new Set(["video/webm"]),
	"video/quicktime": new Set(["video/quicktime", "video/mp4"]),
	"video/ogg": new Set(["video/ogg", "application/ogg"]),
	"video/x-matroska": new Set(["video/x-matroska", "video/matroska", "video/webm"]),
	"application/pdf": new Set(["application/pdf"]),
};

export function normalizeMediaBaseMime(raw: string | undefined): string {
	return (raw ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function extractMediaExtension(pathOrName: string): string {
	const name = pathOrName.split("/").at(-1) ?? "";
	const dot = name.lastIndexOf(".");
	if (dot <= 0 || dot === name.length - 1) return "";
	return name.slice(dot + 1).toLowerCase();
}

export function lookupMediaPreviewByExtension(extension: string): MediaPreviewDescriptor | undefined {
	const key = extension.replace(/^\./, "").toLowerCase();
	return Object.hasOwn(MEDIA_PREVIEW_BY_EXTENSION, key) ? MEDIA_PREVIEW_BY_EXTENSION[key] : undefined;
}

export function lookupMediaPreviewByMime(rawMime: string | undefined): MediaPreviewDescriptor | undefined {
	const key = normalizeMediaBaseMime(rawMime);
	return Object.hasOwn(MEDIA_PREVIEW_BY_MIME, key) ? MEDIA_PREVIEW_BY_MIME[key] : undefined;
}

/**
 * Strict server-side resolver for inline media streaming:
 * - Never allows active web extensions (html, htm, svg, xml, js, css, etc.).
 * - If the filename has a recognized passive media extension AND a non-generic declared MIME,
 *   the declared MIME must belong to that descriptor's explicit compatible MIME set.
 * - If the filename has no recognized media extension (e.g. generic `artifact.bin`),
 *   a recognized passive declared MIME is accepted only when the extension is NOT an active web type.
 */
export function resolveStrictMediaPreview(
	filename: string,
	declaredMime?: string,
): MediaPreviewDescriptor | undefined {
	const ext = extractMediaExtension(filename);
	if (ext && ACTIVE_WEB_EXTENSIONS.has(ext)) return undefined;
	const byExt = lookupMediaPreviewByExtension(ext);
	const baseMime = normalizeMediaBaseMime(declaredMime);
	if (byExt) {
		if (!baseMime || baseMime === "application/octet-stream") return byExt;
		const compatible = COMPATIBLE_DECLARED_MIMES[byExt.mime];
		if (!compatible || !compatible.has(baseMime)) return undefined;
		return byExt;
	}
	if (!baseMime || baseMime === "application/octet-stream") return undefined;
	return lookupMediaPreviewByMime(baseMime);
}

/**
 * Frontend classification helper mirroring the strict server policy.
 */
export function classifyMediaPreviewForUi(
	filename: string,
	declaredMime?: string,
): MediaPreviewDescriptor | undefined {
	return resolveStrictMediaPreview(filename, declaredMime);
}
