import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
	ProviderCatalogEntryDTO,
	SetupReadDTO,
	WorkspaceSetupSummaryDTO,
} from "../../../../../server";
import { ProviderCatalogStatusRow } from "../../../../../webUI/settings/providerCatalogStatus";
import { SetupGuide } from "../../../../../webUI/setup/setupGuide";
import { WorkspaceSetupNotice } from "../../../../../webUI/setup/workspaceSetupNotice";

const setupScene = vi.hoisted(() => ({
	data: undefined as SetupReadDTO | undefined,
}));

vi.mock("@tanstack/react-query", () => ({
	useQuery: () => ({
		data: setupScene.data,
		isLoading: false,
		refetch: vi.fn(),
	}),
	useQueryClient: () => ({
		setQueryData: vi.fn(),
		invalidateQueries: vi.fn(),
	}),
	useMutation: () => ({ isPending: false, mutate: vi.fn() }),
}));

describe("Workspace setup notice, Setup Guide, and Provider catalog status UI", () => {
	it("renders WorkspaceSetupNotice with detected proxy and local logins without auto-enabling them", () => {
		const summary: WorkspaceSetupSummaryDTO = {
			needs_setup: true,
			state: "pending",
			global_config_exists: false,
			has_admitted_provider: false,
			detected_proxy_count: 1,
			detected_local_logins: [
				{
					id: "codex_chatgpt",
					label: "OpenAI (Local Codex Login)",
					status: "ready",
					admitted: false,
				},
			],
			detected_env_keys: [
				{
					id: "openai_api_key_env",
					label: "OpenAI API Key (OPENAI_API_KEY)",
					admitted: false,
				},
			],
		};

		const html = renderToStaticMarkup(
			createElement(WorkspaceSetupNotice, {
				setup: summary,
				onOpenSetupGuide: () => {},
			}),
		);
		expect(html).toContain("First-time setup");
		expect(html).toContain("Open Setup Guide in Settings");
		expect(html).toContain("1 proxy environment variable detected");
		expect(html).toContain("OpenAI (Local Codex Login)");
		expect(html).toContain("OpenAI API Key (OPENAI_API_KEY)");
		expect(html).toContain("not added until you confirm");
	});

	it("hides WorkspaceSetupNotice when setup is not needed", () => {
		const html = renderToStaticMarkup(
			createElement(WorkspaceSetupNotice, {
				setup: {
					needs_setup: false,
					state: "completed",
					global_config_exists: true,
					has_admitted_provider: true,
					detected_proxy_count: 0,
					detected_local_logins: [],
					detected_env_keys: [],
				},
				onOpenSetupGuide: () => {},
			}),
		);
		expect(html).toBe("");
	});

	it("renders SetupGuide network proxy step with detected host proxy candidates", () => {
		setupScene.data = {
			status: "ok",
			needs_setup: true,
			state: "pending",
			global_config_exists: false,
			has_admitted_provider: false,
			has_config_diagnostics: false,
			active_proxy_mode: "system",
			proxy_discovery: {
				candidates: [
					{
						candidate_id: "env_proxy_1",
						sources: ["HTTPS_PROXY"],
						display_url: "http://proxy.example.invalid:8080",
						protocol: "http",
						has_credentials: true,
						importable: true,
					},
				],
				no_proxy_detected: true,
				no_proxy_entries: 2,
			},
			local_access: [
				{
					id: "codex_chatgpt",
					kind: "local_oauth",
					provider_id: "openai",
					auth_source: "codex_chatgpt",
					label: "OpenAI (Local Codex Login)",
					description: "Reuse your local Codex CLI ChatGPT subscription login.",
					detected: true,
					status: "ready",
					admitted: false,
				},
			],
			revisions: { global: "g1", project: "p1" },
		};

		const html = renderToStaticMarkup(
			createElement(SetupGuide, {
				onOpenAdvancedModels: () => {},
				onFinished: () => {},
			}),
		);
		expect(html).toContain("1. Network &amp; Proxy");
		expect(html).toContain("2. Models &amp; Local Logins");
		expect(html).toContain("3. Apply &amp; Finish");
		expect(html).toContain("http://proxy.example.invalid:8080");
		expect(html).toContain("Save as Global Proxy");
		expect(html).toContain("includes credentials");
		expect(html).toContain("Follow host environment");
		expect(html).toContain("Direct connection");
	});

	it("renders ProviderCatalogStatusRow with source, proxy, error, and disabled state when unsaved changes exist", () => {
		const entry: ProviderCatalogEntryDTO = {
			id: "openai",
			label: "OpenAI (Local OAuth - Codex)",
			kind: "builtin",
			protocol: "openai_responses",
			auth_status: "codex_login",
			models: [{ value: "gpt-5.4", label: "GPT-5.4" }],
			admitted: true,
			catalog_source: "live",
			proxy_mode: "proxy",
			proxy_label: "Example Proxy",
			error: "HTTP 407 Proxy Authentication Required",
		};
		const html = renderToStaticMarkup(
			createElement(ProviderCatalogStatusRow, {
				entry,
				providerId: "openai",
				busy: false,
				hasUnsavedProxyOrProviderChanges: true,
				onRefreshProvider: () => {},
			}),
		);
		expect(html).toContain("1 models");
		expect(html).toContain("Live");
		expect(html).toContain("Proxy: Example Proxy");
		expect(html).toContain("HTTP 407 Proxy Authentication Required");
		expect(html).toContain("disabled");
	});
});
