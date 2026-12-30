import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { applyRemoteModelLimits, clearRemoteModelLimits, mergeRemoteModelLimits, resolveModelLimits } from "../../../../../core";
import { fetchCodexModelCatalog, parseCodexModelCatalog, readCodexModelCatalogCache } from "../../../../../codexAccount";

const catalogBody = {
	models: [
		{ slug: "gpt-6-astra", context_window: 272_000, max_context_window: 872_000, auto_compact_token_limit: null,
			supports_reasoning_summary_parameter: true, truncation_policy: { mode: "tokens", limit: 10_000 }, visibility: "list" },
		{ slug: "gpt-5.5", context_window: 272_000, auto_compact_token_limit: 200_000, supports_reasoning_summary_parameter: false,
			truncation_policy: { mode: "bytes", limit: 40_000 } },
		{ slug: "", context_window: 1 },
		{ display_name: "no slug" },
	],
};

describe("Codex model catalog", () => {
	it("maps backend fields to Nimblings limit fields and skips entries without a slug", () => {
		expect(parseCodexModelCatalog(catalogBody)).toEqual([
			{ model_id: "gpt-6-astra", context_window: 272_000, tool_output_token_limit: 10_000, supports_reasoning_summaries: true },
			{ model_id: "gpt-5.5", context_window: 272_000, supports_reasoning_summaries: false, compact_percent: (200_000 / 272_000) * 100 },
		]);
		expect(parseCodexModelCatalog({ models: "nope" })).toEqual([]);
		expect(parseCodexModelCatalog(null)).toEqual([]);
	});

	it("fetches the catalog with the ChatGPT login headers and feeds the remote limits layer", async () => {
		const codexHome = writeCodexAuthHome();
		let seen: { url: string; headers: Record<string, string> } | undefined;
		const result = await fetchCodexModelCatalog({
			codexHome,
			fetch: async (input, init) => {
				seen = { url: String(input), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)) };
				return new Response(JSON.stringify(catalogBody), { status: 200, headers: { "content-type": "application/json", etag: 'W/"abc"' } });
			},
		});
		expect(result).toMatchObject({ ok: true, etag: 'W/"abc"' });
		expect(seen?.url).toBe("https://chatgpt.com/backend-api/codex/models?client_version=0.166.0");
		expect(seen?.headers.authorization).toBe("Bearer codex-access-token");
		expect(seen?.headers["ChatGPT-Account-ID"]).toBe("account-codex");
		if (!result.ok) throw new Error(result.message);
		try {
			applyRemoteModelLimits(result.models);
			expect(resolveModelLimits({ provider_id: "openai", model_id: "gpt-6-astra" })).toMatchObject({
				context_window: 272_000, tool_output_token_limit: 10_000, max_output_tokens: 128_000, source: "remote",
			});
			// Settings may shrink below the catalog but are capped at the catalog's capability.
			expect(resolveModelLimits({ model_id: "gpt-6-astra" }, { "gpt-6-astra": { context_window: 200_000 } })).toMatchObject({ context_window: 200_000, source: "settings" });
			// Settings cannot carry a window any more; an explicit host override is taken as given.
			expect(resolveModelLimits({ model_id: "gpt-6-astra" }, { "gpt-6-astra": { context_window: 900_000 } })).toMatchObject({ context_window: 900_000, source: "settings" });
		} finally {
			clearRemoteModelLimits();
		}
	});

	it("reports HTTP, body and login failures without throwing", async () => {
		const codexHome = writeCodexAuthHome();
		await expect(fetchCodexModelCatalog({ codexHome, fetch: async () => new Response("denied", { status: 401 }) }))
			.resolves.toEqual({ ok: false, message: "Model catalog request returned HTTP 401." });
		await expect(fetchCodexModelCatalog({ codexHome, fetch: async () => new Response("<html>", { status: 200 }) }))
			.resolves.toEqual({ ok: false, message: "Model catalog response was not JSON." });
		await expect(fetchCodexModelCatalog({ codexHome, fetch: async () => new Response(JSON.stringify({ models: [] }), { status: 200 }) }))
			.resolves.toEqual({ ok: false, message: "Model catalog response listed no models." });
		await expect(fetchCodexModelCatalog({ codexHome, fetch: async () => { throw new Error("offline"); } }))
			.resolves.toEqual({ ok: false, message: "Model catalog request failed: offline" });
		const missingLogin = await fetchCodexModelCatalog({ codexHome: mkdtempSync(join(tmpdir(), "nimblings-no-codex-")), fetch: async () => new Response("{}") });
		expect(missingLogin.ok).toBe(false);
	});

	it("parses supported_reasoning_levels and default_reasoning_level and falls back to local models_cache.json", () => {
		const codexHome = mkdtempSync(join(tmpdir(), "nimblings-codex-cache-"));
		writeFileSync(
			join(codexHome, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.2-sol",
						context_window: 500_000,
						default_reasoning_level: "medium",
						supported_reasoning_levels: [
							{ effort: "low", description: "Fast" },
							{ effort: "medium", description: "Balanced" },
							{ effort: "high", description: "Deep" },
							{ effort: "xhigh", description: "Extra" },
							{ effort: "max", description: "Max" },
							{ effort: "ultra", description: "Ultra" },
							{ effort: "hyper", description: "Unknown tier filtered out" },
						],
					},
					{
						slug: "plain-model",
						context_window: 128_000,
						supported_reasoning_levels: [],
					},
				],
			}),
			"utf8",
		);
		const cached = readCodexModelCatalogCache({ codexHome });
		expect(cached).toEqual({
			ok: true,
			models: [
				{
					model_id: "gpt-6.2-sol",
					context_window: 500_000,
					supports_reasoning_effort: true,
					supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
					default_reasoning_effort: "medium",
				},
				{
					model_id: "plain-model",
					context_window: 128_000,
					supports_reasoning_effort: false,
					supported_reasoning_efforts: [],
				},
			],
		});
		if (!cached.ok) throw new Error(cached.message);
		try {
			applyRemoteModelLimits([{ model_id: "other-provider-model", context_window: 200_000 }]);
			mergeRemoteModelLimits(cached.models, "openai");
			mergeRemoteModelLimits(
				[
					{
						model_id: "gpt-6.2-sol",
						context_window: 1_000_000,
						supported_reasoning_efforts: ["low", "medium", "high"],
						default_reasoning_effort: "high",
					},
				],
				"sample-gateway",
			);
			expect(resolveModelLimits({ model_id: "other-provider-model" }).context_window).toBe(200_000);
			expect(resolveModelLimits({ provider_id: "openai", model_id: "gpt-6.2-sol" })).toMatchObject({
				context_window: 500_000,
				supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
				default_reasoning_effort: "medium",
			});
			expect(resolveModelLimits({ provider_id: "sample-gateway", model_id: "gpt-6.2-sol" })).toMatchObject({
				context_window: 1_000_000,
				supported_reasoning_efforts: ["low", "medium", "high"],
				default_reasoning_effort: "high",
			});
		} finally {
			clearRemoteModelLimits();
		}
	});
});

function writeCodexAuthHome(): string {
	const codexHome = mkdtempSync(join(tmpdir(), "nimblings-model-catalog-codex-"));
	writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
		auth_mode: "chatgpt", OPENAI_API_KEY: null,
		tokens: { access_token: "codex-access-token", refresh_token: "codex-refresh-token", account_id: "account-codex",
			id_token: { chatgpt_account_id: "account-codex", chatgpt_data_residency: "us", chatgpt_account_is_fedramp: false, raw_jwt: "id-token" } },
		last_refresh: "2026-10-02T00:00:00.000Z",
	}), "utf8");
	return codexHome;
}
