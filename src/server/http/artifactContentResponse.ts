import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	ARTIFACT_CONTENT_RANGE_MAX_BYTES,
	type ArtifactMetadataFact,
	isNormalizedArtifactId,
	readArtifactRangeSync,
	readArtifactMetadataSync,
	verifyArtifactContentForDeliverySync,
} from "../../storage";
import type { FactViewBoundary } from "../../core";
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
export function prepareArtifactContentResponse(
	context: AppServerContext,
	artifactId: string,
	rangeHeader: string | undefined,
	snapshotEventSeq?: number,
): PreparedArtifactContentResponse {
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
					headers: artifactContentHeaders(metadata, {
						offset: range.offset,
						length: range.bytes.byteLength,
					}),
					bytes: range.bytes,
				};
			}
			const source = verifyArtifactContentForDeliverySync(
				tx,
				artifactId,
				viewBoundary,
			);
			if (!source) return artifactStoredFactError();
			const headers = artifactContentHeaders(metadata);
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
		void error;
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
	range?: ExplicitArtifactRange,
): Readonly<Record<string, string>> {
	const disposition = safeArtifactDisposition(metadata.mime);
	const length = range?.length ?? metadata.size_bytes;
	return {
		"accept-ranges": "bytes",
		"cache-control": "private, max-age=31536000, immutable",
		"content-disposition": disposition,
		"content-length": String(length),
		...(range
			? {
					"content-range": `bytes ${range.offset}-${range.offset + range.length - 1}/${metadata.size_bytes}`,
				}
			: {}),
		"content-type": metadata.mime,
		"x-content-type-options": "nosniff",
	};
}

function safeArtifactDisposition(mime: string): string {
	const mediaType = mime.split(";", 1)[0]?.trim().toLowerCase();
	const imageExtension: Record<string, string> = {
		"image/avif": "avif",
		"image/gif": "gif",
		"image/jpeg": "jpg",
		"image/png": "png",
		"image/webp": "webp",
	};
	const extension = mediaType ? imageExtension[mediaType] : undefined;
	return extension
		? `inline; filename="artifact.${extension}"`
		: 'attachment; filename="artifact.bin"';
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
			status: statusCode === 404 ? "not_found" : statusCode === 500 ? "stored_fact_error" : "invalid_request",
			code,
			message,
		}),
	};
}

function isValidSnapshotEventSeq(value: number | undefined): boolean {
	return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}
