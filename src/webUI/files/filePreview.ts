import { workspaceFileExtension, workspaceFileRawUrl } from "../components/markdownWorkspaceFileReferences";
import { explorerFileUrl, explorerHeaders, notifyAuthRequiredIfUnauthorized } from "./explorerClient";

export const textLimit = 2 * 1024 * 1024;
const imageLimit = 10 * 1024 * 1024;
const raster = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp"]);

export type Preview = (
	| { status: "loading" }
	| { status: "error"; title: string; message: string }
	| { status: "binary"; sizeBytes: number; contentType: string; reason: string; isImage: boolean; imageUrl?: string }
	| { status: "text"; content: string; sizeBytes: number; contentType: string; truncated?: boolean; firstLine?: number; longLine?: boolean }
) & { version?: string };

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

export async function loadPreview(path: string, explorer: boolean, signal: AbortSignal, line?: number): Promise<Preview> {
	const ext = workspaceFileExtension(path);
	const image = raster.has(ext) || (!explorer && ext === "svg" && !line);
	const limit = image ? imageLimit : textLimit;
	const url = explorer ? explorerFileUrl(path) : workspaceFileRawUrl(path);
	const response = await fetch(url, {
		headers: explorer
			? { ...explorerHeaders, "X-Nimblings-Preview-Limit": String(limit) }
			: { Range: `bytes=0-${limit}` },
		signal,
	});
	const version = response.headers.get("x-file-version") ?? undefined;
	const range = response.headers.get("content-range");
	const contentType = response.headers.get("content-type") ?? "application/octet-stream";
	const binaryMime = /^(audio\/|video\/|font\/|application\/(pdf|wasm))/i.test(contentType) || path.split("/").at(-1) === "bun.lockb";
	if (response.status === 416 && range === "bytes */0") {
		if (image) return { status: "binary", version, contentType, sizeBytes: 0, reason: "Image preview unavailable.", isImage: false };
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
	if (image && total > imageLimit || binaryMime) {
		await response.body?.cancel();
		return binary(image ? "Image exceeds the 10 MiB preview limit." : "Download this file to open it.");
	}
	// Stop at the preview budget even if an intermediary ignores Range.
	const reader = response.body?.getReader();
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let received = 0;
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value.slice(0, limit - received));
		received += value.length;
		if (received > limit) {
			await reader.cancel();
			break;
		}
	}
	const sizeBytes = Number.isFinite(total) && total > 0 ? total : received;
	if (image) {
		if (received > imageLimit) return binary("Image exceeds the 10 MiB preview limit.");
		if (!received || !contentType.startsWith("image/")) return binary("Image preview unavailable.");
		const imageUrl = ext === "svg" ? url : URL.createObjectURL(new Blob(chunks, { type: contentType }));
		return { status: "binary", version, contentType, sizeBytes, reason: "Image preview", isImage: true, imageUrl };
	}
	const bytes = new Uint8Array(Math.min(received, limit));
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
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
