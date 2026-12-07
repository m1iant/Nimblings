import {
	storedImage,
	type ModelToolResultImagePart,
} from "./conversationInput";

export const TOOL_RESULT_IMAGE_LIMITS = {
	maxImages: 32,
	maxBytes: 50 * 1024 * 1024,
} as const;

/** Strict locator-only shape. Encoded bytes never enter the durable ModelRequest. */
export function parseToolResultImages(
	value: unknown,
): ModelToolResultImagePart[] {
	if (value === undefined) return [];
	if (
		!Array.isArray(value) ||
		value.length > TOOL_RESULT_IMAGE_LIMITS.maxImages
	)
		throw new Error("Invalid tool image count.");
	const images = value.map((candidate) => {
		if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
			throw new Error("Invalid tool image locator.");
		const { source_tool_invocation_id: sourceToolInvocationId, part_ordinal: partOrdinal, ...metadata } = candidate;
		if (
			typeof sourceToolInvocationId !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(sourceToolInvocationId) ||
			!Number.isSafeInteger(partOrdinal) ||
			partOrdinal < 0 ||
			partOrdinal >= 4096
		)
			throw new Error("Invalid tool image provenance.");
		return {
			...storedImage(metadata),
			source_tool_invocation_id: sourceToolInvocationId,
			part_ordinal: partOrdinal,
		};
	});
	if (
		images.reduce((size, image) => size + image.size_bytes, 0) >
		TOOL_RESULT_IMAGE_LIMITS.maxBytes
	)
		throw new Error("Tool image byte limit exceeded.");
	if (new Set(images.map((image) => image.part_ordinal)).size !== images.length)
		throw new Error("Duplicate tool image ordinal.");
	return images;
}
