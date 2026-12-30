import type { ConfigDiagnostic } from "./configDiagnostic";
import { isConfigRecord } from "./configFiles";

export type ImageGenerationModel = string;
export const DEFAULT_IMAGE_API_BASE_URL = "https://api.openai.com/v1";
export type ResolvedImageGenerationConfig = {
	enabled: boolean;
	model: ImageGenerationModel;
	apiBaseUrl: string;
	authBlocked?: boolean;
};
export const DEFAULT_IMAGE_GENERATION_CONFIG: ResolvedImageGenerationConfig = {
	enabled: true,
	model: "gpt-image-2",
	apiBaseUrl: DEFAULT_IMAGE_API_BASE_URL,
};

export function validImageGenerationModel(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value)
	);
}

export function validImageApiBaseUrl(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 2048) return false;
	try {
		const url = new URL(value);
		return (
			["http:", "https:"].includes(url.protocol) &&
			!!url.hostname &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash
		);
	} catch {
		return false;
	}
}

export function resolveImageGenerationConfig(value: unknown): {
	config: ResolvedImageGenerationConfig;
	diagnostics: ConfigDiagnostic[];
} {
	const config = { ...DEFAULT_IMAGE_GENERATION_CONFIG };
	const diagnostics: ConfigDiagnostic[] = [];
	const invalid = (field: string, message: string) =>
		diagnostics.push({
			code: "image_generation.invalid",
			path: field,
			message,
		});
	if (value === undefined) return { config, diagnostics };
	if (!isConfigRecord(value)) {
		invalid("image_generation", "Image generation settings must be an object.");
		return { config: { ...config, enabled: false }, diagnostics };
	}
	if (value.enabled !== undefined) {
		if (typeof value.enabled === "boolean") config.enabled = value.enabled;
		else
			invalid(
				"image_generation.enabled",
				"Image generation enabled must be a boolean.",
			);
	}
	if (value.model !== undefined) {
		if (validImageGenerationModel(value.model))
			config.model = value.model as ImageGenerationModel;
		else
			invalid(
				"image_generation.model",
				"Enter an OpenAI Images-compatible model identifier.",
			);
	}
	if (value.api_base_url !== undefined) {
		if (validImageApiBaseUrl(value.api_base_url))
			config.apiBaseUrl = value.api_base_url.replace(/\/+$/, "");
		else
			invalid(
				"image_generation.api_base_url",
				"Image API base URL must be an HTTP(S) URL without credentials, query or fragment.",
			);
	}
	if (diagnostics.length) config.enabled = false;
	return { config, diagnostics };
}
