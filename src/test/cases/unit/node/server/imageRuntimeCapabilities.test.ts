import { describe, expect, it } from "vitest";

import { buildCaptainToolRequestSet, createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import {
	resolveDefaultProductModelRuntimeConfig,
	type ResolvedModelRuntimeConfig,
} from "../../../../../config";
import {
	IMAGE_GENERATION_TOOL_ID,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { createProductImageRuntimeCapabilities } from "../../../../../server/settings/imageRuntimeCapabilities";

describe("product image runtime capability", () => {
	it("passes a configured model to the backend and records the actual model in its result", async () => {
		let requestedModel = "";
		const capability = createProductImageRuntimeCapabilities({
			workspaceRoot: process.cwd(),
			liveProviderCalls: false,
			imageGenerationConfig: {
				enabled: true,
				model: "configured-image-model",
				apiBaseUrl: "https://api.openai.com/v1",
			},
			backend: {
				async render(request) {
					requestedModel = request.model;
					return {
						mime: "image/png",
						bytes: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
					};
				},
			},
		})[0];
		const service = createToolInvocationService({
			registry: createToolRegistry(capability?.handlers ?? []),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const result = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: { prompt: "Test" },
			surface: "test",
			provenance: {},
		});
		expect(requestedModel).toBe("configured-image-model");
		expect(result.result).toMatchObject({
			ok: true,
			structured: { model: "configured-image-model" },
		});
	});

	it("honors disabled settings and fails closed for a custom endpoint with Codex login", () => {
		const base = {
			modelRuntimeConfig: resolveDefaultProductModelRuntimeConfig(),
			workspaceRoot: process.cwd(),
			liveProviderCalls: true,
		};
		expect(
			createProductImageRuntimeCapabilities({
				...base,
				imageGenerationConfig: {
					enabled: false,
					model: "gpt-image-2",
					apiBaseUrl: "https://api.openai.com/v1",
				},
			})[0],
		).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("disabled in settings"),
		});
		expect(
			createProductImageRuntimeCapabilities({
				...base,
				imageGenerationConfig: {
					enabled: true,
					model: "gpt-image-2",
					apiBaseUrl: "https://images.example/v1",
				},
			})[0],
		).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("requires API key"),
		});
	});

	it("registers the Codex-style image function tool for the default OpenAI runtime", () => {
		const [capability] = createProductImageRuntimeCapabilities({
			modelRuntimeConfig: resolveDefaultProductModelRuntimeConfig(),
			liveProviderCalls: true,
			workspaceRoot: process.cwd(),
		});

		expect(capability).toMatchObject({
			capability_id: "runtime.image.openai_images",
			status: "enabled",
			phase: "phase2",
			handlers: [
				{
					spec: {
						tool_id: IMAGE_GENERATION_TOOL_ID,
						kind: "image",
						namespace: "image_gen",
						mutating: true,
					},
				},
			],
		});
		const handler = capability?.handlers?.[0];
		if (!handler) throw new Error("Expected image Tool handler.");
		const service = createToolInvocationService({
			registry: createToolRegistry([handler]),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const captainToolSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy: createCaptainEffectivePolicy(),
			fileSystem: { defaultCwd: process.cwd() },
			model: { provider_id: "openai", model_id: "gpt-5.6" },
		});
		expect(captainToolSet.visibleToolIds.has(IMAGE_GENERATION_TOOL_ID)).toBe(true);
		expect(captainToolSet.modelTools).toEqual([
			expect.objectContaining({
				id: IMAGE_GENERATION_TOOL_ID,
				kind: "image",
			}),
		]);
	});

	it("keeps the tool unavailable when live calls are disabled or Replay owns execution", () => {
		const runtime = resolveDefaultProductModelRuntimeConfig();
		const disabled = createProductImageRuntimeCapabilities({
			modelRuntimeConfig: runtime,
			liveProviderCalls: false,
			workspaceRoot: process.cwd(),
		});
		const replay = createProductImageRuntimeCapabilities({
			modelRuntimeConfig: runtime,
			liveProviderCalls: true,
			replayMode: true,
			workspaceRoot: process.cwd(),
		});

		expect(disabled[0]).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("live provider calls are disabled"),
		});
		expect(replay[0]).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("Replay"),
		});
	});

	it("does not expose an OpenAI image tool when no selected ModelCall uses OpenAI", () => {
		const base = resolveDefaultProductModelRuntimeConfig();
		const anthropicOnly: ResolvedModelRuntimeConfig = {
			...base,
			providers: {
				...base.providers,
				anthropic: {
					providerId: "anthropic",
					modelId: "claude-sonnet-4-20250514",
					apiKeyEnv: "ANTHROPIC_API_KEY",
					authSource: "api_key_env",
				},
			},
			selections: {
				nimbling_agent: {
					slot: "nimbling_agent",
					providerId: "anthropic",
					modelId: "claude-sonnet-4-20250514",
					model: {
						provider_id: "anthropic",
						model_id: "claude-sonnet-4-20250514",
					},
				},
				flow_runtime: {
					slot: "flow_runtime",
					providerId: "anthropic",
					modelId: "claude-sonnet-4-20250514",
					model: {
						provider_id: "anthropic",
						model_id: "claude-sonnet-4-20250514",
					},
				},
				captain_graph_generator: {
					slot: "captain_graph_generator",
					providerId: "anthropic",
					modelId: "claude-sonnet-4-20250514",
					model: {
						provider_id: "anthropic",
						model_id: "claude-sonnet-4-20250514",
					},
				},
			},
		};

		expect(
			createProductImageRuntimeCapabilities({
				modelRuntimeConfig: anthropicOnly,
				liveProviderCalls: true,
				workspaceRoot: process.cwd(),
			})[0],
		).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("no selected ModelCall uses OpenAI"),
		});
	});

	it("allows an explicit injected offline backend without live provider calls", () => {
		const capability = createProductImageRuntimeCapabilities({
			liveProviderCalls: false,
			workspaceRoot: process.cwd(),
			backend: {
				async render() {
					return {
						mime: "image/png",
						bytes: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
					};
				},
			},
		})[0];

		expect(capability).toMatchObject({
			capability_id: "runtime.image.injected",
			status: "enabled",
		});
	});
});
