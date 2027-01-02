import {
	classifyMediaPreviewForUi,
	lookupMediaPreviewByExtension,
	MEDIA_PREVIEW_IMAGE_MAX_BYTES,
	normalizeMediaBaseMime,
} from "../../core";
import type { SessionAttachmentItemDTO } from "../../server";
import { workspaceFileExtension, workspaceFileLanguage, workspaceFileRawUrl } from "../components/markdownWorkspaceFileReferences";
import {
	explorerFileUrl,
	explorerHeaders,
	notifyAuthRequiredIfUnauthorized,
	requestExplorerMediaToken,
} from "./explorerClient";
import { attachmentInlineUrl } from "./sessionAttachmentClient";

export const textLimit = 2 * 1024 * 1024;
export const imageLimit = MEDIA_PREVIEW_IMAGE_MAX_BYTES;

export type Preview = (
	| { status: "loading" }
	| { status: "error"; title: string; message: string }
	| { status: "binary"; sizeBytes: number; contentType: string; reason: string; isImage: boolean; imageUrl?: string }
	| { status: "media"; kind: "pdf" | "audio" | "video"; url: string; sizeBytes: number; contentType: string; expiresAt?: string }
	| { status: "text"; content: string; sizeBytes: number; contentType: string; truncated?: boolean; firstLine?: number; longLine?: boolean }
) & { version?: string };

export function revokePreviewUrl(preview: Preview | undefined): void {
	if (!preview) return;
	if (preview.status === "binary" && preview.imageUrl?.startsWith("blob:")) {
		URL.revokeObjectURL(preview.imageUrl);
	} else if (preview.status === "media" && preview.url.startsWith("blob:")) {
		URL.revokeObjectURL(preview.url);
	}
}

export function hasLongLine(content: string) {
	let length = 0;
	for (let i = content.startsWith("\uFEFF") ? 1 : 0; i < content.length; i++) {
		if (content[i] === "\n" || content[i] === "\r") length = 0;
		else if (++length > 20_000) return true;
	}
	return false;
}

export function previewMode(content: string, sizeBytes: number, truncated = false) {
	if (truncated || sizeBytes > textLimit) return "large-text";
	let lines = 1;
	let length = 0;
	let light = sizeBytes > 300 * 1024;
	for (let i = 0; i < content.length; i++) {
		if (content[i] === "\n") {
			lines++;
			length = 0;
		} else length++;
		if (lines > 20_000 || length > 20_000) return "large-text";
		if (lines > 5_000 || length > 10_000) light = true;
	}
	return light ? "lightweight" : "normal";
}

function hasPdfSignature(bytes: Uint8Array): boolean {
	let start = 0;
	if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
	return (
		start + 8 <= bytes.byteLength &&
		bytes[start] === 0x25 &&
		bytes[start + 1] === 0x50 &&
		bytes[start + 2] === 0x44 &&
		bytes[start + 3] === 0x46 &&
		bytes[start + 4] === 0x2d &&
		bytes[start + 5]! >= 0x31 &&
		bytes[start + 5]! <= 0x32 &&
		bytes[start + 6] === 0x2e &&
		bytes[start + 7]! >= 0x30 &&
		bytes[start + 7]! <= 0x39
	);
}

async function readBoundedChunks(
	body: ReadableStream<Uint8Array> | null,
	limit: number,
): Promise<{ chunks: Uint8Array<ArrayBuffer>[]; received: number; exceeded: boolean }> {
	const reader = body?.getReader();
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let received = 0;
	let exceeded = false;
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		const remaining = limit - received;
		if (remaining > 0) chunks.push(value.slice(0, remaining));
		received += value.length;
		if (received > limit) {
			exceeded = true;
			await reader.cancel();
			break;
		}
	}
	return { chunks, received, exceeded };
}

function mergeBytes(chunks: readonly Uint8Array[], length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

// For a hit beyond the preview, discard bytes up to its line and keep at most one preview's worth.
async function seekLine(url: string, signal: AbortSignal, first: Uint8Array, line: number) {
	let remaining = line - 1;
	for (const byte of first) if (byte === 10) remaining--;
	if (remaining < 0 || (remaining === 0 && first.at(-1) !== 10)) return;
	const response = await fetch(url, { signal, headers: { ...explorerHeaders, Range: `bytes=${first.length}-` } });
	notifyAuthRequiredIfUnauthorized(response.status);
	if (response.status !== 206 || !response.body) {
		await response.body?.cancel();
		return;
	}
	const reader = response.body.getReader();
	const excerpt = new Uint8Array(textLimit);
	let length = 0;
	try {
		while (length < textLimit) {
			const { done, value } = await reader.read();
			if (done) break;
			let start = 0;
			while (remaining && start < value.length) if (value[start++] === 10) remaining--;
			const part = value.subarray(start, start + textLimit - length);
			excerpt.set(part, length);
			length += part.length;
		}
	} finally {
		await reader.cancel();
	}
	if (length) return excerpt.subarray(0, length);
}

function unsupportedReason(kind: "image" | "audio" | "video" | "pdf"): string {
	if (kind === "pdf") return "PDF preview unavailable. Download this file to open it.";
	if (kind === "image") return "Image preview unavailable.";
	return "Download this file to open it.";
}

async function loadExplorerMediaPreview(
	path: string,
	descriptor: { kind: "image" | "audio" | "video" | "pdf"; mime: string },
	signal: AbortSignal,
): Promise<Preview> {
	const result = await requestExplorerMediaToken(path, signal);
	if (result.ok) {
		const { url, kind, mime, size_bytes, version, expires_at } = result.data;
		if (kind === "image") {
			return {
				status: "binary",
				version,
				contentType: mime,
				sizeBytes: size_bytes,
				reason: "Image preview",
				isImage: true,
				imageUrl: url,
			};
		}
		return {
			status: "media",
			kind,
			url,
			sizeBytes: size_bytes,
			contentType: mime,
			version,
			expiresAt: expires_at,
		};
	}
	if (result.status === 413) {
		return {
			status: "binary",
			contentType: descriptor.mime,
			sizeBytes: result.size_bytes ?? Number.NaN,
			version: result.version,
			reason: "Image exceeds the 50 MiB preview limit.",
			isImage: false,
		};
	}
	if (result.status === 415) {
		return {
			status: "binary",
			contentType: descriptor.mime,
			sizeBytes: result.size_bytes ?? Number.NaN,
			version: result.version,
			reason: unsupportedReason(descriptor.kind),
			isImage: false,
		};
	}
	return {
		status: "error",
		title: result.status === 404 ? "File not found" : result.status === 403 ? "Access restricted" : "Could not open file",
		message: `${path} (HTTP ${result.status})`,
	};
}

async function loadReferenceMediaPreview(
	path: string,
	descriptor: { kind: "image" | "audio" | "video" | "pdf"; mime: string },
	signal: AbortSignal,
): Promise<Preview> {
	const url = workspaceFileRawUrl(path);
	const response = await fetch(url, {
		method: descriptor.kind === "pdf" ? "GET" : "HEAD",
		headers: descriptor.kind === "pdf" ? { Range: "bytes=0-1023" } : undefined,
		signal,
	});
	const contentType = response.headers.get("content-type") ?? descriptor.mime;
	const range = response.headers.get("content-range");
	if (response.status === 416 && range === "bytes */0") {
		return { status: "binary", contentType, sizeBytes: 0, reason: unsupportedReason(descriptor.kind), isImage: false };
	}
	if (!response.ok) {
		notifyAuthRequiredIfUnauthorized(response.status);
		return {
			status: "error",
			title: response.status === 404 ? "File not found" : response.status === 403 ? "Access restricted" : "Could not open file",
			message: `${path} (HTTP ${response.status})`,
		};
	}
	const sizeBytes = Number(range?.match(/\/(\d+)$/)?.[1] ?? response.headers.get("content-length"));
	if (sizeBytes === 0) {
		await response.body?.cancel();
		return { status: "binary", contentType, sizeBytes: 0, reason: unsupportedReason(descriptor.kind), isImage: false };
	}
	if (descriptor.kind === "image") {
		await response.body?.cancel();
		if (Number.isFinite(sizeBytes) && sizeBytes > imageLimit) {
			return { status: "binary", contentType, sizeBytes, reason: "Image exceeds the 50 MiB preview limit.", isImage: false };
		}
		return { status: "binary", contentType: descriptor.mime, sizeBytes, reason: "Image preview", isImage: true, imageUrl: url };
	}
	if (descriptor.kind === "pdf") {
		const { chunks, received } = await readBoundedChunks(response.body, 1024);
		const probe = mergeBytes(chunks, Math.min(received, 1024));
		if (!hasPdfSignature(probe)) {
			return { status: "binary", contentType, sizeBytes, reason: unsupportedReason("pdf"), isImage: false };
		}
	} else {
		await response.body?.cancel();
	}
	return { status: "media", kind: descriptor.kind, url, sizeBytes, contentType: descriptor.mime };
}

export async function loadPreview(path: string, explorer: boolean, signal: AbortSignal, line?: number): Promise<Preview> {
	const ext = workspaceFileExtension(path);
	const mediaDescriptor = !line ? lookupMediaPreviewByExtension(ext) : undefined;
	if (mediaDescriptor) {
		return explorer
			? loadExplorerMediaPreview(path, mediaDescriptor, signal)
			: loadReferenceMediaPreview(path, mediaDescriptor, signal);
	}
	const svgImage = !explorer && ext === "svg" && !line;
	const limit = svgImage ? imageLimit : textLimit;
	const url = explorer ? explorerFileUrl(path) : workspaceFileRawUrl(path);
	const headers: Record<string, string> = explorer
		? { ...explorerHeaders, "X-Nimblings-Preview-Limit": String(limit) }
		: { Range: `bytes=0-${limit}` };
	const response = await fetch(url, { headers, signal });
	const version = response.headers.get("x-file-version") ?? undefined;
	const range = response.headers.get("content-range");
	const contentType = response.headers.get("content-type") ?? "application/octet-stream";
	const binaryMime = /^(font\/|application\/wasm|audio\/|video\/|application\/pdf)/i.test(contentType)
		|| path.split("/").at(-1) === "bun.lockb";
	if (response.status === 416 && range === "bytes */0") {
		if (svgImage) return { status: "binary", version, contentType, sizeBytes: 0, reason: "Image preview unavailable.", isImage: false };
		if (binaryMime) return { status: "binary", version, contentType, sizeBytes: 0, reason: "Download this file to open it.", isImage: false };
		return { status: "text", version, content: "", sizeBytes: 0, contentType };
	}
	if (!response.ok) {
		notifyAuthRequiredIfUnauthorized(response.status);
		return { status: "error", title: response.status === 404 ? "File not found" : response.status === 403 ? "Access restricted" : "Could not open file",
			message: `${path} (HTTP ${response.status})` };
	}
	const total = Number(response.headers.get("x-file-size") ?? range?.match(/\/(\d+)$/)?.[1] ?? response.headers.get("content-length"));
	const binary = (reason: string): Preview => ({ status: "binary", version, contentType, sizeBytes: total, reason, isImage: false });
	if (svgImage && total > imageLimit || binaryMime) {
		await response.body?.cancel();
		return binary(svgImage ? "Image exceeds the 50 MiB preview limit." : "Download this file to open it.");
	}
	// Stop at the preview budget even if an intermediary ignores Range.
	const { chunks, received, exceeded } = await readBoundedChunks(response.body, limit);
	const sizeBytes = Number.isFinite(total) && total > 0 ? total : received;
	if (svgImage) {
		if (exceeded || received > imageLimit) return binary("Image exceeds the 50 MiB preview limit.");
		if (!received || !contentType.startsWith("image/")) return binary("Image preview unavailable.");
		return { status: "binary", version, contentType, sizeBytes, reason: "Image preview", isImage: true, imageUrl: url };
	}
	const bytes = mergeBytes(chunks, Math.min(received, limit));
	const truncated = sizeBytes > limit || received > limit;
	if (bytes.includes(0)) return binary("Binary file cannot be rendered as text.");
	const excerpt = explorer && truncated && line ? await seekLine(url, signal, bytes, line) : undefined;
	if (excerpt?.includes(0)) return binary("Binary file cannot be rendered as text.");
	try {
		const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: explorer }).decode(excerpt ?? bytes, { stream: truncated });
		return { status: "text", version, longLine: hasLongLine(content), content, contentType, sizeBytes, truncated, ...(excerpt && { firstLine: line }) };
	} catch {
		return binary("This file is not UTF-8 text.");
	}
}

export async function loadAttachmentPreview(
	attachment: Pick<SessionAttachmentItemDTO, "filename" | "mime" | "size_bytes" | "content_url" | "available">,
	signal: AbortSignal,
): Promise<Preview> {
	const declaredMime = normalizeMediaBaseMime(attachment.mime || "application/octet-stream") || "application/octet-stream";
	const binary = (reason: string, sizeBytes = attachment.size_bytes): Preview => ({
		status: "binary",
		contentType: declaredMime,
		sizeBytes,
		reason,
		isImage: false,
	});
	if (!attachment.available) {
		return {
			status: "error",
			title: "Attachment unavailable",
			message: `${attachment.filename} has expired or is no longer available.`,
		};
	}
	const media = classifyMediaPreviewForUi(attachment.filename, declaredMime);
	const binaryMime = /^(font\/|application\/wasm)/i.test(declaredMime) || attachment.filename === "bun.lockb";

	if (media?.kind === "image" && attachment.size_bytes > imageLimit) {
		return binary("Image exceeds the 50 MiB preview limit.");
	}
	if (binaryMime) {
		return binary("Download this file to open it.");
	}
	if (
		!media &&
		attachment.size_bytes > textLimit &&
		!declaredMime.startsWith("text/") &&
		!workspaceFileLanguage(attachment.filename)
	) {
		return binary("Download this file to open it.");
	}
	if (attachment.size_bytes === 0) {
		if (media) return binary(unsupportedReason(media.kind), 0);
		return { status: "text", content: "", sizeBytes: 0, contentType: declaredMime };
	}

	if (media) {
		const inlineUrl = attachmentInlineUrl(attachment.content_url);
		const probe = await fetch(inlineUrl, { method: "HEAD", cache: "no-store", signal });
		notifyAuthRequiredIfUnauthorized(probe.status);
		if (probe.status === 410 || probe.status === 404) {
			return {
				status: "error",
				title: "Attachment unavailable",
				message: `${attachment.filename} has expired or is no longer available.`,
			};
		}
		if (probe.status === 413) {
			return binary("Image exceeds the 50 MiB preview limit.");
		}
		if (probe.status === 415) {
			return binary(unsupportedReason(media.kind));
		}
		if (!probe.ok) {
			return {
				status: "error",
				title: "Could not open attachment",
				message: `${attachment.filename} (HTTP ${probe.status})`,
			};
		}
		const contentType = normalizeMediaBaseMime(probe.headers.get("content-type") ?? media.mime) || media.mime;
		if (media.kind === "image") {
			return {
				status: "binary",
				contentType,
				sizeBytes: attachment.size_bytes,
				reason: "Image preview",
				isImage: true,
				imageUrl: inlineUrl,
			};
		}
		return {
			status: "media",
			kind: media.kind,
			url: inlineUrl,
			sizeBytes: attachment.size_bytes,
			contentType,
		};
	}

	const response = await fetch(attachment.content_url, { cache: "no-store", signal });
	if (!response.ok) {
		notifyAuthRequiredIfUnauthorized(response.status);
		if (response.status === 410 || response.status === 404) {
			return {
				status: "error",
				title: "Attachment unavailable",
				message: `${attachment.filename} has expired or is no longer available.`,
			};
		}
		return {
			status: "error",
			title: "Could not open attachment",
			message: `${attachment.filename} (HTTP ${response.status})`,
		};
	}
	const { chunks, received, exceeded } = await readBoundedChunks(response.body, textLimit);
	const sizeBytes = attachment.size_bytes > 0 ? attachment.size_bytes : received;
	if (!exceeded && attachment.size_bytes > 0 && attachment.size_bytes <= textLimit && received !== attachment.size_bytes) {
		return binary("Download this file to open it.", sizeBytes);
	}
	const bytes = mergeBytes(chunks, Math.min(received, textLimit));
	const truncated = sizeBytes > textLimit || exceeded;
	if (bytes.includes(0)) return binary("Binary file cannot be rendered as text.", sizeBytes);
	try {
		const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: truncated });
		return { status: "text", longLine: hasLongLine(content), content, contentType: declaredMime, sizeBytes, truncated };
	} catch {
		return binary("This file is not UTF-8 text.", sizeBytes);
	}
}
