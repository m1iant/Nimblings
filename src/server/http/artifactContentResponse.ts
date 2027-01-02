import { closeSync } from "node:fs";
import { openVerifiedInlineMediaFile, verifyDownload } from "./verifyDownload";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	ArtifactFactError,
	artifactDeliveryPlan,
	ARTIFACT_CONTENT_RANGE_MAX_BYTES,
	type ArtifactMetadataFact,
	isNormalizedArtifactId,
	readArtifactRangeSync,
	readArtifactMetadataSync,
	probeArtifactContentSync, verifyArtifactContentForDeliverySync,
} from "../../storage";
import {
	type FactViewBoundary,
	MEDIA_PREVIEW_IMAGE_MAX_BYTES,
	type MediaPreviewDescriptor,
	resolveStrictMediaPreview,
	sanitizeAttachmentFilename,
} from "../../core";
import { jsonResponse } from "./jsonResponse";
import { matchesMediaSignature } from "./mediaSignature";
import type { AppHttpJsonResponse } from "./types";
import {
	contentDispositionInline,
	parseByteRangeResult,
	PASSIVE_MEDIA_CSP,
	PDF_INLINE_CSP,
} from "./workspaceFileRoutes";

export type PreparedArtifactContentResponse =
	| { kind: "json"; response: AppHttpJsonResponse }
	| {
			kind: "inline";
			status_code: 200 | 206;
			headers: Readonly<Record<string, string>>;
			bytes: Uint8Array;
	  }
	| {
			kind: "file";
			status_code: 200 | 206;
			headers: Readonly<Record<string, string>>;
			file_descriptor: number;
			start: number;
			end: number;
	  };

type ExplicitArtifactRange = {
	offset: number;
	length: number;
};

const INLINE_PREVIEW_ARTIFACT_KINDS = new Set([
	"user_input_file",
	"user_input_image",
	"tool.image.generated",
	"mcp.tool.result.image",
	"tool.image.read.snapshot",
]);

/**
 * Prepares one safe delivery without opening a listener. A missing Range means
 * the complete immutable representation; only an explicit Range is capped and
 * returned as 206. File responses retain the exact verified descriptor for the
 * HTTP layer to stream and close.
 */
type Plan = NonNullable<ReturnType<typeof artifactDeliveryPlan>>;
type Deferred =
	| { kind: "deferred"; plan: Plan; headers: Readonly<Record<string, string>> }
	| {
			kind: "deferred_inline";
			plan: Plan;
			descriptor: MediaPreviewDescriptor;
			filename: string;
			size_bytes: number;
			rangeHeader: string | undefined;
			headOnly: boolean;
	  };

export function prepareArtifactContentResponse(
	context: AppServerContext,
	artifactId: string,
	rangeHeader: string | undefined,
	snapshotEventSeq?: number,
	headOnly = false,
	inline = false,
): PreparedArtifactContentResponse {
	const result = prepare(context, artifactId, rangeHeader, snapshotEventSeq, headOnly, false, inline);
	if (result.kind === "deferred" || result.kind === "deferred_inline") {
		throw new Error("Unexpected deferred verification");
	}
	return result;
}

export async function prepareArtifactContentResponseAsync(
	context: AppServerContext,
	artifactId: string,
	rangeHeader: string | undefined,
	snapshotEventSeq?: number,
	headOnly = false,
	signal = new AbortController().signal,
	inline = false,
): Promise<PreparedArtifactContentResponse> {
	const result = prepare(context, artifactId, rangeHeader, snapshotEventSeq, headOnly, true, inline);
	if (result.kind === "deferred_inline") {
		try {
			const opened = await openVerifiedInlineMediaFile(
				result.plan,
				result.descriptor,
				result.rangeHeader,
				result.headOnly,
				signal,
			);
			if (opened.kind === "unsupported") {
				return jsonArtifactResponse(
					415,
					"unsupported_media_preview",
					"This attachment does not support inline media preview.",
				);
			}
			if (opened.kind === "range_not_satisfiable") {
				return {
					kind: "json",
					response: {
						...jsonResponse(416, {
							status: "invalid_request",
							code: "artifact_range_invalid",
							message: "The requested Artifact byte range is invalid.",
						}),
						headers: {
							"content-type": "application/json",
							"content-range": `bytes */${result.size_bytes}`,
						},
					},
				};
			}
			const range =
				opened.status_code === 206
					? { offset: opened.start, length: opened.end - opened.start + 1 }
					: undefined;
			const headers = inlineMediaHeaders(result.descriptor, result.filename, result.size_bytes, range);
			if (opened.kind === "head") {
				return { kind: "inline", status_code: opened.status_code, headers, bytes: new Uint8Array() };
			}
			return {
				kind: "file",
				status_code: opened.status_code,
				headers,
				file_descriptor: opened.fd,
				start: opened.start,
				end: opened.end,
			};
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				return jsonArtifactResponse(410, "attachment_content_missing", "The attachment has expired or is no longer available.");
			return artifactStoredFactError();
		}
	}
	if (result.kind !== "deferred") return result;
	try {
		const fd = await verifyDownload(result.plan, signal);
		return {
			kind: "file",
			status_code: 200,
			headers: result.headers,
			file_descriptor: fd,
			start: 0,
			end: Math.max(0, result.plan.size - 1),
		};
	} catch (error) {
		if (signal.aborted) throw signal.reason;
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return jsonArtifactResponse(410, "attachment_content_missing", "The attachment has expired or is no longer available.");
		return artifactStoredFactError();
	}
}

function prepare(
	context: AppServerContext,
	artifactId: string,
	rangeHeader: string | undefined,
	snapshotEventSeq?: number,
	headOnly = false,
	defer = false,
	inline = false,
): PreparedArtifactContentResponse | Deferred {
	if (!isNormalizedArtifactId(artifactId)) {
		return jsonArtifactResponse(400, "artifact_identity_invalid", "Artifact id is malformed.");
	}
	if (!isValidSnapshotEventSeq(snapshotEventSeq)) {
		return jsonArtifactResponse(
			400,
			"artifact_snapshot_invalid",
			"Snapshot event sequence must be a nonnegative safe integer.",
		);
	}
	const viewBoundary: FactViewBoundary =
		snapshotEventSeq === undefined
			? { kind: "current_latest" }
			: { kind: "event_snapshot", event_seq: snapshotEventSeq };
	try {
		return context.db.transaction((tx) => {
			const metadata = readArtifactMetadataSync(tx, artifactId, viewBoundary);
			if (!metadata) {
				return jsonArtifactResponse(
					404,
					"artifact_content_not_found",
					"Artifact content was not found.",
				);
			}
			const original = metadata.artifact_kind === "user_input_file" || metadata.artifact_kind === "user_input_image" ? tx.sqlite.prepare(`
				SELECT json_extract(i.json_body, '$.parts[' || l.ordinal || '].filename') AS filename
				FROM artifact_links l JOIN conversation_items i ON l.conversation_item_id=i.item_id
				WHERE l.role IN ('attachment', 'input_image') AND l.artifact_id=? AND i.item_kind='user_input'
				ORDER BY l.conversation_item_id ASC, l.ordinal ASC LIMIT 1
			`).get(artifactId) as { filename?: string } | undefined : undefined;
			const filename = sanitizeAttachmentFilename(original?.filename, "artifact.bin");
			if (inline) {
				if (!INLINE_PREVIEW_ARTIFACT_KINDS.has(metadata.artifact_kind)) {
					return jsonArtifactResponse(
						415,
						"unsupported_media_preview",
						"This artifact type does not support inline media preview.",
					);
				}
				const descriptor = resolveStrictMediaPreview(filename, metadata.mime);
				if (!descriptor || metadata.size_bytes <= 0) {
					return jsonArtifactResponse(
						415,
						"unsupported_media_preview",
						"This attachment does not support inline media preview.",
					);
				}
				if (descriptor.kind === "image" && metadata.size_bytes > MEDIA_PREVIEW_IMAGE_MAX_BYTES) {
					return jsonArtifactResponse(
						413,
						"media_preview_too_large",
						"Image exceeds the 50 MiB preview limit.",
					);
				}
				if (defer) {
					const plan = artifactDeliveryPlan(tx, metadata);
					if (plan) {
						return {
							kind: "deferred_inline",
							plan,
							descriptor,
							filename,
							size_bytes: metadata.size_bytes,
							rangeHeader,
							headOnly,
						};
					}
				}
				const source = verifyArtifactContentForDeliverySync(tx, artifactId, viewBoundary);
				if (!source) return artifactStoredFactError();
				if (source.content.kind === "file") {
					closeSync(source.content.file_descriptor);
					return jsonArtifactResponse(
						415,
						"unsupported_media_preview",
						"Inline streaming requires async delivery.",
					);
				}
				const bytes = source.content.bytes;
				if (!matchesMediaSignature(bytes, descriptor)) {
					return jsonArtifactResponse(
						415,
						"unsupported_media_preview",
						"Attachment content does not match the expected media format.",
					);
				}
				const parsedRange =
					headOnly || rangeHeader === undefined
						? { kind: "ignored" as const }
						: parseByteRangeResult(rangeHeader, bytes.byteLength);
				if (parsedRange.kind === "unsatisfiable") {
					return {
						kind: "json",
						response: {
							...jsonResponse(416, {
								status: "invalid_request",
								code: "artifact_range_invalid",
								message: "The requested Artifact byte range is invalid.",
							}),
							headers: {
								"content-type": "application/json",
								"content-range": `bytes */${bytes.byteLength}`,
							},
						},
					};
				}
				const range =
					parsedRange.kind === "range"
						? { offset: parsedRange.start, length: parsedRange.end - parsedRange.start + 1 }
						: undefined;
				const headers = inlineMediaHeaders(descriptor, filename, bytes.byteLength, range);
				return {
					kind: "inline",
					status_code: range ? 206 : 200,
					headers,
					bytes: headOnly
						? new Uint8Array()
						: parsedRange.kind === "range"
							? bytes.subarray(parsedRange.start, parsedRange.end + 1)
							: bytes,
				};
			}
			if (headOnly) {
				probeArtifactContentSync(tx, artifactId);
				const range = rangeHeader === undefined ? undefined : parseExplicitArtifactRange(rangeHeader, metadata.size_bytes);
				if (range === null) return jsonArtifactResponse(416, "artifact_range_invalid", "The requested Artifact byte range is invalid.");
				return { kind: "inline", status_code: range ? 206 : 200, headers: artifactContentHeaders(metadata, filename, range), bytes: new Uint8Array() };
			}
			if (rangeHeader !== undefined) {
				const requested = parseExplicitArtifactRange(
					rangeHeader,
					metadata.size_bytes,
				);
				if (!requested) {
					return jsonArtifactResponse(
						416,
						"artifact_range_invalid",
						"The requested Artifact byte range is invalid.",
					);
				}
				const range = readArtifactRangeSync(tx, {
					artifact_id: artifactId,
					offset: requested.offset,
					max_bytes: requested.length,
					view_boundary: viewBoundary,
				});
				if (!range) return artifactStoredFactError();
				return {
					kind: "inline",
					status_code: 206,
					headers: artifactContentHeaders(metadata, filename, {
						offset: range.offset,
						length: range.bytes.byteLength,
					}),
					bytes: range.bytes,
				};
			}
			if (defer) {
				const plan = artifactDeliveryPlan(tx,metadata);
				if (plan) return { kind: "deferred", plan, headers: artifactContentHeaders(metadata,filename) };
			}
			const source = verifyArtifactContentForDeliverySync(
				tx,
				artifactId,
				viewBoundary,
			);
			if (!source) return artifactStoredFactError();
			const headers = artifactContentHeaders(metadata, filename);
			return source.content.kind === "inline"
				? {
						kind: "inline",
						status_code: 200,
						headers,
						bytes: source.content.bytes,
					}
				: {
						kind: "file",
						status_code: 200,
						headers,
						file_descriptor: source.content.file_descriptor,
						start: 0,
						end: Math.max(0, metadata.size_bytes - 1),
					};
		});
	} catch (error) {
		if (error instanceof ArtifactFactError && error.code === "artifact_content_missing")
			return jsonArtifactResponse(410, "attachment_content_missing", "The attachment has expired or is no longer available.");
		return artifactStoredFactError();
	}
}

function parseExplicitArtifactRange(
	header: string,
	sizeBytes: number,
): ExplicitArtifactRange | null {
	if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) return null;
	const match = /^bytes=(\d+)-(\d*)$/u.exec(header.trim());
	if (!match) return null;
	const offset = Number(match[1]);
	const requestedEnd = match[2] ? Math.min(Number(match[2]), sizeBytes - 1) : sizeBytes - 1;
	if (
		!Number.isSafeInteger(offset) ||
		!Number.isSafeInteger(requestedEnd) ||
		offset < 0 ||
		requestedEnd < offset ||
		offset >= sizeBytes
	) {
		return null;
	}
	return {
		offset,
		length: Math.min(
			requestedEnd - offset + 1,
			ARTIFACT_CONTENT_RANGE_MAX_BYTES,
		),
	};
}

function artifactContentHeaders(
	metadata: ArtifactMetadataFact,
	filename: string,
	range?: ExplicitArtifactRange,
): Readonly<Record<string, string>> {
	const disposition = safeArtifactDisposition(metadata, filename);
	const length = range?.length ?? metadata.size_bytes;
	return {
		"accept-ranges": "bytes",
		"cache-control": metadata.artifact_kind.startsWith("tool.image.") ||
			["user_input_image","user_input_file","mcp.tool.result.image"].includes(metadata.artifact_kind)
			? "private, no-store" : "private, max-age=31536000, immutable",
		"content-disposition": disposition,
		"content-length": String(length),
		...(range
			? {
					"content-range": `bytes ${range.offset}-${range.offset + range.length - 1}/${metadata.size_bytes}`,
				}
			: {}),
		"content-type": disposition.startsWith("inline;") ? metadata.mime : "application/octet-stream",
		"x-content-type-options": "nosniff",
	};
}

function safeArtifactDisposition(metadata: ArtifactMetadataFact, filename: string): string {
	const raster = ["user_input_image", "tool.image.generated", "mcp.tool.result.image", "tool.image.read.snapshot"];
	if (raster.includes(metadata.artifact_kind) && /^image\/(png|jpeg|webp)$/.test(metadata.mime)) {
		const ext = metadata.mime === "image/jpeg" ? "jpg" : metadata.mime.slice(6);
		return 'inline; filename="artifact.' + ext + '"';
	}
	if (metadata.artifact_kind !== "user_input_file") return 'attachment; filename="artifact.bin"';
	const ascii = filename.replace(/[^a-zA-Z0-9_. -]/g, "_");
	const encoded = encodeURIComponent(filename).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
	return 'attachment; filename="' + ascii + "\"; filename*=UTF-8''" + encoded;
}

function inlineMediaHeaders(
	descriptor: MediaPreviewDescriptor,
	filename: string,
	sizeBytes: number,
	range?: ExplicitArtifactRange,
): Readonly<Record<string, string>> {
	const length = range?.length ?? sizeBytes;
	return {
		"accept-ranges": "bytes",
		"cache-control": "private, no-store",
		"content-disposition": contentDispositionInline(filename),
		"content-length": String(length),
		...(range
			? {
					"content-range": `bytes ${range.offset}-${range.offset + range.length - 1}/${sizeBytes}`,
				}
			: {}),
		"content-security-policy": descriptor.mime === "application/pdf" ? PDF_INLINE_CSP : PASSIVE_MEDIA_CSP,
		"content-type": descriptor.mime,
		"cross-origin-resource-policy": "same-origin",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
	};
}

function artifactStoredFactError(): PreparedArtifactContentResponse {
	return jsonArtifactResponse(
		500,
		"artifact_stored_fact_invalid",
		"Stored Artifact facts could not be materialized.",
	);
}

function jsonArtifactResponse(
	statusCode: number,
	code: string,
	message: string,
): PreparedArtifactContentResponse {
	return {
		kind: "json",
		response: jsonResponse(statusCode, {
			status:
				statusCode === 410
					? "gone"
					: statusCode === 404
						? "not_found"
						: statusCode === 500
							? "stored_fact_error"
							: statusCode === 413
								? "payload_too_large"
								: statusCode === 415
									? "unsupported_media_type"
									: "invalid_request",
			code,
			message,
		}),
	};
}

function isValidSnapshotEventSeq(value: number | undefined): boolean {
	return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}
