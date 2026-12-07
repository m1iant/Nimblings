import { describe, expect, it } from "vitest";
import { resolveModelRuntimeConfig } from "../../../../../config/modelRuntimeConfig";
import { createRuntimeModelProviderAdapters } from "../../../../../model/adapterFactory";
import { generateAuxiliaryModelResponse } from "../../../../../model";

describe("configured direct API Keys", () => {
	for (const provider of ["openai", "anthropic"] as const) {
		it(`uses the saved ${provider} key for actual transport without environment setup`, async () => {
			const resolved = resolveModelRuntimeConfig({
				default_provider_id: provider,
				providers: {
					[provider]: {
						model_id: "test-model",
						api_key: "direct-test-key",
						auth_source: "api_key",
					},
				},
			});
			if (!resolved.ok) throw new Error("Invalid test config");
			let headers: Headers | undefined;
			const adapters = createRuntimeModelProviderAdapters({
				runtimeConfig: resolved.config,
				liveProviderCalls: true,
				readEnv: () => {
					throw new Error("Direct key must take precedence");
				},
				fetch: async (ignoredUrl, init) => {
					headers = new Headers(init?.headers);
					return new Response(
						provider === "openai"
							? 'data: {"type":"response.completed","response":{"id":"test","status":"completed"}}\n\n'
							: 'data: {"type":"message_stop"}\n\n',
						{ status: 200 },
					);
				},
			});
			const result = await generateAuxiliaryModelResponse(adapters, {
				request: {
					model: { provider_id: provider, model_id: "test-model" },
					input: [
						{
							kind: "context",
							role_hint: "user",
							layer: "node_tasks",
							title: "Test",
							text: "Test",
							priority: 5,
						},
					],
					provenance: {
						session_id: "test",
						conversation_id: "test",
						turn_id: "test",
						actor_id: "test",
					},
				},
			});
			expect(
				headers?.get(provider === "openai" ? "authorization" : "x-api-key"),
			).toBe(
				provider === "openai" ? "Bearer direct-test-key" : "direct-test-key",
			);
			expect(JSON.stringify(result)).not.toContain("direct-test-key");
		});
	}
});
