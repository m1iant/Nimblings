import { TextDecoder } from "node:util";

import {
	DEFAULT_IMAGE_API_BASE_URL,
	validImageApiBaseUrl,
	type ResolvedModelProviderConfig,
} from "../../config";
import {
	CODEX_CHATGPT_BACKEND_BASE_URL,
	type ModelProviderClock,
	type ModelProviderEnvReader,
	type ModelProviderFetch,
	resolveCodexChatGptAuth,
} from "../../codexAccount";
import {
	IMAGE_OUTPUT_MAX_BYTES,
	IMAGE_RESPONSE_MAX_BYTES,
	ImageGenerationError,
	type ImageGenerationBackend,
	type ImageGenerationBackendRequest,
	type ImageGenerationBackendResult,
} from "./contracts";

const OPENAI_API_BASE_URL = "https://api.openai.com/v1";
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

export type CreateConfiguredOpenAiImageBackendInput = Readonly<{
	provider: ResolvedModelProviderConfig;
	fetch?: ModelProviderFetch;
	readEnv?: ModelProviderEnvReader;
	now?: ModelProviderClock;
	codexHome?: string;
	apiBaseUrl?: string;
	codexBaseUrl?: string;
	authBlocked?: boolean;
}>;

export function createConfiguredOpenAiImageBackend(
	input: CreateConfiguredOpenAiImageBackendInput,
): ImageGenerationBackend {
	if (input.provider.providerId !== "openai") {
		throw new Error("OpenAI image generation requires the OpenAI provider.");
	}
	if (input.apiBaseUrl && !validImageApiBaseUrl(input.apiBaseUrl))
		throw new Error("Image API base URL is invalid.");
	if (
		input.provider.authSource === "codex_chatgpt" &&
		input.apiBaseUrl &&
		trimTrailingSlash(input.apiBaseUrl) !== DEFAULT_IMAGE_API_BASE_URL
	)
		throw new Error("A custom image endpoint requires API key authentication.");
	const fetchImpl = input.fetch ?? defaultFetch;
	const readEnv = input.readEnv ?? ((name) => process.env[name]);
	const now = input.now ?? Date.now;
	return {
		async render(request, context) {
			if (input.authBlocked) {
				throw new ImageGenerationError({
					code: "image_auth_unavailable",
					message:
						"Image generation endpoint was overridden in project config without matching project-scoped OpenAI credentials.",
					retryable: false,
				});
			}
			const auth = await resolveImageRequestAuth({
				provider: input.provider,
				fetch: fetchImpl,
				readEnv,
				now,
				signal: context.signal,
				codexHome: input.codexHome,
				apiBaseUrl: input.apiBaseUrl,
				codexBaseUrl: input.codexBaseUrl,
			});
			const edit = request.references.length > 0;
			const url = `${auth.baseUrl}/${edit ? "images/edits" : "images/generations"}`;
			const headers: Record<string, string> = {
				...auth.headers,
				"x-codex-image-turn-id": request.turnId,
			};
			let body: BodyInit;
			if (edit && !auth.codexJsonImages) {
				body = imageEditForm(request);
			} else {
				headers["content-type"] = "application/json";
				body = JSON.stringify(imageJsonRequest(request, edit));
			}
			let response: Response;
			try {
				response = await fetchImpl(url, {
					method: "POST",
					headers,
					body,
					signal: context.signal,
				});
			} catch (error) {
				if (context.signal.aborted) throw error;
				throw new ImageGenerationError({
					code: "image_transport_failed",
					message:
						"OpenAI image request failed before a response was received.",
					retryable: true,
				});
			}
			const responseText = await readBoundedResponseText(
				response,
				IMAGE_RESPONSE_MAX_BYTES,
			);
			const payload = parseResponseObject(responseText);
			if (!response.ok) {
				throw new ImageGenerationError({
					code: `image_provider_http_${response.status}`,
					message: providerErrorMessage(payload, response.status),
					retryable:
						response.status === 408 ||
						response.status === 409 ||
						response.status === 429 ||
						response.status >= 500,
					detail: { http_status: response.status },
				});
			}
			return decodeImageResponse(payload);
		},
	};
}

type ResolvedImageAuth = {
	baseUrl: string;
	headers: Record<string, string>;
	codexJsonImages: boolean;
};

async function resolveImageRequestAuth(input: {
	provider: ResolvedModelProviderConfig;
	fetch: ModelProviderFetch;
	readEnv: ModelProviderEnvReader;
	now: ModelProviderClock;
	signal?: AbortSignal;
	codexHome?: string;
	apiBaseUrl?: string;
	codexBaseUrl?: string;
}): Promise<ResolvedImageAuth> {
	if (input.provider.authSource === "codex_chatgpt") {
		const resolved = await resolveCodexChatGptAuth({
			codexHome: input.codexHome,
			fetch: input.fetch,
			now: input.now,
			signal: input.signal,
		});
		if (!resolved.ok) {
			throw new ImageGenerationError({
				code: "image_auth_unavailable",
				message: resolved.message,
				retryable: false,
			});
		}
		const headers: Record<string, string> = {
			authorization: `Bearer ${resolved.auth.accessToken}`,
		};
		if (resolved.auth.accountId) {
			headers["ChatGPT-Account-ID"] = resolved.auth.accountId;
		}
		if (resolved.auth.residency) {
			headers["x-openai-internal-codex-residency"] = resolved.auth.residency;
		}
		if (resolved.auth.isFedrampAccount) {
			headers["X-OpenAI-Fedramp"] = "true";
		}
		return {
			baseUrl: trimTrailingSlash(
				input.codexBaseUrl ?? CODEX_CHATGPT_BACKEND_BASE_URL,
			),
			headers,
			codexJsonImages: true,
		};
	}
	if (input.provider.authSource === "unavailable") {
		throw new ImageGenerationError({
			code: "image_auth_unavailable",
			message:
				"OpenAI image generation is disabled because OpenAI authentication is not enabled in Settings.",
			retryable: false,
		});
	}
	let apiKey: string | undefined;
	if (input.provider.authSource === "api_key") {
		apiKey = input.provider.apiKey?.trim() || undefined;
	} else if (input.provider.authSource === "api_key_env") {
		const envName = input.provider.apiKeyEnv.trim();
		apiKey = envName ? input.readEnv(envName)?.trim() : undefined;
	} else {
		throw new ImageGenerationError({
			code: "image_auth_unavailable",
			message:
				"OpenAI image generation requires an authorized authentication method in Settings.",
			retryable: false,
		});
	}
	if (!apiKey) {
		throw new ImageGenerationError({
			code: "image_auth_unavailable",
			message:
				"OpenAI image generation requires an API Key. Enter it in Settings.",
			retryable: false,
		});
	}
	return {
		baseUrl: trimTrailingSlash(input.apiBaseUrl ?? OPENAI_API_BASE_URL),
		headers: { authorization: `Bearer ${apiKey}` },
		codexJsonImages: false,
	};
}

function imageJsonRequest(
	request: ImageGenerationBackendRequest,
	edit: boolean,
): Record<string, unknown> {
	return {
		model: request.model,
		output_format: "png",
		prompt: request.prompt,
		background: "auto",
		quality: "auto",
		size: "auto",
		...(edit
			? {
					images: request.references.map((reference) => ({
						image_url: `data:${reference.mime};base64,${Buffer.from(reference.bytes).toString("base64")}`,
					})),
				}
			: {}),
	};
}

function imageEditForm(request: ImageGenerationBackendRequest): FormData {
	const form = new FormData();
	form.set("model", request.model);
	form.set("output_format", "png");
	form.set("prompt", request.prompt);
	form.set("background", "auto");
	form.set("quality", "auto");
	form.set("size", "auto");
	for (const reference of request.references) {
		const blobBytes = reference.bytes.buffer.slice(
			reference.bytes.byteOffset,
			reference.bytes.byteOffset + reference.bytes.byteLength,
		) as ArrayBuffer;
		form.append(
			"image[]",
			new Blob([blobBytes], { type: reference.mime }),
			reference.name,
		);
	}
	return form;
}

async function readBoundedResponseText(
	response: Response,
	maxBytes: number,
): Promise<string> {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) {
		throw responseTooLarge(maxBytes);
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			total += next.value.byteLength;
			if (total > maxBytes) throw responseTooLarge(maxBytes);
			chunks.push(next.value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

function responseTooLarge(maxBytes: number): ImageGenerationError {
	return new ImageGenerationError({
		code: "image_response_too_large",
		message: `OpenAI image response exceeded ${maxBytes} bytes.`,
		retryable: false,
	});
}

function parseResponseObject(text: string): Record<string, unknown> {
	try {
		const value = JSON.parse(text) as unknown;
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			throw new Error("not an object");
		}
		return value as Record<string, unknown>;
	} catch {
		throw new ImageGenerationError({
			code: "image_response_invalid",
			message: "OpenAI image response was not valid JSON.",
			retryable: false,
		});
	}
}

function providerErrorMessage(
	payload: Record<string, unknown>,
	status: number,
): string {
	const error = payload.error;
	const message =
		error && typeof error === "object" && !Array.isArray(error)
			? (error as Record<string, unknown>).message
			: undefined;
	return typeof message === "string" && message.trim()
		? message.trim().slice(0, 800)
		: `OpenAI image request failed with HTTP ${status}.`;
}

function decodeImageResponse(
	payload: Record<string, unknown>,
): ImageGenerationBackendResult {
	const data = payload.data;
	const first = Array.isArray(data) ? data[0] : undefined;
	const encoded =
		first && typeof first === "object" && !Array.isArray(first)
			? (first as Record<string, unknown>).b64_json
			: undefined;
	if (typeof encoded !== "string" || !isNormalizedBase64(encoded)) {
		throw new ImageGenerationError({
			code: "image_response_missing_data",
			message: "OpenAI image response did not contain valid image data.",
			retryable: false,
		});
	}
	const estimatedBytes = Math.floor((encoded.length * 3) / 4);
	if (estimatedBytes > IMAGE_OUTPUT_MAX_BYTES) {
		throw new ImageGenerationError({
			code: "image_output_too_large",
			message: `Generated image exceeded ${IMAGE_OUTPUT_MAX_BYTES} bytes.`,
			retryable: false,
		});
	}
	const bytes = Uint8Array.from(Buffer.from(encoded, "base64"));
	if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_OUTPUT_MAX_BYTES) {
		throw new ImageGenerationError({
			code: "image_output_too_large",
			message: "Generated image size is outside the supported limit.",
			retryable: false,
		});
	}
	if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
		throw new ImageGenerationError({
			code: "image_output_invalid",
			message: "OpenAI image response was not a PNG image.",
			retryable: false,
		});
	}
	return { mime: "image/png", bytes };
}

function isNormalizedBase64(value: string): boolean {
	return (
		value.length > 0 &&
		value.length % 4 === 0 &&
		/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
			value,
		)
	);
}

function trimTrailingSlash(value: string): string {
	return value.replace(/\/+$/, "");
}

function defaultFetch(
	input: string | URL,
	init?: RequestInit,
): Promise<Response> {
	if (typeof fetch !== "function") {
		throw new Error("Global fetch is not available in this runtime.");
	}
	return fetch(input, init);
}
