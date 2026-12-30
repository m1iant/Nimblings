import { describe, expect, it } from "vitest";
import {
	applyHostModelLimits,
	applyRemoteModelLimits,
	applySettingsModelLimits,
	clearRemoteModelLimits,
	listRemoteProviderModelIds,
	replaceRemoteProviderModels,
	modelCompactionThreshold,
	modelInputTokenBudget,
	outputReserveTokens,
	parseModelLimitsOverrides,
	resolveModelLimits,
	toolOutputByteLimit,
	TOOL_OUTPUT_BYTE_HARD_CAP,
	UNKNOWN_MODEL_LIMITS,
} from "../../../../../core";
import { openAiResponsesRequestBody } from "../../../../../model/providers/openai/responsesRequestBody";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import { parseCodexModelCatalog } from "../../../../../codexAccount/codexModelCatalog";

describe("per-model limits table", () => {
	it("removes stale IDs and capabilities only for the refreshed provider", () => {
		try {
			replaceRemoteProviderModels("sample-a", [{ model_id: "old" }, { model_id: "shared", context_window: 8192 }]);
			replaceRemoteProviderModels("sample-b", [{ model_id: "shared", context_window: 16384 }]);
			replaceRemoteProviderModels("sample-a", [{ model_id: "shared" }]);
			expect(listRemoteProviderModelIds("sample-a")).toEqual(["shared"]);
			expect(resolveModelLimits({ provider_id: "sample-a", model_id: "shared" }).context_window).toBe(UNKNOWN_MODEL_LIMITS.context_window);
			expect(resolveModelLimits({ provider_id: "sample-b", model_id: "shared" }).context_window).toBe(16384);
			replaceRemoteProviderModels("sample-a", []);
			expect(listRemoteProviderModelIds("sample-a")).toBeUndefined();
		} finally {
			replaceRemoteProviderModels("sample-a", []);
			replaceRemoteProviderModels("sample-b", []);
		}
	});

	it.each([
		["gpt-6.2-sol", 500_000],
		["gpt-6.2-astra", 272_000],
		["gpt-6.1-terra", 500_000],
		["gpt-6-luna", 272_000],
		["claude-opus-5-5", 1_000_000],
		["claude-sonnet-5-5", 1_000_000],
		["claude-haiku-5-5", 1_000_000],
		["claude-fable-5-2", 1_000_000],
	])("uses the built-in limits for %s", (modelId, contextWindow) => {
		expect(resolveModelLimits({ model_id: modelId })).toMatchObject({
			context_window: contextWindow,
			max_output_tokens: 128_000,
			image_input: true,
			matched_model_id: modelId,
		});
	});

	it("resolves exact ids and family prefixes from the built-in table", () => {
		const exact = resolveModelLimits({ provider_id: "openai", model_id: "gpt-6-astra" });
		expect(exact).toMatchObject({ context_window: 272_000, usable_percent: 95, compact_percent: 90, source: "builtin", matched_model_id: "gpt-6-astra", supports_reasoning_summaries: true });
		const family = resolveModelLimits({ provider_id: "openai", model_id: "gpt-5.6-sol-preview" });
		expect(family).toMatchObject({ context_window: 272_000, source: "builtin", matched_model_id: "gpt-5.6-sol" });
		const claude = resolveModelLimits({ provider_id: "anthropic", model_id: "claude-sonnet-4-6" });
		expect(claude).toMatchObject({ context_window: 200_000, max_output_tokens: 64_000, supports_reasoning_effort: false });
		// A longer id that only shares a prefix without a boundary must not match a shorter family.
		expect(resolveModelLimits({ model_id: "gpt-55" }).source).toBe("default_unknown");
	});

	it("falls back to conservative defaults for unknown models and labels the source", () => {
		const unknown = resolveModelLimits({ provider_id: "fake", model_id: "deterministic" });
		expect(unknown).toMatchObject({ ...UNKNOWN_MODEL_LIMITS, source: "default_unknown", matched_model_id: "deterministic" });
	});

	it("applies overrides on top of the matched table entry", () => {
		const limits = resolveModelLimits({ model_id: "gpt-5.6-sol" }, { "gpt-5.6": { context_window: 300_000, compact_percent: 80 } });
		expect(limits).toMatchObject({ context_window: 300_000, compact_percent: 80, max_output_tokens: 128_000, source: "settings" });
		const unknownOverride = resolveModelLimits({ model_id: "house-model" }, { "house-model": { context_window: 50_000 } });
		expect(unknownOverride).toMatchObject({ context_window: 50_000, max_output_tokens: UNKNOWN_MODEL_LIMITS.max_output_tokens, source: "settings" });
		expect(() => resolveModelLimits({ model_id: "gpt-5.6" }, { "gpt-5.6": { context_window: 10 } })).toThrow(/context_window/);
		expect(() => resolveModelLimits({ model_id: "gpt-5.6" }, { "gpt-5.6": { compact_percent: 100 } })).toThrow(/compact_percent/);
	});

	it("takes the window from the remote catalog and keeps built-in fields it does not mention", () => {
		try {
			applyRemoteModelLimits([{ model_id: "gpt-6-astra", context_window: 300_000, tool_output_token_limit: 12_000 }]);
			expect(resolveModelLimits({ model_id: "gpt-6-astra" })).toMatchObject({
				context_window: 300_000, tool_output_token_limit: 12_000, max_output_tokens: 128_000, source: "remote",
			});
			expect(resolveModelLimits({ model_id: "gpt-6-astra" }, { "gpt-6-astra": { compact_percent: 80 } }))
				.toMatchObject({ context_window: 300_000, compact_percent: 80, source: "settings" });
		} finally {
			clearRemoteModelLimits();
		}
		expect(resolveModelLimits({ model_id: "gpt-6-astra" }).source).toBe("builtin");
	});

	it("reads the Codex catalog window, usable share and compaction point like Codex does", () => {
		const parsed = parseCodexModelCatalog({ models: [
			{ slug: "gpt-6.1-sol", context_window: 500_000, max_context_window: 872_000, effective_context_window_percent: 95, truncation_policy: { mode: "tokens", limit: 10_000 }, support_verbosity: true, default_verbosity: "low" },
			{ slug: "only-max", max_context_window: 400_000, auto_compact_token_limit: 300_000 },
		] });
		expect(parsed).toEqual([
			{ model_id: "gpt-6.1-sol", context_window: 500_000, usable_percent: 95, tool_output_token_limit: 10_000, default_verbosity: "low" },
			{ model_id: "only-max", context_window: 400_000, compact_percent: 75 },
		]);
	});

	it("derives budget, compaction threshold, output reserve and tool byte cap", () => {
		const limits = resolveModelLimits({ model_id: "gpt-5.6" });
		expect(outputReserveTokens(limits)).toBe(68_000); // min(128K, window / 4)
		expect(outputReserveTokens(limits, 8_192)).toBe(8_192);
		// An explicit request cap never exceeds the model's own output cap.
		expect(outputReserveTokens(limits, 200_000)).toBe(128_000);
		// The budget is the usable 95 % of the window unless the output reserve needs more room.
		expect(modelInputTokenBudget(limits)).toBe(204_000);
		expect(modelInputTokenBudget(limits, 8_192)).toBe(258_400);
		// Compaction fires at 90 % of the window, and 5 % of the window below the budget.
		expect(modelCompactionThreshold(limits)).toBe(190_400);
		expect(modelCompactionThreshold(limits)).toBeLessThan(modelInputTokenBudget(limits));
		expect(modelCompactionThreshold(limits, 8_192)).toBe(244_800);
		// A 500k catalog window under the same rules (gpt-6.1-sol in the Codex catalog).
		const large = resolveModelLimits({ model_id: "house" }, { house: { context_window: 500_000, max_output_tokens: 128_000 } });
		expect(modelInputTokenBudget(large)).toBe(375_000);
		expect(modelCompactionThreshold(large)).toBe(350_000);
		expect(toolOutputByteLimit(limits)).toBe(10_000);
		// The derived byte cap never exceeds the projection hard cap.
		expect(toolOutputByteLimit(resolveModelLimits({ model_id: "house" }, { house: { tool_output_token_limit: 100_000 } }))).toBe(TOOL_OUTPUT_BYTE_HARD_CAP);
		expect(toolOutputByteLimit(resolveModelLimits({ model_id: "house" }, { house: { tool_output_token_limit: 256 } }))).toBe(256);
	});

	it("uses the registered Settings layer when a caller passes no overrides", () => {
		try {
			applySettingsModelLimits({ "gpt-6-astra": { compact_percent: 60, usable_percent: 90 } });
			expect(resolveModelLimits({ model_id: "gpt-6-astra" })).toMatchObject({ context_window: 272_000, compact_percent: 60, usable_percent: 90, source: "settings" });
			// An explicit override argument adds to the registered layer instead of hiding it.
			expect(resolveModelLimits({ model_id: "gpt-6-astra" }, {})).toMatchObject({ compact_percent: 60, source: "settings" });
			expect(resolveModelLimits({ model_id: "gpt-6-astra" }, { "gpt-6-astra": { compact_percent: 50 } })).toMatchObject({ compact_percent: 50, usable_percent: 90 });
			// Each layer matches on its own: a family entry in Settings still applies under an exact explicit entry.
			applySettingsModelLimits({ "gpt-6": { usable_percent: 80 } });
			expect(resolveModelLimits({ model_id: "gpt-6-astra" }, { "gpt-6-astra": { compact_percent: 70 } })).toMatchObject({ usable_percent: 80, compact_percent: 70, source: "settings" });
			// The host layer (embedders, replay) sits above Settings and may still set an absolute window.
			applyHostModelLimits({ "gpt-6-astra": { context_window: 100_000, tool_output_token_limit: 2_000 } });
			expect(resolveModelLimits({ model_id: "gpt-6-astra" })).toMatchObject({ context_window: 100_000, tool_output_token_limit: 2_000, source: "settings" });
			applyHostModelLimits(undefined);
		} finally {
			applySettingsModelLimits(undefined);
		}
		expect(resolveModelLimits({ model_id: "gpt-6-astra" }).source).toBe("builtin");
	});

	it("sends the same output cap it reserves, so input budget plus output never exceed the window", () => {
		const limits = resolveModelLimits({ provider_id: "openai", model_id: "gpt-6-astra" });
		const request = { model: { provider_id: "openai", model_id: "gpt-6-astra" }, limits, input: [
			{ kind: "instruction", role_hint: "system", layer: "base_instructions", text: "Base.", priority: 1 },
			{ kind: "context", role_hint: "user", layer: "node_tasks", text: "Hi", priority: 5 },
		], provenance: { session_id: "s", conversation_id: "c", turn_id: "t", actor_id: "a" } } as never;
		const body = openAiResponsesRequestBody({ request } as never, createProviderToolMappings(undefined), { requireInstructions: true });
		expect(body.max_output_tokens).toBe(outputReserveTokens(limits));
		expect(modelInputTokenBudget(limits) + Number(body.max_output_tokens)).toBeLessThanOrEqual(limits.context_window);
		expect(body).not.toHaveProperty("text");
		// The catalog's default verbosity is sent like Codex does.
		const quiet = openAiResponsesRequestBody({ request: { ...(request as object), limits: { ...limits, default_verbosity: "low" } } } as never,
			createProviderToolMappings(undefined), { requireInstructions: true });
		expect(quiet.text).toEqual({ verbosity: "low" });
	});

	it("parses the Settings models map as percentages and rejects absolute windows", () => {
		const parsed = parseModelLimitsOverrides({
			"gpt-5.6": { compact_percent: 85, usable_percent: 95, supports_reasoning_summaries: true },
			"bad": { context_window: 300000, max_output_tokens: 10, compact_percent: 120, supports_reasoning_effort: "yes" },
			"not-object": 5,
		});
		expect(parsed.overrides["gpt-5.6"]).toEqual({ compact_percent: 85, usable_percent: 95, supports_reasoning_summaries: true });
		expect(parsed.overrides.bad).toEqual({});
		expect(parsed.diagnostics.map((d) => d.path).sort()).toEqual([
			"models.bad.compact_percent", "models.bad.context_window", "models.bad.max_output_tokens",
			"models.bad.supports_reasoning_effort", "models.not-object",
		]);
		expect(parseModelLimitsOverrides(undefined)).toEqual({ overrides: {}, diagnostics: [] });
		expect(parseModelLimitsOverrides([]).diagnostics[0]?.code).toBe("models.invalid");
	});
});
