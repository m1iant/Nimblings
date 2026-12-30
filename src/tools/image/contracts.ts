import type { JsonObject, JsonValue } from "../../core";
import type { ToolCancellationReason, ToolError, ToolResult } from "../types";

export { IMAGE_GENERATION_TOOL_ID } from "../toolIds";
export const OPENAI_IMAGE_MODEL = "gpt-image-2";
export const IMAGE_MAX_REFERENCES = 5;
export const IMAGE_PROMPT_MAX_CHARS = 32_000;
export const IMAGE_PATH_MAX_CHARS = 4_096;
export const IMAGE_ARTIFACT_ID_MAX_CHARS = 256;
export const IMAGE_REFERENCE_MAX_BYTES = 20 * 1024 * 1024;
export const IMAGE_REFERENCE_TOTAL_MAX_BYTES = 50 * 1024 * 1024;
export const IMAGE_OUTPUT_MAX_BYTES = 32 * 1024 * 1024;
export const IMAGE_RESPONSE_MAX_BYTES = 48 * 1024 * 1024;
export const IMAGE_GENERATION_TIMEOUT_MS = 5 * 60 * 1_000;

export type ImageGenerationInput = Readonly<{
	outputPath?: string;
	prompt: string;
	referencedImagePaths: readonly string[];
	referencedArtifactIds: readonly string[];
}>;

export type ImageReference = Readonly<{
	mime: "image/png" | "image/jpeg" | "image/webp";
	bytes: Uint8Array;
	name: string;
}>;

export type ImageGenerationBackendRequest = Readonly<{
	model: string;
	prompt: string;
	references: readonly ImageReference[];
	turnId: string;
}>;

export type ImageGenerationBackendResult = Readonly<{
	mime: "image/png";
	bytes: Uint8Array;
}>;

export type ImageGenerationBackend = {
	render(
		request: ImageGenerationBackendRequest,
		context: Readonly<{ signal: AbortSignal }>,
	): Promise<ImageGenerationBackendResult>;
};

export class ImageGenerationError extends Error {
	readonly code: string;
	readonly retryable: boolean;
	readonly detail?: JsonObject;

	constructor(input: {
		code: string;
		message: string;
		retryable?: boolean;
		detail?: JsonObject;
	}) {
		super(input.message);
		this.name = "ImageGenerationError";
		this.code = input.code;
		this.retryable = input.retryable ?? false;
		this.detail = input.detail;
	}
}

export function validateImageGenerationInput(
	value: JsonValue,
): ImageGenerationInput {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("image generation input must be an object");
	}
	const record = value as Record<string, JsonValue>;
	const allowed = new Set([
		"prompt",
		"referenced_image_paths",
		"output_path",
		"referenced_artifact_ids",
	]);
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) throw new Error(`unknown image input field: ${key}`);
	}
	if (typeof record.prompt !== "string") {
		throw new Error("prompt must be a string");
	}
	const prompt = record.prompt.trim();
	if (prompt.length === 0 || prompt.length > IMAGE_PROMPT_MAX_CHARS) {
		throw new Error(
			`prompt must contain 1 to ${IMAGE_PROMPT_MAX_CHARS} characters`,
		);
	}
	const referencedImagePaths = stringArray(
		record.referenced_image_paths,
		"referenced_image_paths",
		IMAGE_PATH_MAX_CHARS,
	);
	const referencedArtifactIds = stringArray(
		record.referenced_artifact_ids,
		"referenced_artifact_ids",
		IMAGE_ARTIFACT_ID_MAX_CHARS,
	);
	if (referencedImagePaths.length > 0 && referencedArtifactIds.length > 0) {
		throw new Error(
			"referenced_image_paths and referenced_artifact_ids cannot both be specified",
		);
	}
	if (
		referencedImagePaths.length > IMAGE_MAX_REFERENCES ||
		referencedArtifactIds.length > IMAGE_MAX_REFERENCES
	) {
		throw new Error(
			`image generation accepts at most ${IMAGE_MAX_REFERENCES} references`,
		);
	}
	const outputPath = record.output_path;
	if (
		outputPath !== undefined &&
		(typeof outputPath !== "string" ||
			!outputPath.trim() ||
			outputPath.length > IMAGE_PATH_MAX_CHARS)
	)
		throw new Error("Invalid output_path");
	return {
		prompt,
		referencedImagePaths,
		referencedArtifactIds,
		...(outputPath ? { outputPath } : {}),
	};
}

export function imageFailureResult(error: unknown): ToolResult {
	const normalized = normalizeImageError(error);
	const toolError: ToolError = {
		code: normalized.code,
		message: normalized.message,
		retryable: normalized.retryable,
		...(normalized.detail ? { detail_json: normalized.detail } : {}),
	};
	return {
		ok: false,
		summary: normalized.message,
		modelText: normalized.message,
		error: toolError,
	};
}

/** The error code of an image generation stopped by a cancellation (the host closing reads as one to the handler). */
export const IMAGE_GENERATION_CANCELLED_CODE = "image_generation_cancelled";

export function imageAbortError(
	reason: ToolCancellationReason | "timeout" | undefined,
): ImageGenerationError {
	if (reason === "timeout") {
		return new ImageGenerationError({
			code: "image_generation_timeout",
			message: "Image generation timed out.",
			retryable: true,
		});
	}
	return new ImageGenerationError({
		code:
			reason === "interrupted"
				? "image_generation_interrupted"
				: IMAGE_GENERATION_CANCELLED_CODE,
		message:
			reason === "interrupted"
				? "Image generation was interrupted."
				: "Image generation was cancelled.",
		retryable: false,
	});
}

function normalizeImageError(error: unknown): ImageGenerationError {
	if (error instanceof ImageGenerationError) return error;
	return new ImageGenerationError({
		code: "image_generation_failed",
		message: "Image generation failed.",
		retryable: false,
	});
}

function stringArray(
	value: JsonValue | undefined,
	field: string,
	maxChars: number,
): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
	const normalized: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") {
			throw new Error(`${field} entries must be strings`);
		}
		const text = item.trim();
		if (!text || text.length > maxChars) {
			throw new Error(
				`${field} entries must contain 1 to ${maxChars} characters`,
			);
		}
		if (!normalized.includes(text)) normalized.push(text);
	}
	return normalized;
}
