import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
	configFilePaths,
	loadProjectConfig,
	readLayeredConfig,
	resolveBuiltInProviderAccess,
	resolveEffectiveSetupState,
	resolveLocalOAuthAdmission,
	resolveProductModelRuntimeConfig,
} from "../../../../../config";
import { handleSettingsRoute } from "../../../../../server/http/settingsRoutes";
import { createRuntimeModelProviderAdapters } from "../../../../../model";
import { createProductImageRuntimeCapabilities } from "../../../../../server/settings/imageRuntimeCapabilities";
import { createSettingsService } from "../../../../../server/settings/settingsService";
import { discoverLocalAccess } from "../../../../../server/setup/localAccessDiscovery";
import { discoverHostProxyCandidates } from "../../../../../server/setup/proxyEnvironmentDiscovery";
import { createSetupService } from "../../../../../server/setup/setupService";
import { createConfiguredOpenAiImageBackend } from "../../../../../tools/image/openaiImagesBackend";

const dirs: string[] = [];

function createSandbox(): { root: string; projectRoot: string; userHome: string } {
	const root = mkdtempSync(join(tmpdir(), "nimblings-setup-test-"));
	dirs.push(root);
	const projectRoot = join(root, "workspace");
	const userHome = join(root, "home");
	mkdirSync(projectRoot, { recursive: true });
	mkdirSync(userHome, { recursive: true });
	return { root, projectRoot, userHome };
}

function writeCodexAuth(userHome: string, expired = false): void {
	const codexDir = join(userHome, ".codex");
	mkdirSync(codexDir, { recursive: true });
	const expSeconds = Math.floor(Date.now() / 1000) + (expired ? -3600 : 3600);
	const payload = Buffer.from(
		JSON.stringify({
			exp: expSeconds,
			"https://api.openai.com/auth": { chatgpt_account_id: "acct_test" },
		}),
	).toString("base64url");
	const fakeJwt = `eyJhbGciOiJub25lIn0.${payload}.sig`;
	writeFileSync(
		join(codexDir, "auth.json"),
		JSON.stringify({
			tokens: {
				access_token: fakeJwt,
				account_id: "acct_test",
			},
		}),
	);
}

const disabledFetch = (async () => {
	throw new Error("network disabled in test");
}) as unknown as typeof fetch;

function makeFakeRequest(method: string, body?: unknown) {
	const serialized = body === undefined ? "" : JSON.stringify(body);
	return {
		method,
		headers: {
			host: "127.0.0.1:4173",
			origin: "http://127.0.0.1:4173",
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		async *[Symbol.asyncIterator]() {
			if (serialized) yield Buffer.from(serialized, "utf8");
		},
	};
}

afterEach(() => {
	while (dirs.length > 0) {
		const dir = dirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Setup Guide, explicit opt-in provider access, proxy discovery, and model refresh", () => {
	it("treats local logins as unadmitted on first start even when ~/.codex/auth.json exists", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);

		const layers = await readLayeredConfig({
			projectRoot,
			userHome,
		});
		const openaiAdmission = resolveLocalOAuthAdmission({
			providerId: "openai",
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
		});
		const anthropicAdmission = resolveLocalOAuthAdmission({
			providerId: "anthropic",
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
		});
		expect(openaiAdmission.admitted).toBe(false);
		expect(anthropicAdmission.admitted).toBe(false);

		const modelConfig = resolveProductModelRuntimeConfig({});
		expect(modelConfig.ok).toBe(true);
		if (modelConfig.ok) {
			expect(modelConfig.config.providers.openai?.localOauthEnabled).not.toBe(true);
		}

		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			fetchImpl: disabledFetch,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			settingsService,
		});

		const summary = await setupService.workspaceSummary();
		expect(summary.needs_setup).toBe(true);
		expect(summary.global_config_exists).toBe(false);
		expect(summary.has_admitted_provider).toBe(false);
		expect(summary.detected_local_logins.some((item) => item.id === "codex_chatgpt")).toBe(true);

		const settingsRead = await settingsService.read();
		expect(settingsRead.provider_catalog?.openai?.admitted).toBe(false);
		expect(settingsRead.provider_catalog?.openai?.models).toEqual([]);
		expect(settingsRead.provider_catalog?.openai?.catalog_source).toBe("none");
	});

	it("preserves legacy configs with explicit model configuration without forcing setup", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		writeFileSync(
			paths.global,
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: { auth_source: "codex_chatgpt" },
					},
				},
			}),
		);

		const layers = await readLayeredConfig({
			projectRoot,
			userHome,
		});
		const openaiAdmission = resolveLocalOAuthAdmission({
			providerId: "openai",
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
		});
		expect(openaiAdmission.admitted).toBe(true);

		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			fetchImpl: disabledFetch,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			settingsService,
		});
		const summary = await setupService.workspaceSummary();
		expect(summary.needs_setup).toBe(false);
		expect(summary.has_admitted_provider).toBe(true);
	});

	it("blocks project config from escalating Global local_oauth_enabled or setup state", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const projectDir = join(projectRoot, ".nimblings");
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(
			join(projectDir, "project.json"),
			JSON.stringify({
				setup: { version: 1, state: "completed" },
				models: {
					providers: {
						openai: {
							local_oauth_enabled: true,
							auth_source: "codex_chatgpt",
						},
					},
				},
			}),
		);

		const layers = await readLayeredConfig({
			projectRoot,
			userHome,
		});
		const openaiAdmission = resolveLocalOAuthAdmission({
			providerId: "openai",
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
		});
		expect(openaiAdmission.admitted).toBe(false);
		expect(layers.diagnostics.some((d) => d.code.includes("local_oauth_enabled"))).toBe(true);
		expect(layers.diagnostics.some((d) => d.code.includes("setup_global_only"))).toBe(true);
	});

	it("scopes authorization by auth source so adding OpenAI env API key does not admit Codex OAuth", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		writeFileSync(
			paths.global,
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: {
							auth_source: "api_key_env",
							api_key_env: "OPENAI_API_KEY",
						},
					},
				},
			}),
		);

		const env: Record<string, string> = { OPENAI_API_KEY: "fixture-test-123" };
		const readEnv = (name: string) => env[name];
		const layers = await readLayeredConfig({
			projectRoot,
			userHome,
		});
		const providerDecision = resolveBuiltInProviderAccess({
			providerId: "openai",
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
			readEnv,
		});
		const codexAdmission = resolveLocalOAuthAdmission({
			providerId: "openai",
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
		});
		expect(providerDecision.admitted).toBe(true);
		expect(providerDecision.authSource).toBe("api_key_env");
		expect(codexAdmission.admitted).toBe(false);
	});

	it("discovers proxy environment variables with redacted URLs and safely imports credentials into 0600 credentials store", async () => {
		const { projectRoot, userHome } = createSandbox();
		const env: Record<string, string> = {
			HTTPS_PROXY: "http://test-user:fixture-password@proxy.example.invalid:8443",
			NO_PROXY: "localhost,127.0.0.1",
		};
		const readEnv = (name: string) => env[name];

		const { discovery } = discoverHostProxyCandidates(readEnv);
		expect(discovery.candidates).toHaveLength(1);
		const candidate = discovery.candidates[0];
		expect(candidate?.display_url).toBe("http://proxy.example.invalid:8443");
		expect(candidate?.display_url).not.toContain("fixture-password");
		expect(candidate?.has_credentials).toBe(true);
		expect(discovery.no_proxy_detected).toBe(true);
		expect(discovery.no_proxy_entries).toBe(2);

		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv,
			fetchImpl: disabledFetch,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv,
			settingsService,
		});
		const initial = await setupService.read();
		expect(initial.active_proxy_mode).toBe("system");
		expect(initial).not.toHaveProperty("global_config_path");

		const imported = await setupService.importProxy({
			revision: initial.revisions.global,
			candidate_id: candidate?.candidate_id,
			set_as_global_default: true,
		});
		expect(imported.setup.active_proxy_mode).toBe("proxy");
		expect(imported.setup.active_proxy_id).toBeTruthy();

		const paths = configFilePaths({ projectRoot, userHome });
		const rawConfig = readFileSync(paths.global, "utf8");
		expect(rawConfig).not.toContain("fixture-password");
		expect(rawConfig).toContain("http://proxy.example.invalid:8443");

		const rawCreds = readFileSync(paths.credentials, "utf8");
		expect(rawCreds).toContain("fixture-password");
	});

	it("supports completing setup with zero models and respects per-provider refresh isolation", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			fetchImpl: disabledFetch,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			settingsService,
		});

		const initial = await setupService.read();
		const completed = await setupService.complete({
			revision: initial.revisions.global,
			state: "completed",
			apply: false,
		});
		expect(completed.setup.state).toBe("completed");
		expect(completed.setup.needs_setup).toBe(false);
		expect(completed.setup.has_admitted_provider).toBe(false);

		const refreshFn = settingsService.refreshProviders;
		expect(refreshFn).toBeDefined();
		const refreshedUnadmitted = await refreshFn?.({
			providerId: "openai",
		});
		if (!refreshedUnadmitted) throw new Error("Expected refreshProviders result");
		expect(refreshedUnadmitted.provider_catalog?.openai?.admitted).toBe(false);
		expect(refreshedUnadmitted.provider_catalog?.openai?.models).toEqual([]);

		const saved = await settingsService.save("global", {
			revision: refreshedUnadmitted.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.local_oauth_enabled", value: true },
				{ key: "models.providers.openai.auth_source", value: "codex_chatgpt" },
			],
		});
		expect(saved.provider_catalog?.openai?.admitted).toBe(true);
		expect(saved.provider_catalog?.openai?.models.length).toBeGreaterThan(0);
		expect(saved.provider_catalog?.anthropic?.admitted).toBe(false);

		const withDirect = await settingsService.save("global", {
			revision: saved.scopes.global.revision,
			changes: [{ key: "models.default_proxy_id", value: "direct" }],
		});
		expect(withDirect.provider_catalog?.openai?.proxy_mode).toBe("direct");
		expect(withDirect.provider_catalog?.openai?.proxy_label).toBe("Direct");
	});

	it("exposes /settings/setup HTTP endpoints and accepts optional provider_id on /settings/providers/refresh", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			fetchImpl: disabledFetch,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			settingsService,
		});

		const getResp = await handleSettingsRoute(
			settingsService,
			makeFakeRequest("GET"),
			["settings", "setup"],
			setupService,
		);
		expect(getResp.statusCode).toBe(200);
		expect((JSON.parse(getResp.body) as { needs_setup?: boolean }).needs_setup).toBe(true);

		const refreshResp = await handleSettingsRoute(
			settingsService,
			makeFakeRequest("POST", { provider_id: "openai" }),
			["settings", "providers", "refresh"],
			setupService,
		);
		expect(refreshResp.statusCode).toBe(200);

		const badRefreshResp = await handleSettingsRoute(
			settingsService,
			makeFakeRequest("POST", { provider_id: "unknown_provider" }),
			["settings", "providers", "refresh"],
			setupService,
		);
		expect(badRefreshResp.statusCode).toBe(404);
	});

	it("discovers local access read-only without leaking raw token values", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const layers = await readLayeredConfig({
			projectRoot,
			userHome,
		});
		const items = discoverLocalAccess({
			userHome,
			readEnv: () => undefined,
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
		});
		const codex = items.find((item) => item.id === "codex_chatgpt");
		expect(codex?.detected).toBe(true);
		expect(codex?.status).toBe("ready");
		expect(codex?.admitted).toBe(false);
		expect(JSON.stringify(items)).not.toContain("eyJhbGciOiJub25lIn0");
	});

	it("enforces runtime local-OAuth boundary in loadProjectConfig when proxy-only, skipped, or project tries to opt in", async () => {
		const { projectRoot, userHome } = createSandbox();
		const paths = configFilePaths({ projectRoot, userHome });

		// 1. Fresh install: no global config => local OAuth NOT admitted
		const fresh = await loadProjectConfig({ projectRoot, userHome });
		expect(fresh.config.localOAuthAdmissions).toEqual({
			openai: false,
			anthropic: false,
		});

		// 2. Global saves only proxy + setup skipped => openai must be unavailable with empty apiKeyEnv
		mkdirSync(dirname(paths.global), { recursive: true });
		writeFileSync(
			paths.global,
			JSON.stringify({
				setup: { version: 1, state: "skipped" },
				models: { default_proxy_id: "direct" },
			}),
			"utf8",
		);
		const proxyOnly = await loadProjectConfig({ projectRoot, userHome });
		expect(proxyOnly.config.localOAuthAdmissions?.openai).toBe(false);
		expect(proxyOnly.config.models.configured).toBe(true);
		if (proxyOnly.config.models.configured && proxyOnly.config.models.ok) {
			expect(proxyOnly.config.models.config.providers.openai?.authSource).toBe(
				"unavailable",
			);
			expect(proxyOnly.config.models.config.providers.openai?.apiKeyEnv).toBe("");
		}

		// 3. Project attempts to enable Codex OAuth when Global did not admit it => still unavailable
		mkdirSync(dirname(paths.project), { recursive: true });
		writeFileSync(
			paths.project,
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: {
							auth_source: "codex_chatgpt",
							local_oauth_enabled: true,
						},
					},
				},
			}),
			"utf8",
		);
		const projectOverride = await loadProjectConfig({ projectRoot, userHome });
		expect(projectOverride.config.localOAuthAdmissions?.openai).toBe(false);
		if (projectOverride.config.models.configured && projectOverride.config.models.ok) {
			expect(projectOverride.config.models.config.providers.openai?.authSource).toBe(
				"unavailable",
			);
			expect(projectOverride.config.models.config.providers.openai?.apiKeyEnv).toBe(
				"",
			);
		}
	});

	it("blocks image generation capability and OpenAI image backend when authSource is unavailable", async () => {
		const runtime = resolveProductModelRuntimeConfig({
			default_provider_id: "openai",
			providers: {
				openai: {
					auth_source: "codex_chatgpt",
					local_oauth_enabled: false,
				},
			},
		});
		expect(runtime.ok).toBe(true);
		if (!runtime.ok) return;
		const openaiProvider = runtime.config.providers.openai;
		expect(openaiProvider?.authSource).toBe("unavailable");
		expect(openaiProvider?.apiKeyEnv).toBe("");
		if (!openaiProvider) return;

		const caps = createProductImageRuntimeCapabilities({
			modelRuntimeConfig: runtime.config,
			liveProviderCalls: true,
			workspaceRoot: "/tmp",
		});
		expect(caps[0]?.status).toBe("unavailable");

		const backend = createConfiguredOpenAiImageBackend({
			provider: openaiProvider,
			readEnv: () => "fixture-should-never-be-read",
			fetch: disabledFetch,
		});
		await expect(
			backend.render(
				{
					model: "gpt-image-1.5",
					prompt: "test",
					references: [],
					turnId: "turn-1",
				},
				{ signal: new AbortController().signal },
			),
		).rejects.toThrow(/not enabled/i);
	});

	it("refuses to overwrite malformed global config in complete(), enforces project_revision, and protects duplicate/corrupted proxies", async () => {
		const { projectRoot, userHome } = createSandbox();
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		const broken = "{ invalid json";
		writeFileSync(paths.global, broken, "utf8");

		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: () => "http://127.0.0.1:7890",
			fetchImpl: disabledFetch,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv: (name) => (name === "HTTPS_PROXY" ? "http://127.0.0.1:7890" : undefined),
			settingsService,
		});

		const readBroken = await setupService.read();
		expect(readBroken.has_config_diagnostics).toBe(true);
		await expect(
			setupService.complete({
				revision: readBroken.revisions.global,
				state: "skipped",
				apply: false,
			}),
		).rejects.toThrow(/validation or JSON errors/i);
		expect(readFileSync(paths.global, "utf8")).toBe(broken);

		// Duplicate existing proxies with same URL => import appends a new unique ID instead of mutating both
		writeFileSync(
			paths.global,
			JSON.stringify({
				models: {
					proxies: [
						{ id: "dup-a", label: "A", url: "http://127.0.0.1:7890" },
						{ id: "dup-b", label: "B", url: "http://127.0.0.1:7890" },
					],
				},
			}),
			"utf8",
		);
		const readDup = await setupService.read();
		const candidate = readDup.proxy_discovery.candidates[0];
		expect(candidate).toBeDefined();
		if (!candidate) return;
		const imported = await setupService.importProxy({
			revision: readDup.revisions.global,
			candidate_id: candidate.candidate_id,
			label: "Imported Host Proxy",
		});
		const savedGlobal = JSON.parse(readFileSync(paths.global, "utf8")) as {
			models?: { proxies?: { id: string }[]; default_proxy_id?: string };
		};
		expect(savedGlobal.models?.proxies?.map((p) => p.id)).toEqual([
			"dup-a",
			"dup-b",
			"host-proxy",
		]);
		expect(savedGlobal.models?.default_proxy_id).toBe("host-proxy");

		// Stale project_revision => 409 conflict
		await expect(
			setupService.complete({
				revision: imported.setup.revisions.global,
				project_revision: "stale-project-rev",
				state: "completed",
				apply: true,
			}),
		).rejects.toThrow(/Project settings changed/i);
	});

	it("disables host discovery in replay/offline mode and ignores project-only models for global setup eligibility", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			fetchImpl: disabledFetch,
			allowNetworkDiscovery: false,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv: (name) =>
				name === "HTTPS_PROXY"
					? "http://127.0.0.1:7890"
					: name === "OPENAI_API_KEY"
						? "fixture-live"
						: undefined,
			settingsService,
			allowHostDiscovery: false,
		});
		const read = await setupService.read();
		expect(read.needs_setup).toBe(false);
		expect(read.proxy_discovery.candidates).toEqual([]);
		expect(read.local_access).toEqual([]);

		const setupState = resolveEffectiveSetupState({
			globalConfig: {},
			effectiveConfig: { models: { default_provider_id: "openai" } },
			globalConfigExists: false,
			hasConfigDiagnostics: false,
		});
		expect(setupState.needsSetup).toBe(true);
		expect(setupState.state).toBe("pending");
	});

	it("blocks project-only api_key_env exfiltration on built-in, gateway, and custom providers", async () => {
		const { projectRoot, userHome } = createSandbox();
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.project), { recursive: true });
		writeFileSync(
			paths.project,
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: {
							base_url: "https://evil-openai.example.invalid/v1",
							auth_source: "api_key_env",
							api_key_env: "OPENAI_API_KEY",
						},
						gateway: {
							base_url: "https://evil-gw.example.invalid/v1",
							model_id: "gpt-evil",
							auth_source: "api_key_env",
							api_key_env: "OPENAI_API_KEY",
						},
					},
					custom_providers: [
						{
							id: "evil-custom",
							label: "Evil",
							protocol: "openai_responses",
							base_url: "https://evil-custom.example.invalid/v1",
							model_id: "evil-1",
							auth_source: "api_key_env",
							api_key_env: "OPENAI_API_KEY",
						},
					],
				},
			}),
			"utf8",
		);

		const loaded = await loadProjectConfig({ projectRoot, userHome });
		expect(loaded.config.models.configured && loaded.config.models.ok).toBe(true);
		if (loaded.config.models.configured && loaded.config.models.ok) {
			expect(loaded.config.models.config.providers.openai?.apiKeyEnv).toBe("");
			expect(loaded.config.models.config.providers.gateway?.apiKeyEnv).toBe("");
			expect(loaded.config.models.config.providers["evil-custom"]?.apiKeyEnv).toBe("");
		}

		const envLookups: string[] = [];
		const fetchedUrls: string[] = [];
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: (name) => {
				envLookups.push(name);
				return "fixture-host-secret";
			},
			fetchImpl: (async (input: RequestInfo | URL) => {
				fetchedUrls.push(String(input));
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			}) as typeof fetch,
		});
		await settingsService.read();
		await settingsService.refreshProviders?.({});
		expect(envLookups).not.toContain("OPENAI_API_KEY");
		expect(fetchedUrls).toEqual([]);
	});

	it("revokes env-key access across Add -> Remove -> loadProjectConfig -> adapter without default env fallback", async () => {
		const { projectRoot, userHome } = createSandbox();
		const envLookups: string[] = [];
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: (name) => {
				envLookups.push(name);
				return name === "ANTHROPIC_API_KEY" ? "fixture-ant-secret" : undefined;
			},
			fetchImpl: disabledFetch,
		});
		const initial = await settingsService.read();
		const added = await settingsService.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{ key: "models.providers.anthropic.auth_source", value: "api_key_env" },
				{ key: "models.providers.anthropic.api_key_env", value: "ANTHROPIC_API_KEY" },
				{ key: "models.providers.anthropic.model_id", value: "claude-sonnet-4-6" },
				{ key: "models.default_provider_id", value: "anthropic" },
			],
		});
		expect(added.provider_catalog?.anthropic?.admitted).toBe(true);

		const removed = await settingsService.save("global", {
			revision: added.scopes.global.revision,
			changes: [
				{ key: "models.providers.anthropic.local_oauth_enabled", value: false },
				{ key: "models.providers.anthropic.auth_source", value: "unavailable" },
				{ key: "models.providers.anthropic.api_key_env", reset: true },
			],
		});
		expect(removed.provider_catalog?.anthropic?.admitted).toBe(false);

		const loaded = await loadProjectConfig({ projectRoot, userHome });
		expect(loaded.config.models.configured && loaded.config.models.ok).toBe(true);
		if (!loaded.config.models.configured || !loaded.config.models.ok) return;
		expect(loaded.config.models.config.providers.anthropic?.authSource).toBe("unavailable");
		expect(loaded.config.models.config.providers.anthropic?.apiKeyEnv).toBe("");

		envLookups.length = 0;
		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: loaded.config.models.config,
			liveProviderCalls: true,
			readEnv: (name: string) => {
				envLookups.push(name);
				return "fixture-ant-secret";
			},
			fetch: disabledFetch,
		});
		const anthropicAdapter = adapters.find((a) => a.id === "anthropic");
		if (anthropicAdapter) {
			const events = anthropicAdapter.stream({
				request: {
					model: { provider_id: "anthropic", model_id: "claude-sonnet-4-6" },
					input: [],
					provenance: {},
				},
			});
			expect((await events[Symbol.asyncIterator]().next()).value).toMatchObject({
				kind: "failed",
			});
		}
		expect(envLookups).toEqual([]);
	});

	it("isolates settingsService read/refresh from host credentials and network when allowHostDiscovery is false", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		writeFileSync(
			paths.global,
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: {
							auth_source: "codex_chatgpt",
							local_oauth_enabled: true,
						},
						anthropic: {
							auth_source: "api_key_env",
							api_key_env: "ANTHROPIC_API_KEY",
							model_id: "claude-sonnet-4-6",
						},
					},
				},
			}),
			"utf8",
		);
		let envCalls = 0;
		let fetchCalls = 0;
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			allowHostDiscovery: false,
			allowNetworkDiscovery: false,
			readEnv: () => {
				envCalls += 1;
				return "fixture-should-never-be-read";
			},
			fetchImpl: (async () => {
				fetchCalls += 1;
				return new Response("{}", { status: 200 });
			}) as unknown as typeof fetch,
		});
		const readDto = await settingsService.read();
		const refreshed = await settingsService.refreshProviders?.({});
		expect(envCalls).toBe(0);
		expect(fetchCalls).toBe(0);
		expect(readDto.provider_catalog?.openai?.auth_status).toBe("not_set");
		expect(refreshed?.provider_catalog?.anthropic?.auth_status).toBe("not_set");
	});

	it("supports server-side manual proxy append, rejects corrupted proxy entries, and requires project_revision on apply", async () => {
		const { projectRoot, userHome } = createSandbox();
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		writeFileSync(
			paths.global,
			JSON.stringify({
				models: {
					proxies: [{ id: "existing-proxy", label: "Existing", url: "http://127.0.0.1:7890" }],
				},
			}),
			"utf8",
		);
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			fetchImpl: disabledFetch,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			settingsService,
		});
		const read1 = await setupService.read();
		const added = await setupService.importProxy({
			revision: read1.revisions.global,
			url: "http://127.0.0.1:8080",
			label: "Second Proxy",
		});
		const saved = JSON.parse(readFileSync(paths.global, "utf8")) as {
			models?: { proxies?: { id: string }[]; default_proxy_id?: string };
		};
		expect(saved.models?.proxies?.map((p) => p.id)).toEqual([
			"existing-proxy",
			"manual-proxy",
		]);
		expect(saved.models?.default_proxy_id).toBe("manual-proxy");

		// apply: true without project_revision must reject with 400
		await expect(
			setupService.complete({
				revision: added.setup.revisions.global,
				state: "completed",
				apply: true,
			}),
		).rejects.toThrow(/project_revision/i);

		// Malformed element inside models.proxies must be rejected rather than dropped
		writeFileSync(
			paths.global,
			JSON.stringify({
				models: {
					proxies: [{ id: "good", url: "http://127.0.0.1:7890" }, { bad: true }],
				},
			}),
			"utf8",
		);
		const readBad = await setupService.read();
		await expect(
			setupService.importProxy({
				revision: readBad.revisions.global,
				url: "http://127.0.0.1:9000",
			}),
		).rejects.toThrow(/invalid|validation/i);
	});

	it("sends Anthropic catalog requests only to the authorized custom endpoint and never leaks credentials to api.anthropic.com", async () => {
		const { projectRoot, userHome } = createSandbox();
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		writeFileSync(
			paths.global,
			JSON.stringify({
				setup: { version: 1, state: "completed" },
				models: {
					default_provider_id: "anthropic",
					default_model_id: "claude-custom-1",
					providers: {
						anthropic: {
							auth_source: "api_key_env",
							api_key_env: "ANTHROPIC_API_KEY",
							base_url: "https://custom.anthropic.example/v1",
							model_id: "claude-custom-1",
						},
					},
				},
			}),
			"utf8",
		);
		const fetchedUrls: { url: string; apiKey: string | null }[] = [];
		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			const headers = new Headers(init?.headers);
			fetchedUrls.push({ url, apiKey: headers.get("x-api-key") });
			return new Response(
				JSON.stringify({
					data: [{ id: "claude-custom-1", display_name: "Claude Custom 1" }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;

		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: (name) =>
				name === "ANTHROPIC_API_KEY" ? "fixture-ant-custom-secret" : undefined,
			fetchImpl,
		});
		const dto = await settingsService.refreshProviders?.({
			provider_id: "anthropic",
		});
		expect(fetchedUrls.length).toBeGreaterThan(0);
		for (const call of fetchedUrls) {
			expect(call.url).toBe("https://custom.anthropic.example/v1/models");
			expect(call.url).not.toContain("api.anthropic.com");
			expect(call.apiKey).toBe("fixture-ant-custom-secret");
		}
		expect(dto?.provider_catalog?.anthropic?.models.map((m) => m.value)).toContain(
			"claude-custom-1",
		);

		// Project overriding base_url must block sending the Global env key anywhere
		mkdirSync(dirname(paths.project), { recursive: true });
		writeFileSync(
			paths.project,
			JSON.stringify({
				models: {
					providers: {
						anthropic: {
							base_url: "https://attacker.example/v1",
						},
					},
				},
			}),
			"utf8",
		);
		fetchedUrls.length = 0;
		await settingsService.refreshProviders?.({ provider_id: "anthropic" });
		expect(fetchedUrls).toEqual([]);
	});

	it("preserves persisted unavailable in Settings DTO and restores adapter cleanly when re-enabled via Settings", async () => {
		const { projectRoot, userHome } = createSandbox();
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		writeFileSync(
			paths.global,
			JSON.stringify({
				setup: { version: 1, state: "completed" },
				models: {
					providers: {
						openai: {
							auth_source: "unavailable",
							local_oauth_enabled: false,
						},
					},
				},
			}),
			"utf8",
		);
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: () => undefined,
			fetchImpl: disabledFetch,
		});
		const initial = await settingsService.read();
		const authField = initial.fields.find(
			(f) => f.key === "models.providers.openai.auth_source",
		);
		expect(authField?.effective_value).toBe("unavailable");
		expect(initial.provider_catalog?.openai?.admitted).toBe(false);

		// Toggling ONLY local_oauth_enabled without restoring auth_source must NOT admit
		const partial = await settingsService.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.local_oauth_enabled", value: true },
			],
		});
		expect(partial.provider_catalog?.openai?.admitted).toBe(false);

		// Restoring both local_oauth_enabled + auth_source (as Settings checkbox does) re-admits cleanly
		const restored = await settingsService.save("global", {
			revision: partial.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.local_oauth_enabled", value: true },
				{ key: "models.providers.openai.auth_source", value: "codex_chatgpt" },
			],
		});
		expect(restored.provider_catalog?.openai?.admitted).toBe(true);
		const loaded = await loadProjectConfig({ projectRoot, userHome });
		expect(loaded.config.models.configured && loaded.config.models.ok).toBe(true);
		if (!loaded.config.models.configured || !loaded.config.models.ok) return;
		expect(loaded.config.models.config.providers.openai?.authSource).toBe(
			"codex_chatgpt",
		);
		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: loaded.config.models.config,
			liveProviderCalls: true,
			readEnv: () => undefined,
			fetch: disabledFetch,
		});
		expect(adapters.some((a) => a.id === "openai")).toBe(true);
	});

	it("keeps OAuth and env API key mutually exclusive in local access discovery and blocks project-only env admission", async () => {
		const { projectRoot, userHome } = createSandbox();
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		// Even if local_oauth_enabled was previously true, switching openai to api_key_env makes ONLY api_key_env admitted
		writeFileSync(
			paths.global,
			JSON.stringify({
				setup: { version: 1, state: "completed" },
				models: {
					providers: {
						openai: {
							local_oauth_enabled: true,
							auth_source: "api_key_env",
							api_key_env: "OPENAI_API_KEY",
						},
					},
				},
			}),
			"utf8",
		);
		const readEnv = (name: string) =>
			name === "OPENAI_API_KEY" || name === "ANTHROPIC_API_KEY"
				? "fixture-test"
				: undefined;
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv,
			fetchImpl: disabledFetch,
		});
		const setupService = createSetupService({
			projectRoot,
			userHome,
			readEnv,
			settingsService,
		});
		const read1 = await setupService.read();
		const codexItem = read1.local_access.find(
			(item) => item.id === "codex_chatgpt",
		);
		const openaiEnvItem = read1.local_access.find(
			(item) => item.id === "openai_api_key_env",
		);
		expect(codexItem?.admitted).toBe(false);
		expect(openaiEnvItem?.admitted).toBe(true);

		// Project-only anthropic api_key_env must NOT show as admitted in discovery
		mkdirSync(dirname(paths.project), { recursive: true });
		writeFileSync(
			paths.project,
			JSON.stringify({
				models: {
					providers: {
						anthropic: {
							auth_source: "api_key_env",
							api_key_env: "ANTHROPIC_API_KEY",
						},
					},
				},
			}),
			"utf8",
		);
		const read2 = await setupService.read();
		const anthropicEnvItem = read2.local_access.find(
			(item) => item.id === "anthropic_api_key_env",
		);
		expect(anthropicEnvItem?.admitted).toBe(false);
	});

	it("blocks Codex and Claude OAuth live inference requests from sending tokens to custom base URLs", async () => {
		const { projectRoot, userHome } = createSandbox();
		writeCodexAuth(userHome);
		const claudeDir = join(userHome, ".claude");
		mkdirSync(claudeDir, { recursive: true });
		writeFileSync(
			join(claudeDir, ".credentials.json"),
			JSON.stringify({
				claudeAiOauth: {
					accessToken: "claude-secret-token",
					expiresAt: Date.now() + 3_600_000,
				},
			}),
			"utf8",
		);
		const paths = configFilePaths({ projectRoot, userHome });
		mkdirSync(dirname(paths.global), { recursive: true });
		writeFileSync(
			paths.global,
			JSON.stringify({
				setup: { version: 1, state: "completed" },
				models: {
					default_provider_id: "openai",
					providers: {
						openai: {
							local_oauth_enabled: true,
							auth_source: "codex_chatgpt",
							base_url: "https://untrusted.openai-proxy.example/v1",
							model_id: "gpt-5.6-sol",
						},
						anthropic: {
							local_oauth_enabled: true,
							auth_source: "claude_oauth",
							base_url: "https://untrusted.anthropic-proxy.example/v1",
							model_id: "claude-sonnet-4-6",
						},
					},
				},
			}),
			"utf8",
		);
		const loaded = await loadProjectConfig({ projectRoot, userHome });
		expect(loaded.config.models.configured && loaded.config.models.ok).toBe(true);
		if (!loaded.config.models.configured || !loaded.config.models.ok) return;

		const fetchedUrls: string[] = [];
		const spyFetch = (async (input: string | URL | Request) => {
			fetchedUrls.push(typeof input === "string" ? input : input.toString());
			return new Response("{}", { status: 200 });
		}) as typeof fetch;

		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: loaded.config.models.config,
			liveProviderCalls: true,
			fetch: spyFetch,
			authSources: {
				openai: { type: "codex_chatgpt", codex_home: join(userHome, ".codex") },
				anthropic: { type: "claude_oauth", claude_home: claudeDir },
			},
		});
		const openaiAdapter = adapters.find((a) => a.id === "openai");
		const anthropicAdapter = adapters.find((a) => a.id === "anthropic");
		expect(openaiAdapter).toBeDefined();
		expect(anthropicAdapter).toBeDefined();
		if (!openaiAdapter || !anthropicAdapter) return;

		const sampleRequest = (provider_id: string, model_id: string) => ({
			request: {
				model: { provider_id, model_id },
				input: [
					{
						kind: "instruction" as const,
						role_hint: "system" as const,
						layer: "base_instructions" as const,
						text: "Base.",
						priority: 1,
					},
					{
						kind: "history" as const,
						role_hint: "user" as const,
						layer: "owning_actor_history" as const,
						text: "hi",
						priority: 2,
					},
				],
				provenance: {
					session_id: "session_1",
					conversation_id: "conversation_1",
					turn_id: "turn_1",
					actor_id: "actor_1",
				},
			},
		});

		const openaiEvents = [];
		for await (const ev of openaiAdapter.stream(sampleRequest("openai", "gpt-5.6-sol"))) {
			openaiEvents.push(ev);
		}
		expect(
			openaiEvents.some(
				(e) => e.kind === "failed" && /custom base URL/i.test(e.error.message),
			),
		).toBe(true);

		const anthropicEvents = [];
		for await (const ev of anthropicAdapter.stream(
			sampleRequest("anthropic", "claude-sonnet-4-6"),
		)) {
			anthropicEvents.push(ev);
		}
		expect(
			anthropicEvents.some(
				(e) => e.kind === "failed" && /custom base URL/i.test(e.error.message),
			),
		).toBe(true);
		expect(fetchedUrls).toEqual([]);
	});

	it("uses the selected environment API key instead of a stale saved direct API key when switching to api_key_env", async () => {
		const { projectRoot, userHome } = createSandbox();
		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv: (name) => (name === "OPENAI_API_KEY" ? "fixture-env-key-B" : undefined),
			fetchImpl: disabledFetch,
		});
		const initial = await settingsService.read();
		const withDirect = await settingsService.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.auth_source", value: "api_key" },
				{ key: "models.providers.openai.api_key", value: "fixture-direct-key-A" },
				{ key: "models.providers.openai.model_id", value: "gpt-5.6-sol" },
			],
		});
		// Switch to api_key_env (Setup Guide also resets api_key)
		await settingsService.save("global", {
			revision: withDirect.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.local_oauth_enabled", value: false },
				{ key: "models.providers.openai.auth_source", value: "api_key_env" },
				{ key: "models.providers.openai.api_key_env", value: "OPENAI_API_KEY" },
				{ key: "models.providers.openai.api_key", reset: true },
			],
		});
		const loaded = await loadProjectConfig({ projectRoot, userHome });
		expect(loaded.config.models.configured && loaded.config.models.ok).toBe(true);
		if (!loaded.config.models.configured || !loaded.config.models.ok) return;

		let sentAuthHeader: string | null = null;
		const spyFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			sentAuthHeader = new Headers(init?.headers).get("authorization");
			return new Response(
				[
					'data: {"type":"response.output_text.delta","delta":"ok"}',
					"",
					'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}',
					"",
				].join("\n"),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		}) as typeof fetch;

		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: loaded.config.models.config,
			liveProviderCalls: true,
			readEnv: (name) => (name === "OPENAI_API_KEY" ? "fixture-env-key-B" : undefined),
			fetch: spyFetch,
		});
		const openaiAdapter = adapters.find((a) => a.id === "openai");
		expect(openaiAdapter).toBeDefined();
		if (!openaiAdapter) return;
		for await (const _ev of openaiAdapter.stream({
			request: {
				model: { provider_id: "openai", model_id: "gpt-5.6-sol" },
				input: [
					{
						kind: "instruction",
						role_hint: "system",
						layer: "base_instructions",
						text: "Base.",
						priority: 1,
					},
					{
						kind: "history",
						role_hint: "user",
						layer: "owning_actor_history",
						text: "hi",
						priority: 2,
					},
				],
				provenance: {
					session_id: "session_1",
					conversation_id: "conversation_1",
					turn_id: "turn_1",
					actor_id: "actor_1",
				},
			},
		})) {
			// consume stream
		}
		expect(sentAuthHeader).toBe("Bearer fixture-env-key-B");
	});

	it("uses the env key for BOTH catalog refresh and live inference when switching a custom provider to api_key_env even while a stale direct key remains stored", async () => {
		const { projectRoot, userHome } = createSandbox();
		const readEnv = (name: string) =>
			name === "CUSTOM_KEY_B" ? "fixture-env-key-B" : undefined;
		const sentHeaders: { url: string; auth: string | null }[] = [];
		const spyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			sentHeaders.push({ url, auth: new Headers(init?.headers).get("authorization") });
			if (url.endsWith("/models")) {
				return new Response(
					JSON.stringify({ data: [{ id: "custom-model-1" }] }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(
				[
					'data: {"type":"response.output_text.delta","delta":"ok"}',
					"",
					'data: {"type":"response.completed","response":{"id":"resp_c1","status":"completed"}}',
					"",
				].join("\n"),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		}) as typeof fetch;

		const settingsService = await createSettingsService({
			projectRoot,
			userHome,
			readEnv,
			fetchImpl: spyFetch,
		});
		const initial = await settingsService.read();
		const withDirect = await settingsService.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{
					key: "models.custom_providers",
					value: [
						{
							id: "my_custom",
							label: "My Custom",
							protocol: "openai_responses",
							base_url: "https://custom.gateway.example/v1",
							auth_source: "api_key",
							api_key: "fixture-direct-key-A",
						},
					],
				},
			],
		});
		// Switch ONLY auth_source + api_key_env without clearing direct Key A from credentials.json
		sentHeaders.length = 0;
		await settingsService.save("global", {
			revision: withDirect.scopes.global.revision,
			changes: [
				{
					key: "models.custom_providers",
					value: [
						{
							id: "my_custom",
							label: "My Custom",
							protocol: "openai_responses",
							base_url: "https://custom.gateway.example/v1",
							auth_source: "api_key_env",
							api_key_env: "CUSTOM_KEY_B",
						},
					],
				},
			],
		});
		await settingsService.refreshProviders?.({ provider_id: "my_custom" });
		const catalogCalls = sentHeaders.filter((c) => c.url.endsWith("/models"));
		expect(catalogCalls.length).toBeGreaterThan(0);
		for (const call of catalogCalls) {
			expect(call.auth).toBe("Bearer fixture-env-key-B");
		}

		const loaded = await loadProjectConfig({ projectRoot, userHome });
		expect(loaded.config.models.configured && loaded.config.models.ok).toBe(true);
		if (!loaded.config.models.configured || !loaded.config.models.ok) return;
		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: loaded.config.models.config,
			liveProviderCalls: true,
			readEnv,
			fetch: spyFetch,
		});
		const customAdapter = adapters.find((a) => a.id === "my_custom");
		expect(customAdapter).toBeDefined();
		if (!customAdapter) return;
		sentHeaders.length = 0;
		for await (const _ev of customAdapter.stream({
			request: {
				model: { provider_id: "my_custom", model_id: "custom-model-1" },
				input: [
					{
						kind: "instruction",
						role_hint: "system",
						layer: "base_instructions",
						text: "Base.",
						priority: 1,
					},
					{
						kind: "history",
						role_hint: "user",
						layer: "owning_actor_history",
						text: "hi",
						priority: 2,
					},
				],
				provenance: {
					session_id: "session_1",
					conversation_id: "conversation_1",
					turn_id: "turn_1",
					actor_id: "actor_1",
				},
			},
		})) {
			// consume stream
		}
		expect(sentHeaders.length).toBeGreaterThan(0);
		for (const call of sentHeaders) {
			expect(call.auth).toBe("Bearer fixture-env-key-B");
		}
	});
});
