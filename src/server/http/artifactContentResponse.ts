import { verifyDownload } from "./verifyDownload";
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
import { type FactViewBoundary, sanitizeAttachmentFilename } from "../../core";
import { jsonResponse } from "./jsonResponse";
import type { AppHttpJsonResponse } from "./types";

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
			status_code: 200;
			headers: Readonly<Record<string, string>>;
			file_descriptor: number;
	  };

type ExplicitArtifactRange = {
	offset: number;
	length: number;
};

/**
 * Prepares one safe delivery without opening a listener. A missing Range means
 * the complete immutable representation; only an explicit Range is capped and
 * returned as 206. File responses retain the exact verified descriptor for the
 * HTTP layer to stream and close.
 */
type Plan = NonNullable<ReturnType<typeof artifactDeliveryPlan>>;
type Deferred = { kind: "deferred"; plan: Plan; headers: Readonly<Record<string,string>> };

export function prepareArtifactContentResponse(context: AppServerContext, artifactId: string, rangeHeader: string | undefined,
	snapshotEventSeq?: number, headOnly = false): PreparedArtifactContentResponse {
	const result = prepare(context, artifactId, rangeHeader, snapshotEventSeq, headOnly);
	if (result.kind === "deferred") throw new Error("Unexpected deferred verification");
	return result;
}

export async function prepareArtifactContentResponseAsync(context: AppServerContext, artifactId: string, rangeHeader: string | undefined,
	snapshotEventSeq?: number, headOnly = false, signal = new AbortController().signal): Promise<PreparedArtifactContentResponse> {
	const result = prepare(context, artifactId, rangeHeader, snapshotEventSeq, headOnly, true);
	if (result.kind !== "deferred") return result;
	try {
		const fd = await verifyDownload(result.plan, signal);
		return { kind: "file", status_code: 200, headers: result.headers, file_descriptor: fd };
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
	headOnly = false, defer = false,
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
			const original = metadata.artifact_kind === "user_input_file" ? tx.sqlite.prepare(`
				SELECT json_extract(i.json_body, '$.parts[' || l.ordinal || '].filename') AS filename
				FROM artifact_links l JOIN conversation_items i ON l.conversation_item_id=i.item_id
				WHERE l.role='attachment' AND l.artifact_id=? AND i.item_kind='user_input' LIMIT 1
			`).get(artifactId) as { filename?: string } | undefined : undefined;
			const filename = sanitizeAttachmentFilename(original?.filename, "artifact.bin");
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
	const requestedEnd = match[2] ? Number(match[2]) : sizeBytes - 1;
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
			status: statusCode === 410 ? "gone" : statusCode === 404 ? "not_found" : statusCode === 500 ? "stored_fact_error" : "invalid_request",
			code,
			message,
		}),
	};
}

function isValidSnapshotEventSeq(value: number | undefined): boolean {
	return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}
