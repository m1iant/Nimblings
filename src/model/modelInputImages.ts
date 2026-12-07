import { createHash } from "node:crypto";
import {
	parseModelInputContent,
	parseToolResultImages,
	type InputImageResolver,
	type ModelImagePart,
	type ModelInputContentPart,
	type ResolvedInputImage,
} from "../core";
import type {
	AdapterDebugHooks,
	AdapterStreamInput,
	ModelCapabilities,
	ModelProviderAdapter,
	ProviderDebugPayload,
} from "./providers/adapter";
import type {
	ModelRequest,
} from "../modelContext";

/** Bytes are deliberately held outside enumerable ModelRequest/adapter state. */
export type ResolvedModelImages = Readonly<{ kind: "resolved_model_images" }>;
type Resolution = { request: ModelRequest; images: Map<string, Uint8Array> };
const resolutions = new WeakMap<ResolvedModelImages, Resolution>();
export type ImageEncoder = (part: ModelImagePart) => string;
const MAX_REQUEST_IMAGES = 128;
const MAX_DECODED_REQUEST_BYTES = 256 * 1024 * 1024;

export function assertModelImageInputShape(
	request: ModelRequest,
	capabilities: ModelCapabilities,
): ModelImagePart[] {
	const images: ModelImagePart[] = [];
	for (const item of request.input) {
		const toolImages = parseToolResultImages(item.tool_result?.images);
		if (toolImages.length && (item.kind !== "tool_result" || !item.tool_result?.toolCallId ||
			!item.tool_result.providerMetadata?.provider_tool_name ||
			toolImages.some((image) => image.source_tool_invocation_id !== item.tool_result?.toolInvocationId ||
				!item.tool_result.contentRefs?.includes(image.artifact_id))))
			throw new Error("Tool images must retain their originating native tool result.");
		images.push(...toolImages);
		if (item.content === undefined) continue;
		let parts: ModelInputContentPart[];
		try {
			parts = parseModelInputContent(item.content);
		} catch {
			throw new Error(
				"Model input content has invalid image or text metadata.",
			);
		}
		if (item.kind === "tool_result" || item.tool_result) {
			throw new Error("Native tool results cannot contain user input content.");
		}
		for (const part of parts) {
			if (part.type !== "image") continue;
			if (
				(item.role_hint !== undefined && item.role_hint !== "user") ||
				item.layer === "policy_filtered_abilities"
			) {
				throw new Error("Image input must remain in a user message.");
			}
			images.push(part);
		}
	}
	if (!images.length) return images;
	if (capabilities.image_input !== true) {
		throw new Error(
			`The selected model ${request.model.model_id} does not accept images according to its model definition. Remove the image or choose a model that reads images; if this model does, set models.limits.${request.model.model_id}.image_input to true.`,
		);
	}
	if (
		images.length > MAX_REQUEST_IMAGES ||
		images.reduce((sum, part) => sum + part.size_bytes, 0) >
			MAX_DECODED_REQUEST_BYTES
	) {
		throw new Error(
			"Model image input exceeds the local request image budget.",
		);
	}
	return images;
}

export async function prepareModelInputImages(
	request: ModelRequest,
	adapter: ModelProviderAdapter,
	resolver?: InputImageResolver,
): Promise<ResolvedModelImages | undefined> {
	const parts = assertModelImageInputShape(
		request,
		adapter.capabilities(request.model),
	);
	adapter.validateRequest?.(request);
	if (!parts.length) return undefined;
	if (!resolver)
		throw new Error("Image input requires a Session-bound image resolver.");
	const images = new Map<string, Uint8Array>();
	for (const part of parts) {
		const key = imageKey(part);
		if (images.has(key)) continue;
		// Resolver exceptions may include source data. Do not expose them as ModelErrors.
		let resolved: ResolvedInputImage;
		try {
			resolved = await resolver(Object.freeze(part));
		} catch {
			throw new Error(
				"The accepted image could not be resolved from its source Item.",
			);
		}
		if (
			!(resolved.bytes instanceof Uint8Array) ||
			resolved.artifact_id !== part.artifact_id ||
			resolved.sha256 !== part.sha256 ||
			resolved.mime !== part.mime ||
			resolved.size_bytes !== part.size_bytes ||
			("source_item_id" in part ? resolved.source_item_id !== part.source_item_id : resolved.source_tool_invocation_id !== part.source_tool_invocation_id) ||
			resolved.part_ordinal !== part.part_ordinal ||
			resolved.bytes.byteLength !== part.size_bytes ||
			createHash("sha256").update(resolved.bytes).digest("hex") !== part.sha256
		) {
			throw new Error(
				"Resolved image does not match its accepted input metadata.",
			);
		}
		images.set(key, Uint8Array.from(resolved.bytes));
	}
	const handle = Object.freeze({ kind: "resolved_model_images" as const });
	resolutions.set(handle, { request, images });
	return handle;
}

export function assertResolvedModelImages(input: AdapterStreamInput): void {
	const parts = requestImageParts(input.request);
	if (!parts.length) return;
	const resolution =
		input.resolvedImages && resolutions.get(input.resolvedImages);
	if (
		!resolution ||
		resolution.request !== input.request ||
		parts.some((part) => !resolution.images.has(imageKey(part)))
	) {
		throw new Error(
			"Image input must be validated and resolved for this ModelRequest before provider dispatch.",
		);
	}
}

/** Called only while constructing the real provider's in-memory wire payload. */
export function imageEncoder(input: AdapterStreamInput): ImageEncoder {
	return (part) => {
		assertResolvedModelImages(input);
		const bytes =
			input.resolvedImages &&
			resolutions.get(input.resolvedImages)?.images.get(imageKey(part));
		if (!bytes) throw new Error("Missing request-bound image resolution.");
		return Buffer.from(bytes).toString("base64");
	};
}

function imageKey(part: ModelImagePart): string {
	return JSON.stringify([
		part.artifact_id,
		part.sha256,
		part.mime,
		part.size_bytes,
		part.width,
		part.height,
		part.detail,
		"source_item_id" in part ? ["user_input", part.source_item_id] : ["tool_result", part.source_tool_invocation_id],
		part.part_ordinal,
	]);
}

/** Count the actual JSON envelope with empty data plus exact encoded lengths; no bytes are read. */
export function validateImageWireBudget(
	family: "openai" | "anthropic",
	images: readonly ModelImagePart[],
	emptyImageBody: unknown,
): void {
	const encodedSizes = images.map(
		(image) => 4 * Math.ceil(image.size_bytes / 3),
	);
	// Official Vision docs checked 2026-09-12: OpenAI 512 MB/1500 images;
	// direct Claude 32 MB overall, 10 MB encoded/image, >=100 images.
	const maxBytes = family === "openai" ? 512_000_000 : 32_000_000;
	if (
		family === "anthropic" &&
		(images.length > 100 ||
			images.some(
				(image, index) =>
					(encodedSizes[index] ?? 0) > 10_000_000 ||
					image.width > (images.length > 20 ? 2000 : 8000) ||
					image.height > (images.length > 20 ? 2000 : 8000),
			))
	) {
		throw new Error(
			"Image input exceeds the Anthropic image count, encoded size, or dimension limit.",
		);
	}
	const bodyBytes = Buffer.byteLength(
		JSON.stringify(emptyImageBody) ?? "",
		"utf8",
	);
	if (
		bodyBytes + encodedSizes.reduce((sum, size) => sum + size, 0) >
		maxBytes
	) {
		throw new Error(
			`Image input exceeds the ${family} encoded request payload limit.`,
		);
	}
}

/** Provider error text may echo a full or truncated image, so retain only safe metadata. */
export function safeImageProviderError(
	input: AdapterStreamInput,
	code: string,
	message: string,
): string {
	return input.resolvedImages
		? `Image model request failed (${code}); provider error text is omitted to protect image data.`
		: message;
}

export function safeImageDebugHooks(
	input: AdapterStreamInput,
): AdapterDebugHooks | undefined {
	if (!input.debug || !input.resolvedImages) return input.debug;
	const safe = (payload: ProviderDebugPayload): ProviderDebugPayload => ({
		provider_id: input.request.model.provider_id,
		model_id: input.request.model.model_id,
		kind: payload.kind,
		mime: "application/json",
		body: JSON.parse(
			JSON.stringify(
				payload.kind === "request"
					? { request: input.request }
					: {
							message: "Provider payload omitted for image input.",
							images: requestImageParts(input.request),
						},
			),
		),
		redaction: {
			applied: true,
			reason:
				"Image request locators only; encoded image and provider echoes omitted.",
		},
	});
	const { onProviderRequest, onProviderResponse, onProviderError } =
		input.debug;
	return {
		onProviderRequest:
			onProviderRequest && ((payload) => onProviderRequest(safe(payload))),
		onProviderResponse:
			onProviderResponse && ((payload) => onProviderResponse(safe(payload))),
		onProviderError:
			onProviderError && ((payload) => onProviderError(safe(payload))),
	};
}

function requestImageParts(request: ModelRequest): ModelImagePart[] {
	return request.input.flatMap((item): ModelImagePart[] => [
		...(item.content?.filter((part) => part.type === "image") ?? []),
		...(item.tool_result?.images ?? []),
	]);
}
