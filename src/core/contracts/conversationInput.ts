import { normalizeAttachmentMime, sanitizeAttachmentFilename, type AttachmentMetadata } from "./attachment";
import { transportRestartReportPartSchema, storedRestartReportPartSchema, type TransportRestartReportPart, type StoredRestartReportPart } from "./restartReportInput";
/** Ordered user content. Upload credentials exist only in the transport shape. */
export const CONVERSATION_INPUT_LIMITS = {
	maxImageBytes: 20 * 1024 * 1024,
	maxInputImages: 5,
	maxInputImageBytes: 50 * 1024 * 1024,
	maxImageSide: 8192,
	maxImagePixels: 32_000_000,
	maxParts: 128,
	maxTextBytes: 256 * 1024,
} as const;

export type InputImageMime = "image/png" | "image/jpeg" | "image/webp";
export type InputImageDetail = "auto" | "low" | "high";
export type TextInputPart = { type: "text"; text: string };
export type TransportImageInputPart = {
	type: "image";
	artifact_id: string;
	upload_token: string;
	detail?: InputImageDetail;
};
export type TransportFileInputPart = {
	type: "file";
	artifact_id: string;
	upload_token: string;
};
export type StoredFileInputPart = AttachmentMetadata & { type: "file"; filename: string };
export type ModelInputFilePart = StoredFileInputPart & { source_item_id: string; part_ordinal: number };
export function isAttachmentInputPart<T extends { type: string }>(part: T): part is T & { type: "image" | "file" } {
	return part.type === "image" || part.type === "file";
}
export type TransportConversationInput = {
	parts: (TextInputPart | TransportImageInputPart | TransportFileInputPart | TransportRestartReportPart)[];
};
export type StoredImageInputPart = {
	filename?: string;
	type: "image";
	artifact_id: string;
	sha256: string;
	mime: InputImageMime;
	size_bytes: number;
	width: number;
	height: number;
	detail: InputImageDetail;
};
export type StoredConversationInput = {
	parts: (TextInputPart | StoredImageInputPart | StoredFileInputPart | StoredRestartReportPart)[];
};
export type ModelInputImagePart = StoredImageInputPart & {
	source_item_id: string;
	part_ordinal: number;
};
/** An image emitted by an actual ToolInvocation, never a user-upload Item. */
export type ModelToolResultImagePart = StoredImageInputPart & {
	source_tool_invocation_id: string;
	part_ordinal: number;
};
export type ModelImagePart = ModelInputImagePart | ModelToolResultImagePart;
export type ModelInputContentPart = TextInputPart | ModelInputImagePart | ModelInputFilePart;
export type ResolvedInputImage = {
	bytes: Uint8Array;
	artifact_id: string;
	sha256: string;
	mime: InputImageMime;
	size_bytes: number;
	source_item_id?: string;
	source_tool_invocation_id?: string;
	part_ordinal: number;
};
export type ModelAttachmentPart = ModelImagePart | ModelInputFilePart;
export class AttachmentContentMissingError extends Error {}
export type InputImageResolver = {
	(image: ModelImagePart): Promise<ResolvedInputImage>;
	imageMissing?(image: ModelImagePart): boolean;
	probeAttachment?(part: ModelAttachmentPart): "available" | "missing" | Promise<"available" | "missing">;
};

export class ConversationInputError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "ConversationInputError";
	}
}

export function parseTransportConversationInput(
	value: unknown,
): TransportConversationInput {
	const envelope = object(value, ["parts"]);
	const parts = Array.from(inputArray(envelope.parts)).map((candidate) => {
		const part = object(candidate);
		if (part.type === "text") return textPart(part);
        if (part.type === "restart_report") {
            const result = transportRestartReportPartSchema.safeParse(part);
            if (!result.success) invalid("Invalid restart report attachment.");
            return result.data;
        }
		if (part.type === "file") {
			object(part, ["type", "artifact_id", "upload_token"]);
			return { type: "file" as const, artifact_id: identifier(part.artifact_id), upload_token: identifier(part.upload_token) };
		}
		object(part, ["type", "artifact_id", "upload_token", "detail"], ["detail"]);
		if (part.type !== "image") invalid("Unknown input part type.");
		return {
			type: "image" as const,
			artifact_id: identifier(part.artifact_id),
			upload_token: identifier(part.upload_token),
			...(part.detail === undefined
				? {}
				: { detail: imageDetail(part.detail) }),
		};
	});
	validateInputBudget(parts);
	return { parts };
}

export function parseStoredConversationInput(
	value: unknown,
): StoredConversationInput {
	const envelope = object(value, ["parts"]);
	const parts = Array.from(inputArray(envelope.parts)).map((candidate) => {
		const part = object(candidate);
		if (part.type === "restart_report") {
            const result = storedRestartReportPartSchema.safeParse(part);
            if (!result.success) invalid("Invalid stored restart report attachment.");
            return result.data;
        }
        return part.type === "text" ? textPart(part) : part.type === "file" ? storedFile(part) : storedImage(part);
	});
	validateInputBudget(parts);
	return { parts };
}

/** A model item may aggregate history; admission-only count/text budgets stay at admission. */
export function parseModelInputContent(
	value: unknown,
): ModelInputContentPart[] {
	if (!Array.isArray(value) || value.length > 4096)
		invalid("Invalid model content parts.");
	return Array.from(value).map((candidate) => {
		const part = object(candidate);
		if (part.type === "text") return textPart(part);
		const { source_item_id: sourceItemId, part_ordinal: partOrdinal, ...image } = part;
		if (
			!Number.isSafeInteger(partOrdinal) ||
			(partOrdinal as number) < 0 ||
			(partOrdinal as number) >= CONVERSATION_INPUT_LIMITS.maxParts
		)
			invalid("Invalid source part ordinal.");
		return {
			...(image.type === "file" ? storedFile(image) : storedImage(image)),
			source_item_id: identifier(sourceItemId),
			part_ordinal: partOrdinal as number,
		};
	});
}

export function conversationInputText(
	parts: readonly (TextInputPart | { type: "image" | "file" } | { type: "restart_report"; text?: string })[],
): string {
	return parts
		.flatMap((part) => ("text" in part && part.text !== undefined ? [part.text] : []))
		.join("\n");
}

function storedFilename(value: unknown): string {
	if (typeof value !== "string" || sanitizeAttachmentFilename(value) !== value)
		invalid("Invalid attachment filename.");
	return value;
}

function storedFile(part: Record<string, unknown>): StoredFileInputPart {
	object(part, ["type", "artifact_id", "filename", "mime", "sha256", "size_bytes"]);
	if (typeof part.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(part.sha256) ||
		typeof part.mime !== "string" || normalizeAttachmentMime(part.mime) !== part.mime ||
		typeof part.size_bytes !== "number" || !Number.isSafeInteger(part.size_bytes) || part.size_bytes < 0)
		invalid("Invalid file metadata.");
	return { type: "file", artifact_id: identifier(part.artifact_id), filename: storedFilename(part.filename),
		mime: part.mime, sha256: part.sha256, size_bytes: part.size_bytes };
}

const IMAGE_KEYS = [
	"filename",
	"type",
	"artifact_id",
	"sha256",
	"mime",
	"size_bytes",
	"width",
	"height",
	"detail",
];

export function storedImage(value: Record<string, unknown>): StoredImageInputPart {
	const part = object(value, IMAGE_KEYS, ["filename"]);
	if (part.type !== "image") invalid("Unknown input part type.");
	if (typeof part.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(part.sha256))
		invalid("Invalid image digest.");
	if (
		part.mime !== "image/png" &&
		part.mime !== "image/jpeg" &&
		part.mime !== "image/webp"
	)
		invalid("Unsupported image format.");
	const size = positive(
		part.size_bytes,
		CONVERSATION_INPUT_LIMITS.maxImageBytes,
	);
	const width = positive(part.width, CONVERSATION_INPUT_LIMITS.maxImageSide);
	const height = positive(part.height, CONVERSATION_INPUT_LIMITS.maxImageSide);
	if (width * height > CONVERSATION_INPUT_LIMITS.maxImagePixels)
		invalid("Image pixel limit exceeded.");
	return {
		type: "image",
		artifact_id: identifier(part.artifact_id),
		sha256: part.sha256,
		mime: part.mime,
		size_bytes: size,
		...(part.filename === undefined ? {} : { filename: storedFilename(part.filename) }),
		width,
		height,
		detail: imageDetail(part.detail),
	};
}

function validateInputBudget(
	parts: (TextInputPart | TransportImageInputPart | TransportFileInputPart | StoredImageInputPart | StoredFileInputPart | TransportRestartReportPart | StoredRestartReportPart)[],
): void {
	const images = parts.filter((part) => part.type === "image");
	if (images.length > CONVERSATION_INPUT_LIMITS.maxInputImages)
		invalid("At most five images may be submitted together.");
	const text = conversationInputText(parts);
	if (parts.filter(part => part.type === "restart_report").length > 1) invalid("Only one restart report attachment is allowed per input.");
	if (!parts.some(isAttachmentInputPart) && !text.trim() && !parts.some(part => part.type === "restart_report"))
		invalid("Input must contain text or an image.");
	if (
		new TextEncoder().encode(text).byteLength >
		CONVERSATION_INPUT_LIMITS.maxTextBytes
	)
		invalid("Input text limit exceeded.");
	if (
		images.reduce(
			(total, part) => total + ("size_bytes" in part ? part.size_bytes : 0),
			0,
		) > CONVERSATION_INPUT_LIMITS.maxInputImageBytes
	)
		invalid("Input image byte limit exceeded.");
}

function textPart(part: Record<string, unknown>): TextInputPart {
	object(part, ["type", "text"]);
	if (part.type !== "text" || typeof part.text !== "string")
		invalid("Invalid text part.");
	return { type: "text", text: part.text };
}

function imageDetail(value: unknown): InputImageDetail {
	if (value !== "auto" && value !== "low" && value !== "high")
		invalid("Invalid image detail.");
	return value;
}

function inputArray(value: unknown): unknown[] {
	if (
		!Array.isArray(value) ||
		!value.length ||
		value.length > CONVERSATION_INPUT_LIMITS.maxParts
	)
		invalid("Invalid input parts.");
	return value;
}

function identifier(value: unknown): string {
	if (
		typeof value !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value)
	)
		invalid("Invalid content reference.");
	return value;
}

function positive(value: unknown, maximum: number): number {
	if (
		!Number.isSafeInteger(value) ||
		(value as number) <= 0 ||
		(value as number) > maximum
	)
		invalid("Image size limit exceeded.");
	return value as number;
}

function object(
	value: unknown,
	keys?: string[],
	optional: string[] = [],
): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		(Object.getPrototypeOf(value) !== Object.prototype &&
			Object.getPrototypeOf(value) !== null)
	)
		invalid("Expected plain input object.");
	const record = value as Record<string, unknown>;
	if (
		keys &&
		(Object.keys(record).some((key) => !keys.includes(key)) ||
			keys.some(
				(key) => !optional.includes(key) && !Object.hasOwn(record, key),
			))
	)
		invalid("Unexpected input fields.");
	return record;
}

function invalid(message: string): never {
	throw new ConversationInputError("CONVERSATION_INPUT_INVALID", message);
}
