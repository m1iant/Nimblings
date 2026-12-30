import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionDTO } from "../../../../../server/settings/modelSelectionContracts";
import {
	modelCompactDisplayName,
	OPENAI_MODEL_PRESETS,
	providerShortLabel,
} from "../../../../../core";
import { AgentModelBadge } from "../../../../../webUI/settings/agentModelBadge";
import { commandClient } from "../../../../../webUI/data/commandClient";
import { ModelSelector } from "../../../../../webUI/settings/modelSelector";
import { TeammateEditorForm } from "../../../../../webUI/settings/teammateEditorForm";
import { teammateToDraft } from "../../../../../webUI/settings/teammateDraft";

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
		expect(html).toContain('role="combobox"');
		expect(html).toContain('value="private/model-release"');
		expect(html).toContain('aria-label="Model"');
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
		expect(render({})).toContain('<span class="agent-model-provider" title="openai">OAI</span>');
		expect(
			render({
				reasoning_effort: "none",
				effort_source: "provider_configuration",
			}),
		).toContain('class="agent-model-effort" title="None">None');
		expect(
			render({ reasoning_effort: "xhigh", effort_source: "teammate" }),
		).toContain('class="agent-model-effort" title="X High">X High');
		expect(render({ effort_source: "unavailable" })).toContain(
			"Effort unavailable",
		);
		const defaultEffortHtml = render({ default_reasoning_effort: "medium" });
		expect(defaultEffortHtml).toContain(
			'class="agent-model-effort is-default" title="Default (Medium)">Medium',
		);
		expect(defaultEffortHtml).not.toContain(">Default (Medium)<");
		expect(
			render({ supported_reasoning_efforts: [] }),
		).toContain('class="agent-model-effort" title="No reasoning">No reasoning');
		expect(
			renderToStaticMarkup(
				createElement(AgentModelBadge, {
					selection: { ...base, supported_reasoning_efforts: [] },
					compact: true,
				}),
			),
		).not.toContain("agent-model-effort");
		expect(render({})).toContain("Current configuration");
	});
	it("formats provider short labels and compact model names without stripping vendor-specific model tags", () => {
		expect(providerShortLabel("openai")).toBe("OAI");
		expect(providerShortLabel("anthropic")).toBe("ANT");
		expect(providerShortLabel("sample-gateway")).toBe("sample-gateway");
		expect(modelCompactDisplayName("sample/catalog/demo-gemini-pro")).toBe("demo-gemini-pro");
		expect(modelCompactDisplayName("openai/openai/gpt-6.2-sol")).toBe("GPT-6.2 Sol");
		expect(modelCompactDisplayName("sample/catalog/demo-gemini-pro", "demoAlias")).toBe("demoAlias");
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

	it("renders discovered provider models and filtered reasoning efforts in TeammateEditorForm", () => {
		const html = renderToStaticMarkup(
			createElement(TeammateEditorForm, {
				title: "Reviewer",
				defaultModelSelection: {
					status: "available",
					source: "current_configuration",
					scope: "agent",
					provider_id: "sample-gateway",
					model_id: "sample/catalog/demo-gemini-pro",
					reasoning_effort: null,
					effort_source: "provider_default",
					supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
					default_reasoning_effort: "medium",
				},
				providerModels: [
					{
						value: "sample/catalog/demo-gemini-pro",
						label: "sample/catalog/demo-gemini-pro",
						supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
						default_reasoning_effort: "medium",
					},
					{
						value: "sample/catalog/demo-gpt-6.2-sol",
						label: "sample/catalog/demo-gpt-6.2-sol",
						supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
					},
				],
				draft: teammateToDraft(null),
				setDraft: () => undefined,
				error: null,
				submitLabel: "Create",
				submitting: false,
				onSubmit: () => undefined,
			}),
		);
		expect(html).toContain("sample/catalog/demo-gemini-pro");
		expect(html).toContain("Inherit (Provider default: Medium)");
		expect(html).toContain('value="none"');
		expect(html).not.toContain('value="ultra"');
		expect(html).not.toContain('value="max"');

		const solHtml = renderToStaticMarkup(
			createElement(TeammateEditorForm, {
				title: "Reviewer",
				defaultModelSelection: {
					status: "available",
					source: "current_configuration",
					scope: "agent",
					provider_id: "sample-gateway",
					model_id: "sample/catalog/demo-gemini-pro",
					reasoning_effort: null,
					effort_source: "provider_default",
				},
				providerModels: [
					{
						value: "sample/catalog/demo-gpt-6.2-sol",
						label: "sample/catalog/demo-gpt-6.2-sol",
						supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
					},
				],
				draft: { ...teammateToDraft(null), model: "sample/catalog/demo-gpt-6.2-sol" },
				setDraft: () => undefined,
				error: null,
				submitLabel: "Create",
				submitting: false,
				onSubmit: () => undefined,
			}),
		);
		expect(solHtml).toContain("sample/catalog/demo-gpt-6.2-sol");
		expect(solHtml).toContain('value="max"');
		expect(solHtml).not.toContain('value="none"');
		expect(solHtml).not.toContain('value="ultra"');
	});
});
