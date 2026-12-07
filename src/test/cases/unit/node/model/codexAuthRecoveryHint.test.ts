import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	HttpModelProviderAdapter,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";

describe("Codex login failure shown to the user", () => {
	it("tells the user to run codex login when the Codex login file is missing", async () => {
		const codexHome = mkdtempSync(join(tmpdir(), "nimblings-codex-hint-"));
		try {
			const adapter = new HttpModelProviderAdapter({
				provider_id: "openai",
				liveProviderCalls: true,
				authSource: { type: "codex_chatgpt", codex_home: codexHome },
				fetch: async () => {
					throw new Error("No request may leave without a Codex login.");
				},
			});
			const request: ModelRequest = {
				model: { provider_id: "openai", model_id: "gpt-6-astra" },
				input: [{ kind: "instruction", role_hint: "user", layer: "node_tasks", priority: 1, text: "Hello" }],
				provenance: { session_id: "codex_hint" },
			};
			const events: ModelStreamEvent[] = [];
			for await (const event of adapter.stream({ request })) events.push(event);

			// The hint reaches the user through the failed ModelCall's error (recovery_hint),
			// which the conversation page and Captain's failure text show, so it names only
			// what a product user can do.
			expect(events).toEqual([{
				kind: "request_progress",
				progress: { phase: "authenticating", evidence: "auth_resolution_started" },
			}, {
				kind: "failed",
				error: {
					code: "adapter_configuration_error",
					message: `Codex ChatGPT auth file was not found at ${join(codexHome, "auth.json")}.`,
					retryable: false,
					provider_id: "openai",
					model_id: "gpt-6-astra",
					recovery_hint: "Run `codex login`, then try again.",
				},
			}]);
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});
});
