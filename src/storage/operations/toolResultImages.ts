import { parseToolResultImages, type ModelToolResultImagePart } from "../../core";
import { getArtifactSync } from "./artifactStore";
import {
	materializeToolResult,
} from "./toolResultCodec";
import {
	readNormalizedToolResultItemSync,
} from "./toolResultItemReader";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";

/** Read the immutable result of its real model-origin invocation, including ownership. */
function readToolResultImagesSync(
	tx: StorageReader,
	toolInvocationId: string,
): ModelToolResultImagePart[] {
	const row = tx.sqlite
		.prepare(`
		SELECT tool.result_item_id FROM tool_invocations tool
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		WHERE tool.tool_invocation_id=? AND tool.source_model_call_id IS NOT NULL
		AND tool.result_item_id IS NOT NULL AND operation.operation_status IN ('finished','crashed')
	`)
		.get(toolInvocationId) as { result_item_id: string } | undefined;
	if (!row) throw new Error("Tool image has no settled model-origin result.");
	const result = materializeToolResult(
		tx,
		readNormalizedToolResultItemSync(tx, row.result_item_id),
	);
	const images = parseToolResultImages(result.images);
	for (const image of images) {
		const artifact = getArtifactSync(tx, image.artifact_id);
		const link = tx.sqlite
			.prepare(
				`SELECT 1 FROM artifact_links WHERE artifact_id=? AND operation_id=? AND role='tool.result.artifact'`,
			)
			.get(image.artifact_id, toolInvocationId);
		if (
			image.source_tool_invocation_id !== toolInvocationId ||
			!result.contentRefs?.includes(image.artifact_id) ||
			!link ||
			!artifact ||
			artifact.storage_kind !== "file" ||
			artifact.mime !== image.mime ||
			artifact.sha256 !== image.sha256 ||
			artifact.size_bytes !== image.size_bytes
		)
			throw new Error(
				"Tool image artifact does not match its originating result.",
			);
	}
	return images;
}

export function assertNormalizedToolResultImage(
	tx: StorageReader,
	image: ModelToolResultImagePart,
): void {
	const original = readToolResultImagesSync(
		tx,
		image.source_tool_invocation_id,
	).find((candidate) => candidate.part_ordinal === image.part_ordinal);
	if (!original || stableJson(original) !== stableJson(image))
		throw new Error(
			"Tool image locator does not match its originating result.",
		);
}
