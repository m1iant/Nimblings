export type AttachmentSource = "user" | "generated";
export type AttachmentMetadata = {
	artifact_id: string;
	filename?: string;
	mime: string;
	size_bytes: number;
	sha256: string;
};
export type AttachmentRetentionPolicy = {
	large_file_threshold_bytes: number;
	large_file_ttl_ms: number;
};
export const DEFAULT_ATTACHMENT_RETENTION = {
	large_file_threshold_bytes: 50 * 1024 * 1024,
	large_file_ttl_ms: 7 * 24 * 60 * 60 * 1000,
} as const;

const encoder = new TextEncoder();
function basename(value: unknown): string {
	if (typeof value !== "string") return "";
	const name = value.split(/[\\/]/).pop()!
		.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/gu, "").trim();
	return name === "." || name === ".." ? "" : name;
}

export function sanitizeAttachmentFilename(value: unknown, fallback = "attachment.bin"): string {
	const name = basename(value) || basename(fallback) || "attachment.bin";
	if (encoder.encode(name).length <= 255) return name;
	const dot = name.lastIndexOf(".");
	const suffix = dot > 0 ? name.slice(dot) : "";
	const extension = encoder.encode(suffix).length <= 251 ? suffix : "";
	let remaining = 255 - encoder.encode(extension).length;
	let prefix = "";
	for (const char of name.slice(0, name.length - extension.length)) {
		remaining -= encoder.encode(char).length;
		if (remaining < 0) break;
		prefix += char;
	}
	return basename(prefix + extension) || "attachment.bin";
}

export function quoteAttachmentLabelValue(value: string): string {
	return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029").replaceAll("[", "\\u005b").replaceAll("]", "\\u005d");
}

export function normalizeAttachmentMime(value: unknown): string {
	const mime = typeof value === "string" ? value.split(";", 1)[0]!.trim().toLowerCase() : "";
	return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(mime)
		? mime : "application/octet-stream";
}

export function attachmentDisplayName(input: Pick<AttachmentMetadata, "filename" | "mime" | "artifact_id"> & { artifact_kind?: string }): string {
	const kind = input.artifact_kind;
	const prefix = kind === "tool.image.generated" ? "generated" : kind === "mcp.tool.result.image" ? "mcp" : "image";
	const extension = new Map([["image/jpeg", "jpg"], ["image/webp", "webp"], ["image/png", "png"]]).get(input.mime);
	const id = input.artifact_id.replace(/^artifact_/, "").slice(0, 12);
	const fallback = extension ? `${prefix}-${id}.${extension}` : `attachment-${id}.bin`;
	return sanitizeAttachmentFilename(input.filename ?? (kind?.startsWith("run.output/") ? kind.slice(11) : undefined), fallback);
}

export function isLargeAttachment(size: number, policy: AttachmentRetentionPolicy = DEFAULT_ATTACHMENT_RETENTION): boolean {
	return size >= policy.large_file_threshold_bytes;
}
