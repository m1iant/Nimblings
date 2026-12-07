import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionDTO } from "../../../../../server/settings/modelSelectionContracts";
import { OPENAI_MODEL_PRESETS } from "../../../../../core";
import { AgentModelBadge } from "../../../../../webUI/settings/agentModelBadge";
import { commandClient } from "../../../../../webUI/data/commandClient";
import { ModelSelector } from "../../../../../webUI/settings/modelSelector";

afterEach(() => vi.unstubAllGlobals());

describe("Model controls", () => {
	it("preserves unknown provider IDs in the custom editor without treating presets as an allowlist", () => {
		const html = renderToStaticMarkup(
			createElement(ModelSelector, {
				id: "model",
				label: "Model",
				value: "private/model-release",
				options: OPENAI_MODEL_PRESETS,
				onChange: () => undefined,
			}),
		);
		expect(html).toContain('value="gpt-6.2-sol"');
		expect(html).toContain('value="__custom_model__" selected');
		expect(html).toContain('value="private/model-release"');
		expect(html).toContain('aria-label="Model custom ID"');
	});
	it("distinguishes provider default, explicit none, and unavailable effort", () => {
		const base: ModelSelectionDTO = {
			status: "available",
			source: "current_configuration",
			scope: "captain",
			provider_id: "openai",
			model_id: "gpt-5.6-sol",
			reasoning_effort: null,
			effort_source: "provider_default",
		};
		const render = (patch: Partial<ModelSelectionDTO>) =>
			renderToStaticMarkup(
				createElement(AgentModelBadge, { selection: { ...base, ...patch } }),
			);
		expect(render({})).toContain("Provider default");
		expect(
			render({
				reasoning_effort: "none",
				effort_source: "provider_configuration",
			}),
		).toContain('class="agent-model-effort">None');
		expect(
			render({ reasoning_effort: "xhigh", effort_source: "teammate" }),
		).toContain('class="agent-model-effort">X High');
		expect(render({ effort_source: "unavailable" })).toContain(
			"Effort unavailable",
		);
		expect(render({})).toContain("Current configuration");
	});
	it("sends Teammate model and effort overrides and explicit inheritance through create/update", async () => {
		const payloads: unknown[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (ignoredUrl: string, init: RequestInit) => {
				payloads.push(JSON.parse(String(init.body)).payload);
				return new Response(JSON.stringify({ status: "accepted" }), {
					status: 200,
				});
			}),
		);
		await commandClient.createTeammate({
			sessionId: "session_models",
			teammateId: "reviewer",
			name: "Reviewer",
			description: "Review code",
			prompt: "Review changes.",
			model: "gpt-5.6-sol",
			reasoningEffort: "xhigh",
		});
		await commandClient.updateTeammate({
			sessionId: "session_models",
			teammateId: "reviewer",
			model: "inherit",
			reasoningEffort: "inherit",
		});
		expect(payloads).toEqual([
			expect.objectContaining({
				model: "gpt-5.6-sol",
				reasoning_effort: "xhigh",
				name: "Reviewer",
				prompt: "Review changes.",
			}),
			expect.objectContaining({
				model: "inherit",
				reasoning_effort: "inherit",
			}),
		]);
	});
});
