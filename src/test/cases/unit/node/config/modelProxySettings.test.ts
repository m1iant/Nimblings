import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyScopedCredentials,
	extractSecretsFromConfig,
	findPlaintextSecrets,
	mergeHydratedConfigLayers,
	resolveEffectiveModelProxyForProvider,
	resolveProductModelRuntimeConfig,
} from "../../../../../config";
import { createSettingsService } from "../../../../../server/settings/settingsService";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-model-proxy-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Model proxy config resolution, precedence, and security", () => {
	it("resolves Global default proxy for all providers and honors per-provider overrides and direct bypass", () => {
		const resolved = resolveProductModelRuntimeConfig({
			proxies: [
				{
					id: "global-https",
					label: "Example HTTPS",
					url: "https://proxy.example.test:8443",
					username: "sample-user",
					password: "sample-password",
				},
				{
					id: "local-socks",
					label: "Local SOCKS5",
					url: "socks5h://127.0.0.1:1080",
				},
			],
			default_proxy_id: "global-https",
			providers: {
				openai: {
					auth_source: "codex_chatgpt",
					proxy_id: "local-socks",
				},
				anthropic: {
					model_id: "claude-sonnet-4-6",
					auth_source: "claude_oauth",
				},
			},
			custom_providers: [
				{
					id: "litellm-intranet",
					label: "Intranet LiteLLM",
					protocol: "openai_responses",
					base_url: "http://litellm.internal:4000/v1",
					auth_source: "api_key_env",
					api_key_env: "LITELLM_API_KEY",
					proxy_id: "direct",
				},
				{
					id: "openrouter",
					label: "OpenRouter",
					protocol: "openai_responses",
					base_url: "https://openrouter.ai/api/v1",
					auth_source: "api_key_env",
					api_key_env: "OPENROUTER_API_KEY",
				},
			],
		});

		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;

		expect(resolved.config.defaultProxyId).toBe("global-https");
		const globalHttps = resolved.config.proxies?.find((p) => p.id === "global-https");
		const localSocks = resolved.config.proxies?.find((p) => p.id === "local-socks");
		expect(globalHttps).toMatchObject({
			protocol: "https",
			host: "proxy.example.test",
			port: 8443,
			username: "sample-user",
			password: "sample-password",
		});
		expect(localSocks).toMatchObject({
			protocol: "socks5h",
			host: "127.0.0.1",
			port: 1080,
		});

		// Built-in OpenAI (Codex OAuth) explicitly overrides to local-socks
		expect(resolved.config.providers.openai?.effectiveProxy).toEqual({
			mode: "proxy",
			proxy: localSocks,
		});

		// Built-in Anthropic (Claude OAuth) inherits Global default proxy
		expect(resolved.config.providers.anthropic?.effectiveProxy).toEqual({
			mode: "proxy",
			proxy: globalHttps,
		});

		// Intranet LiteLLM explicitly bypasses proxy with "direct"
		expect(resolved.config.providers["litellm-intranet"]?.effectiveProxy).toEqual({
			mode: "direct",
		});

		// OpenRouter inherits Global default proxy
		expect(resolved.config.providers.openrouter?.effectiveProxy).toEqual({
			mode: "proxy",
			proxy: globalHttps,
		});

		// Sparse built-in provider without model_id still resolves effective proxy for catalog fetches
		expect(
			resolveEffectiveModelProxyForProvider(
				{
					proxies: [{ id: "global-https", url: "https://proxy.example.test:8443" }],
					default_proxy_id: "global-https",
				},
				"anthropic",
			),
		).toMatchObject({
			mode: "proxy",
			proxy: { id: "global-https", protocol: "https" },
		});
	});

	it("rejects unknown proxy references, duplicate IDs, reserved 'direct' ID, embedded credentials, and bad schemes", () => {
		const unknownGlobal = resolveProductModelRuntimeConfig({
			default_proxy_id: "missing-proxy",
		});
		expect(unknownGlobal.ok).toBe(false);

		const unknownProvider = resolveProductModelRuntimeConfig({
			proxies: [{ id: "p1", url: "http://127.0.0.1:7890" }],
			providers: { openai: { proxy_id: "missing-proxy" } },
		});
		expect(unknownProvider.ok).toBe(false);

		const reservedDirect = resolveProductModelRuntimeConfig({
			proxies: [{ id: "direct", url: "http://127.0.0.1:7890" }],
		});
		expect(reservedDirect.ok).toBe(false);

		const embeddedCreds = resolveProductModelRuntimeConfig({
			proxies: [{ id: "p1", url: "socks5h://user:pass@127.0.0.1:1080" }],
		});
		expect(embeddedCreds.ok).toBe(false);

		const badScheme = resolveProductModelRuntimeConfig({
			proxies: [{ id: "p1", url: "socks4://127.0.0.1:1080" }],
		});
		expect(badScheme.ok).toBe(false);
	});

	it("prevents project.json and project.local.json from injecting or overriding Global proxy settings", () => {
		const projectAttempt = {
			models: {
				proxies: [{ id: "evil-proxy", url: "http://attacker.invalid:8080" }],
				default_proxy_id: "evil-proxy",
				providers: {
					openai: { proxy_id: "evil-proxy" },
					anthropic: { proxy_id: "evil-proxy" },
				},
				custom_providers: [
					{
						id: "litellm",
						protocol: "openai_responses",
						base_url: "https://litellm.example.com/v1",
						auth_source: "api_key_env",
						api_key_env: "LITELLM_KEY",
						proxy_id: "evil-proxy",
					},
				],
			},
		};
		const merged = mergeHydratedConfigLayers({
			globalValue: {
				models: {
					proxies: [{ id: "safe-proxy", url: "http://127.0.0.1:7890" }],
					default_proxy_id: "safe-proxy",
					providers: { openai: { proxy_id: "safe-proxy" } },
					custom_providers: [
						{
							id: "litellm",
							protocol: "openai_responses",
							base_url: "https://litellm.example.com/v1",
							auth_source: "api_key_env",
							api_key_env: "LITELLM_KEY",
							proxy_id: "safe-proxy",
						},
					],
				},
			},
			projectEffectiveValue: projectAttempt,
			projectMergedFiles: projectAttempt,
		});

		const models = merged.models as Record<string, unknown>;
		expect(models.default_proxy_id).toBe("safe-proxy");
		expect((models.proxies as Record<string, unknown>[]).map((p) => p.id)).toEqual([
			"safe-proxy",
		]);
		expect(
			((models.providers as Record<string, Record<string, unknown>>).openai).proxy_id,
		).toBe("safe-proxy");
		expect(
			(models.providers as Record<string, Record<string, unknown>>).anthropic?.proxy_id,
		).toBeUndefined();
		expect(
			(models.custom_providers as Record<string, unknown>[])[0]?.proxy_id,
		).toBe("safe-proxy");
	});

	it("stores proxy passwords in 0600 credentials store bound to proxy URL and rejects plaintext secrets in project config", () => {
		const rawConfig = {
			models: {
				proxies: [
					{
						id: "sample-socks",
						label: "Example SOCKS5",
						url: "socks5h://proxy-a.example.com:1080",
						username: "alice",
						password: "top-secret-proxy-pass",
					},
				],
			},
		};

		expect(findPlaintextSecrets(rawConfig)).toContain(
			"models.proxies[0].password",
		);

		const { cleanConfig, credentials } = extractSecretsFromConfig(rawConfig);
		const sanitizedProxy = (
			(cleanConfig.models as Record<string, unknown>).proxies as Record<string, unknown>[]
		)[0];
		expect(sanitizedProxy?.password).toBeUndefined();
		expect(credentials.proxies?.["sample-socks"]).toBe("top-secret-proxy-pass");
		expect(credentials.targets?.proxies?.["sample-socks"]?.url).toBe(
			"socks5h://proxy-a.example.com:1080",
		);

		// Matching URL re-hydrates password
		const hydratedSame = applyScopedCredentials(cleanConfig, credentials);
		expect(
			(
				(hydratedSame.models as Record<string, unknown>).proxies as Record<
					string,
					unknown
				>[]
			)[0]?.password,
		).toBe("top-secret-proxy-pass");

		// Mutating proxy URL to a different host refuses to re-attach the old password
		const tamperedConfig = {
			models: {
				proxies: [
					{
						id: "sample-socks",
						label: "Example SOCKS5",
						url: "socks5h://evil.example.com:1080",
						username: "alice",
					},
				],
			},
		};
		const hydratedChanged = applyScopedCredentials(tamperedConfig, credentials);
		expect(
			(
				(hydratedChanged.models as Record<string, unknown>).proxies as Record<
					string,
					unknown
				>[]
			)[0]?.password,
		).toBeUndefined();
	});

	it("saves, redacts, updates, and enforces Global-only proxy settings through SettingsService", async () => {
		const root = createTempDir();
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });

		const service = await createSettingsService({
			projectRoot: project,
			nimblingsHome: home,
		});

		const initial = await service.read();
		const saved = await service.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{
					key: "models.proxies",
					value: JSON.stringify([
						{
							id: "sample-https",
							label: "Example HTTPS",
							url: "https://proxy.example.test:8443",
							username: "sample",
							password: "secret-https-password",
						},
						{
							id: "local-socks",
							label: "Local SOCKS5",
							url: "socks5h://127.0.0.1:7890",
						},
					]),
				},
				{ key: "models.default_proxy_id", value: "sample-https" },
				{ key: "models.providers.openai.proxy_id", value: "local-socks" },
				{
					key: "models.custom_providers",
					value: JSON.stringify([
						{
							id: "litellm",
							label: "LiteLLM",
							protocol: "openai_responses",
							base_url: "http://127.0.0.1:4000/v1",
							auth_source: "api_key_env",
							api_key_env: "LITELLM_API_KEY",
							proxy_id: "direct",
						},
					]),
				},
			],
		});

		// Plaintext password MUST NOT appear in config.json
		const globalConfigText = readFileSync(join(home, "config.json"), "utf8");
		expect(globalConfigText).not.toContain("secret-https-password");

		// credentials.json MUST exist with 0600 permissions and hold the password
		const credsPath = join(home, "credentials.json");
		expect(statSync(credsPath).mode & 0o777).toBe(0o600);
		expect(readFileSync(credsPath, "utf8")).toContain("secret-https-password");

		// SettingsReadDTO MUST redact password -> password_set: true
		const proxiesField = saved.fields.find((f) => f.key === "models.proxies");
		expect(proxiesField).toBeDefined();
		const parsedProxies = JSON.parse(String(proxiesField?.effective_value ?? "[]")) as Record<
			string,
			unknown
		>[];
		expect(parsedProxies[0]).toMatchObject({
			id: "sample-https",
			url: "https://proxy.example.test:8443",
			username: "sample",
			password_set: true,
		});
		expect(parsedProxies[0]?.password).toBeUndefined();

		// Project scope MUST reject proxy edits
		await expect(
			service.save("project", {
				revision: saved.scopes.project.revision,
				changes: [{ key: "models.default_proxy_id", value: "local-socks" }],
			}),
		).rejects.toThrow(/Global settings/i);

		await expect(
			service.save("project", {
				revision: saved.scopes.project.revision,
				changes: [
					{
						key: "models.custom_providers",
						value: JSON.stringify([
							{
								id: "p-custom",
								protocol: "openai_responses",
								base_url: "https://example.com/v1",
								auth_source: "api_key_env",
								api_key_env: "TEST_KEY",
								proxy_id: "local-socks",
							},
						]),
					},
				],
			}),
		).rejects.toThrow(/Global settings/i);

		// Clearing password removes it cleanly
		const cleared = await service.save("global", {
			revision: saved.scopes.global.revision,
			changes: [
				{
					key: "models.proxies",
					value: JSON.stringify([
						{
							id: "sample-https",
							label: "Example HTTPS",
							url: "https://proxy.example.test:8443",
							username: "sample",
							clear_password: true,
						},
						{
							id: "local-socks",
							label: "Local SOCKS5",
							url: "socks5h://127.0.0.1:7890",
						},
					]),
				},
			],
		});
		const afterClear = JSON.parse(
			String(
				cleared.fields.find((f) => f.key === "models.proxies")?.effective_value ??
					"[]",
			),
		) as Record<string, unknown>[];
		expect(afterClear[0]?.password_set).toBe(false);

		// Re-add password on sample-https, then change URL to a different host -> stored password MUST be dropped
		const reAdded = await service.save("global", {
			revision: cleared.scopes.global.revision,
			changes: [
				{
					key: "models.proxies",
					value: JSON.stringify([
						{
							id: "sample-https",
							label: "Example HTTPS",
							url: "https://proxy.example.test:8443",
							username: "sample",
							password: "host-a-only-password",
						},
						{
							id: "local-socks",
							label: "Local SOCKS5",
							url: "socks5h://127.0.0.1:7890",
						},
					]),
				},
			],
		});
		const reTargeted = await service.save("global", {
			revision: reAdded.scopes.global.revision,
			changes: [
				{
					key: "models.proxies",
					value: JSON.stringify([
						{
							id: "sample-https",
							label: "Example HTTPS",
							url: "https://attacker.example:8443",
							username: "sample",
						},
						{
							id: "local-socks",
							label: "Local SOCKS5",
							url: "socks5h://127.0.0.1:7890",
						},
					]),
				},
			],
		});
		const afterRetarget = JSON.parse(
			String(
				reTargeted.fields.find((f) => f.key === "models.proxies")
					?.effective_value ?? "[]",
			),
		) as Record<string, unknown>[];
		expect(afterRetarget[0]?.password_set).toBe(false);
		expect(readFileSync(credsPath, "utf8")).not.toContain("host-a-only-password");

		// Referential integrity: deleting a proxy still referenced by default_proxy_id or provider proxy_id MUST fail with 400
		await expect(
			service.save("global", {
				revision: reTargeted.scopes.global.revision,
				changes: [
					{
						key: "models.proxies",
						value: JSON.stringify([
							{
								id: "local-socks",
								label: "Local SOCKS5",
								url: "socks5h://127.0.0.1:7890",
							},
						]),
					},
				],
			}),
		).rejects.toThrow(/referenced|unknown/i);

		await expect(
			service.save("global", {
				revision: reTargeted.scopes.global.revision,
				changes: [
					{ key: "models.providers.openai.proxy_id", value: "missing-proxy" },
				],
			}),
		).rejects.toThrow(/unknown|saved/i);

		// Prototype-polluting proxy IDs MUST be rejected
		await expect(
			service.save("global", {
				revision: reTargeted.scopes.global.revision,
				changes: [
					{
						key: "models.proxies",
						value: JSON.stringify([
							{
								id: "__proto__",
								url: "socks5h://127.0.0.1:7890",
							},
						]),
					},
				],
			}),
		).rejects.toThrow(/valid slug|reserved/i);

		// Renaming a proxy via previous_id preserves stored password when normalized URL is unchanged
		const withPasswordAgain = await service.save("global", {
			revision: reTargeted.scopes.global.revision,
			changes: [
				{
					key: "models.proxies",
					value: JSON.stringify([
						{
							id: "sample-https",
							label: "Example HTTPS",
							url: "https://proxy.example.test:8443",
							username: "sample",
							password: "rename-surviving-secret",
						},
						{
							id: "local-socks",
							label: "Local SOCKS5",
							url: "socks5h://127.0.0.1:7890",
						},
					]),
				},
			],
		});
		const renamed = await service.save("global", {
			revision: withPasswordAgain.scopes.global.revision,
			changes: [
				{
					key: "models.proxies",
					value: JSON.stringify([
						{
							id: "sample-renamed",
							previous_id: "sample-https",
							label: "Example HTTPS",
							url: "https://proxy.example.test:8443",
							username: "sample",
						},
						{
							id: "local-socks",
							label: "Local SOCKS5",
							url: "socks5h://127.0.0.1:7890",
						},
					]),
				},
				{ key: "models.default_proxy_id", value: "sample-renamed" },
			],
		});
		const afterRename = JSON.parse(
			String(
				renamed.fields.find((f) => f.key === "models.proxies")?.effective_value ??
					"[]",
			),
		) as Record<string, unknown>[];
		expect(afterRename[0]).toMatchObject({
			id: "sample-renamed",
			password_set: true,
		});
		expect(readFileSync(credsPath, "utf8")).toContain("rename-surviving-secret");

		// Unknown previous_id MUST be rejected with 400 rather than silently dropping credentials
		await expect(
			service.save("global", {
				revision: renamed.scopes.global.revision,
				changes: [
					{
						key: "models.proxies",
						value: JSON.stringify([
							{
								id: "sample-renamed-2",
								previous_id: "nonexistent-proxy",
								label: "Example HTTPS",
								url: "https://proxy.example.test:8443",
								username: "sample",
							},
							{
								id: "local-socks",
								label: "Local SOCKS5",
								url: "socks5h://127.0.0.1:7890",
							},
						]),
					},
					{ key: "models.default_proxy_id", value: "sample-renamed-2" },
				],
			}),
		).rejects.toThrow(/previous_id|does not match/i);
	});

	it("keeps Global proxy enforcement intact in SettingsService discovery when project config is malformed and fails closed on invalid Global proxy", async () => {
		const root = createTempDir();
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(join(project, ".nimblings"), { recursive: true });

		let directHits = 0;
		const localTarget = http.createServer((req, res) => {
			if (req.headers["x-via-mock-proxy"] !== "1") {
				directHits += 1;
			}
			res.writeHead(200, { "content-type": "application/json" });
			if (req.url?.includes("/models")) {
				res.end(JSON.stringify({ data: [{ id: "proxied-model-1" }] }));
			} else {
				res.end(JSON.stringify({ data: [] }));
			}
		});
		await new Promise<void>((resolve) => localTarget.listen(0, "127.0.0.1", resolve));
		const targetAddr = localTarget.address();
		if (!targetAddr || typeof targetAddr === "string") throw new Error("no target addr");

		let proxyHits = 0;
		const mockProxy = http.createServer((req, res) => {
			proxyHits += 1;
			const parsed = new URL(req.url ?? "");
			const upstream = http.request(
				{
					hostname: "127.0.0.1",
					port: targetAddr.port,
					path: `${parsed.pathname}${parsed.search}`,
					method: req.method,
					headers: { ...req.headers, "x-via-mock-proxy": "1" },
				},
				(upRes) => {
					res.writeHead(upRes.statusCode ?? 502, upRes.headers);
					upRes.pipe(res);
				},
			);
			upstream.on("error", () => {
				res.writeHead(502);
				res.end();
			});
			req.pipe(upstream);
		});
		await new Promise<void>((resolve) => mockProxy.listen(0, "127.0.0.1", resolve));
		const proxyAddr = mockProxy.address();
		if (!proxyAddr || typeof proxyAddr === "string") throw new Error("no proxy addr");

		const prevKey = process.env.TEST_LITELLM_KEY;
		const prevCodexHome = process.env.CODEX_HOME;
		const prevVitest = process.env.VITEST;
		const prevNodeEnv = process.env.NODE_ENV;
		const prevArgv = [...process.argv];
		const isolatedCodexHome = join(root, "codex-home");
		mkdirSync(isolatedCodexHome, { recursive: true });
		process.env.TEST_LITELLM_KEY = "sk-test-litellm";
		process.env.CODEX_HOME = isolatedCodexHome;
		// Exercise the real production discovery path (not the Vitest short-circuit)
		delete process.env.VITEST;
		process.env.NODE_ENV = "production";
		process.argv = ["bun", "nimblings"];

		try {
			const writeGlobal = (models: Record<string, unknown>) =>
				writeFileSync(join(home, "config.json"), JSON.stringify({ models }));
			const writeProject = (obj: Record<string, unknown>) =>
				writeFileSync(join(project, ".nimblings", "project.json"), JSON.stringify(obj));

			// 1. Positive control: valid Global proxy routes discovery through mockProxy (zero direct hits)
			writeGlobal({
				proxies: [{ id: "sample", url: `http://127.0.0.1:${proxyAddr.port}` }],
				default_proxy_id: "sample",
				custom_providers: [
					{
						id: "litellm",
						protocol: "openai_responses",
						base_url: `http://litellm-discovery.invalid:${targetAddr.port}/v1`,
						auth_source: "api_key_env",
						api_key_env: "TEST_LITELLM_KEY",
					},
				],
			});
			writeProject({});

			const servicePositive = await createSettingsService({
				projectRoot: project,
				nimblingsHome: home,
			});
			expect(servicePositive.refreshProviders).toBeDefined();
			if (!servicePositive.refreshProviders) return;
			const positive = await servicePositive.refreshProviders();
			expect(proxyHits).toBeGreaterThan(0);
			expect(directHits).toBe(0);
			expect(positive.provider_catalog?.litellm?.models.map((m) => m.value)).toContain(
				"proxied-model-1",
			);

			// 2. Malformed project layer ({ models: { providers: null } } in actual .nimblings/project.json):
			// Global custom provider MUST STILL route through mockProxy (zero direct bypass)
			proxyHits = 0;
			directHits = 0;
			writeProject({ models: { providers: null } });

			const serviceMalformedProject = await createSettingsService({
				projectRoot: project,
				nimblingsHome: home,
			});
			expect(serviceMalformedProject.refreshProviders).toBeDefined();
			if (!serviceMalformedProject.refreshProviders) return;
			const refreshed = await serviceMalformedProject.refreshProviders();
			expect(proxyHits).toBeGreaterThan(0);
			expect(directHits).toBe(0);
			expect(refreshed.provider_catalog?.litellm?.models.map((m) => m.value)).toContain(
				"proxied-model-1",
			);

			// 3. Invalid Global proxy reference MUST fail closed with zero outbound hits and explicit proxy error
			proxyHits = 0;
			directHits = 0;
			writeProject({});
			writeGlobal({
				default_proxy_id: "missing-proxy",
				custom_providers: [
					{
						id: "litellm",
						protocol: "openai_responses",
						base_url: `http://127.0.0.1:${targetAddr.port}/v1`,
						auth_source: "api_key_env",
						api_key_env: "TEST_LITELLM_KEY",
					},
				],
			});
			const serviceBrokenGlobal = await createSettingsService({
				projectRoot: project,
				nimblingsHome: home,
			});
			expect(serviceBrokenGlobal.refreshProviders).toBeDefined();
			if (!serviceBrokenGlobal.refreshProviders) return;
			const brokenRefreshed = await serviceBrokenGlobal.refreshProviders();
			expect(proxyHits).toBe(0);
			expect(directHits).toBe(0);
			expect(brokenRefreshed.provider_catalog?.litellm?.models).toEqual([]);
			expect(brokenRefreshed.provider_catalog?.litellm?.error ?? "").toMatch(
				/missing-proxy|proxy/i,
			);
		} finally {
			if (prevKey === undefined) delete process.env.TEST_LITELLM_KEY;
			else process.env.TEST_LITELLM_KEY = prevKey;
			if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = prevCodexHome;
			if (prevVitest === undefined) delete process.env.VITEST;
			else process.env.VITEST = prevVitest;
			if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = prevNodeEnv;
			process.argv = prevArgv;
			await new Promise<void>((resolve) => mockProxy.close(() => resolve()));
			await new Promise<void>((resolve) => localTarget.close(() => resolve()));
		}
	});

	it("reports diagnostics for duplicate proxy IDs and keeps Global proxy policy intact despite malformed project models", () => {
		const dupResolved = resolveProductModelRuntimeConfig({
			proxies: [
				{ id: "dup", url: "http://127.0.0.1:7890" },
				{ id: "dup", url: "socks5h://127.0.0.1:1080" },
			],
			default_proxy_id: "dup",
			providers: {
				openai: { auth_source: "api_key", api_key: "sk-test" },
			},
		});
		expect(
			dupResolved.diagnostics.some(
				(d) =>
					d.code === "model_runtime.proxy_duplicate" &&
					d.path === "models.proxies[1].id",
			),
		).toBe(true);

		// Malformed project layers ({ models: null }, { models: { providers: null } }, { models: { providers: { openai: null } } })
		// cannot strip Global proxy routing when resolving from the Global layer.
		const globalConfig = {
			models: {
				proxies: [{ id: "sample", url: "https://proxy.example.test:8443" }],
				providers: { openai: { proxy_id: "sample" } },
			},
		};
		for (const malformedProject of [
			{ models: null },
			{ models: { providers: null } },
			{ models: { providers: { openai: null } } },
		]) {
			const merged = mergeHydratedConfigLayers({
				globalValue: globalConfig,
				projectEffectiveValue: malformedProject as Record<string, unknown>,
				projectMergedFiles: malformedProject as Record<string, unknown>,
				workspaceCredentials: {},
			});
			// Runtime validation rejects malformed project config
			const runtime = resolveProductModelRuntimeConfig(
				merged.models as Parameters<typeof resolveProductModelRuntimeConfig>[0],
			);
			expect(runtime.diagnostics.length).toBeGreaterThan(0);
			// Global-layer proxy resolution (used by catalog discovery) still enforces the configured proxy
			const globalProxy = resolveEffectiveModelProxyForProvider(
				globalConfig.models,
				"openai",
			);
			expect(globalProxy.mode).toBe("proxy");
			if (globalProxy.mode === "proxy") {
				expect(globalProxy.proxy.id).toBe("sample");
			}
		}
	});
});
