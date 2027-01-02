import {
	DEFAULT_IMAGE_API_BASE_URL,
	type ResolvedImageGenerationConfig,
	type ResolvedModelRuntimeConfig,
} from "../../config";
import { createModelProxyFetch } from "../../model";
import {
	createConfiguredOpenAiImageBackend,
	createImageGenerationToolHandler,
	type ImageGenerationBackend,
	type ToolRuntimeCapabilityInput,
} from "../../tools";

export type CreateProductImageRuntimeCapabilitiesInput = Readonly<{
	modelRuntimeConfig?: ResolvedModelRuntimeConfig;
	imageGenerationConfig?: ResolvedImageGenerationConfig;
	liveProviderCalls: boolean;
	replayMode?: boolean;
	workspaceRoot: string;
	backend?: ImageGenerationBackend;
}>;

export function createProductImageRuntimeCapabilities(
	input: CreateProductImageRuntimeCapabilitiesInput,
): ToolRuntimeCapabilityInput[] {
	const resolved = resolveImageGenerationCapability(input);
	return [
		resolved.backend
			? {
					capability_id: resolved.capabilityId,
					display_name: "OpenAI image generation and editing",
					status: "enabled",
					phase: "phase2",
					handlers: [
						createImageGenerationToolHandler({
							backend: resolved.backend,
							workspaceRoot: input.workspaceRoot,
							model: input.imageGenerationConfig?.model,
						}),
					],
				}
			: {
					capability_id: "runtime.image.openai",
					display_name: "OpenAI image generation and editing",
					status: "unavailable",
					phase: "phase2",
					reason: resolved.reason,
				},
	];
}

function resolveImageGenerationCapability(
	input: CreateProductImageRuntimeCapabilitiesInput,
):
	| {
			backend: ImageGenerationBackend;
			capabilityId: string;
	  }
	| { backend?: undefined; reason: string } {
	if (input.replayMode) {
		return {
			reason:
				"Image generation is unavailable during Replay unless an exact durable result already exists.",
		};
	}
	if (input.imageGenerationConfig?.enabled === false)
		return { reason: "Image generation is disabled in settings." };
	if (input.backend) {
		return {
			backend: input.backend,
			capabilityId: "runtime.image.injected",
		};
	}
	if (!input.liveProviderCalls) {
		return {
			reason:
				"Image generation is unavailable because live provider calls are disabled.",
		};
	}
	const runtime = input.modelRuntimeConfig;
	const provider = runtime?.providers.openai;
	if (!runtime || !provider) {
		return {
			reason:
				"Image generation is unavailable because the OpenAI provider is not configured.",
		};
	}
	if (provider.authSource === "unavailable") {
		return {
			reason:
				provider.unavailableReason ??
				"Image generation is unavailable because OpenAI authentication is not enabled.",
		};
	}
	const hasOpenAiSelection = [
		runtime.selections.flow_runtime,
		runtime.selections.captain_graph_generator,
		runtime.selections.nimbling_agent,
	].some((selection) => selection.providerId === "openai");
	if (!hasOpenAiSelection) {
		return {
			reason:
				"Image generation is unavailable because no selected ModelCall uses OpenAI.",
		};
	}
	if (input.imageGenerationConfig?.authBlocked) {
		return {
			reason:
				"Image generation endpoint was overridden in project config without matching project-scoped OpenAI credentials.",
		};
	}
	if (
		provider.authSource === "codex_chatgpt" &&
		input.imageGenerationConfig?.apiBaseUrl &&
		input.imageGenerationConfig.apiBaseUrl !== DEFAULT_IMAGE_API_BASE_URL
	) {
		return {
			reason: "A custom image endpoint requires API key authentication.",
		};
	}
	return {
		backend: createConfiguredOpenAiImageBackend({
			provider,
			fetch: createModelProxyFetch(provider.effectiveProxy),
			apiBaseUrl: input.imageGenerationConfig?.apiBaseUrl,
			authBlocked: input.imageGenerationConfig?.authBlocked,
		}),
		capabilityId: "runtime.image.openai_images",
	};
}
