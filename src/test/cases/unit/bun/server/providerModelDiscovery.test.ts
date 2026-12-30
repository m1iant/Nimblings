import { describe, expect, it } from "vitest";
import { resolveFallbackReasoningEffort } from "../../../../../core";
import {
	attachCapabilitiesToModelOption,
	fetchLiteLlmCapabilities,
	parseAnthropicModelsResponse,
	parseLiteLlmModelGroupInfo,
	parseLiteLlmModelInfo,
} from "../../../../../server/settings/providerModelDiscovery";

describe("Provider model capability discovery", () => {
	it("parses Anthropic /v1/models capabilities.effort, vision, and token limits", () => {
		const parsed = parseAnthropicModelsResponse({
			data: [
				{
					id: "claude-opus-5-5",
					display_name: "Claude Opus 5.5",
					max_input_tokens: 1_000_000,
					max_tokens: 128_000,
					capabilities: {
						image_input: { supported: true },
						effort: {
							supported: true,
							low: { supported: true },
							medium: { supported: true },
							high: { supported: true },
							xhigh: { supported: true },
							max: { supported: true },
						},
					},
				},
				{
					id: "claude-legacy",
					display_name: "Claude Legacy",
					capabilities: {
						image_input: { supported: false },
						effort: { supported: false },
					},
				},
			],
		});
		expect(parsed.models).toEqual([
			{
				value: "claude-opus-5-5",
				label: "Claude Opus 5.5",
				supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
				default_reasoning_effort: "medium",
			},
			{
				value: "claude-legacy",
				label: "Claude Legacy",
				supported_reasoning_efforts: [],
			},
		]);
		expect(parsed.capabilities[0]).toMatchObject({
			model_id: "claude-opus-5-5",
			context_window: 1_000_000,
			max_output_tokens: 128_000,
			image_input: true,
			supports_reasoning_effort: true,
			supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
		});
	});

	it("merges LiteLLM /model_group/info supported efforts with /v1/model/info defaults", async () => {
		const requestedUrls: string[] = [];
		const caps = await fetchLiteLlmCapabilities({
			baseUrl: "https://gateway.example.com/v1",
			headers: { authorization: "Bearer test" },
			signal: new AbortController().signal,
			fetch: async (url) => {
				requestedUrls.push(url);
				if (url === "https://gateway.example.com/model_group/info") {
					return new Response(
						JSON.stringify({
							data: [
								{
									model_group: "sample/catalog/demo-gemini-pro",
									max_input_tokens: 1_048_576,
									max_output_tokens: 1_048_576,
									supports_vision: true,
									supports_reasoning: true,
									supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
								},
								{
									model_group: "us/azure/openai/gpt-5.4",
									supports_reasoning: true,
									supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
								},
								{
									model_group: "plain-chat",
									supports_reasoning: false,
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (url === "https://gateway.example.com/v1/model/info") {
					return new Response(
						JSON.stringify({
							data: [
								{
									model_name: "us/azure/openai/gpt-5.4",
									model_info: {
										supports_reasoning: true,
										default_reasoning_effort: "none",
									},
								},
								{
									model_name: "fallback-only-model",
									model_info: {
										supports_reasoning: true,
										reasoning_effort_levels: ["low", "high", "max"],
										default_reasoning_effort: "high",
									},
								},
							],
						}),
						{ status: 200 },
					);
				}
				return new Response("not found", { status: 404 });
			},
		});
		expect(requestedUrls).toEqual([
			"https://gateway.example.com/model_group/info",
			"https://gateway.example.com/v1/model/info",
		]);
		expect(caps.get("sample/catalog/demo-gemini-pro")).toMatchObject({
			context_window: 1_048_576,
			max_output_tokens: 1_048_576,
			image_input: true,
			supports_reasoning_effort: true,
			supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
		});
		expect(caps.get("us/azure/openai/gpt-5.4")).toMatchObject({
			supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
			default_reasoning_effort: "none",
		});
		expect(caps.get("plain-chat")).toMatchObject({
			supports_reasoning_effort: false,
			supported_reasoning_efforts: [],
		});
		expect(caps.get("fallback-only-model")).toMatchObject({
			supported_reasoning_efforts: ["low", "high", "max"],
			default_reasoning_effort: "high",
		});
	});

	it("returns empty map cleanly when gateway does not expose LiteLLM endpoints", async () => {
		const caps = await fetchLiteLlmCapabilities({
			baseUrl: "https://plain-openai.example.com/v1",
			headers: { authorization: "Bearer test" },
			signal: new AbortController().signal,
			fetch: async () => new Response("not found", { status: 404 }),
		});
		expect(caps.size).toBe(0);
		expect(parseLiteLlmModelGroupInfo(null).size).toBe(0);
		expect(parseLiteLlmModelInfo(null).size).toBe(0);
	});

	it("defaults to medium when supported, else the middle active tier, while preserving explicit provider defaults", () => {
		expect(resolveFallbackReasoningEffort(["none", "low", "medium", "high", "xhigh"])).toBe("medium");
		expect(resolveFallbackReasoningEffort(["low", "high", "max"])).toBe("high");
		expect(resolveFallbackReasoningEffort(["none", "low", "high", "max"])).toBe("high");
		expect(resolveFallbackReasoningEffort(["low", "high"])).toBe("low");
		expect(resolveFallbackReasoningEffort([])).toBeUndefined();
		expect(resolveFallbackReasoningEffort(undefined)).toBeUndefined();

		expect(
			attachCapabilitiesToModelOption(
				{ value: "m1", label: "m1" },
				{ supported_reasoning_efforts: ["low", "high", "max"] },
			),
		).toEqual({
			value: "m1",
			label: "m1",
			supported_reasoning_efforts: ["low", "high", "max"],
			default_reasoning_effort: "high",
		});
		expect(
			attachCapabilitiesToModelOption(
				{ value: "m2", label: "m2" },
				{ supported_reasoning_efforts: ["none", "low", "medium", "high"], default_reasoning_effort: "none" },
			),
		).toEqual({
			value: "m2",
			label: "m2",
			supported_reasoning_efforts: ["none", "low", "medium", "high"],
			default_reasoning_effort: "none",
		});
	});
});
