import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	decodeMcpServersEdit,
	loadProjectConfig,
	readCredentialsFileSync,
	readLayeredConfig,
	resolveMcpServerEntry,
	writeCredentialsFileAtomic,
} from "../../../../../config";
import { generateAuxiliaryModelResponse } from "../../../../../model";
import { createRuntimeModelProviderAdapters } from "../../../../../model/adapterFactory";
import { createProductImageRuntimeCapabilities } from "../../../../../server/settings/imageRuntimeCapabilities";
import { createSettingsService } from "../../../../../server/settings/settingsService";
import { createConfiguredOpenAiImageBackend } from "../../../../../tools";
import { fieldInput } from "../../../../../webUI/settings/settingsDraft";
import { withReplayCliHome } from "../../../../tooling/replay/commands/replayCliHome";

const tempRoots: string[] = [];

afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function createFixture() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-task3-"));
	tempRoots.push(root);
	const nimblingsHome = join(root, "nimblings-home");
	const projectRoot = join(root, "project");
	const userHome = join(root, "user-home");
	mkdirSync(nimblingsHome, { recursive: true });
	mkdirSync(projectRoot, { recursive: true });
	mkdirSync(userHome, { recursive: true });
	const paths = {
		root,
		projectRoot,
		nimblingsHome,
		userHome,
		globalConfigPath: join(nimblingsHome, "config.json"),
		credentialsPath: join(nimblingsHome, "credentials.json"),
		projectConfigPath: join(projectRoot, ".nimblings", "project.json"),
		projectLocalConfigPath: join(projectRoot, ".nimblings", "project.local.json"),
	};
	return {
		...paths,
		input: {
			projectRoot,
			nimblingsHome,
			userHome,
		},
		writeJson(filePath: string, value: unknown) {
			mkdirSync(dirname(filePath), { recursive: true });
			writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
		},
	};
}

describe("3-layer config merging (global -> project.json -> project.local.json)", () => {
	it("merges global, project.json, and project.local.json in strict precedence order", async () => {
		const f = createFixture();
		f.writeJson(f.globalConfigPath, {
			runtime_limits: {
				max_model_calls_per_turn: 10,
				max_tool_invocations_per_turn: 20,
				max_repair_attempts_per_node: 1,
			},
			models: {
				default_provider_id: "openai",
				providers: {
					openai: { model_id: "gpt-5.6-terra", reasoning_effort: "low" },
				},
			},
		});
		f.writeJson(f.projectConfigPath, {
			runtime_limits: {
				max_tool_invocations_per_turn: 30,
				max_repair_attempts_per_node: 3,
			},
			models: {
				providers: {
					openai: { model_id: "gpt-6.2-sol" },
				},
			},
		});
		f.writeJson(f.projectLocalConfigPath, {
			runtime_limits: {
				max_repair_attempts_per_node: 5,
			},
			models: {
				providers: {
					openai: { reasoning_effort: "high" },
				},
			},
		});

		const loaded = await loadProjectConfig(f.input);
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.source.found).toBe(true);
		expect(loaded.source.configPath).toBe(f.projectConfigPath);
		expect(loaded.config.runtimeLimits).toMatchObject({
			maxModelCallsPerTurn: 10,
			maxToolInvocationsPerTurn: 30,
			maxRepairAttemptsPerNode: 5,
		});
		expect(loaded.config.models).toMatchObject({
			configured: true,
			ok: true,
			config: {
				providers: {
					openai: {
						modelId: "gpt-6.2-sol",
						reasoningEffort: "high",
					},
				},
			},
		});
	});

	it("ignores legacy <project>/.nimblings/config.json files", async () => {
		const f = createFixture();
		f.writeJson(join(f.projectRoot, ".nimblings", "config.json"), {
			runtime_limits: { max_repair_attempts_per_node: 9 },
		});

		const loaded = await loadProjectConfig(f.input);
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.source.found).toBe(false);
		expect(loaded.config.runtimeLimits.maxRepairAttemptsPerNode).toBe(2);
	});

	it("marks source.found true when only project.local.json exists and detects its edits in revision", async () => {
		const f = createFixture();
		const before = await loadProjectConfig(f.input);
		expect(before.source.found).toBe(false);
		expect(before.source.revisions?.project).toBe("missing");

		f.writeJson(f.projectLocalConfigPath, {
			runtime_limits: { max_repair_attempts_per_node: 4 },
		});
		const after = await loadProjectConfig(f.input);
		expect(after.source.found).toBe(true);
		expect(after.config.runtimeLimits.maxRepairAttemptsPerNode).toBe(4);
		expect(after.source.revisions?.project).not.toBe("missing");
	});
});

describe("hard rejection of plaintext secrets in project configuration files", () => {
	it.each([
		["project.json", "project_config.plaintext_secret_forbidden"],
		["project.local.json", "project_local_config.plaintext_secret_forbidden"],
	] as const)(
		"rejects and strips provider api_key, custom_providers api_key, and literal MCP env/headers in %s",
		async (filename, expectedCode) => {
			const f = createFixture();
			const target =
				filename === "project.json"
					? f.projectConfigPath
					: f.projectLocalConfigPath;
			f.writeJson(target, {
				models: {
					default_provider_id: "openai",
					providers: {
						openai: {
							model_id: "gpt-6.2-sol",
							auth_source: "api_key",
							api_key: "sk-forbidden-project-secret",
						},
					},
					custom_providers: [
						{
							id: "corp",
							protocol: "openai_responses",
							base_url: "https://llm.example.invalid/v1",
							auth_source: "api_key",
							api_key: "sk-forbidden-custom-secret",
						},
					],
				},
				mcp: {
					servers: [
						{
							server_id: "local_stdio",
							transport: {
								kind: "stdio",
								command: "node",
								env: {
									SAFE_REF: "${ALLOWED_ENV_VAR}",
									LEAKED_TOKEN: "plain-stdio-secret",
								},
							},
						},
						{
							server_id: "remote_http",
							transport: {
								kind: "streamable_http",
								url: "https://mcp.example.invalid",
								headers: {
									Authorization: "Bearer ${ALLOWED_HTTP_TOKEN}",
									"X-Api-Key": "plain-http-secret",
								},
							},
						},
					],
				},
			});

			const loaded = await loadProjectConfig(f.input);
			const secretDiagnostics = loaded.diagnostics.filter(
				(d) => d.code === expectedCode,
			);
			expect(secretDiagnostics.map((d) => d.path)).toEqual([
				"models.providers.openai.api_key",
				"models.custom_providers[0].api_key",
				"mcp.servers[0].transport.env.LEAKED_TOKEN",
				"mcp.servers[1].transport.headers.X-Api-Key",
			]);
			expect(JSON.stringify(loaded.config)).not.toContain(
				"sk-forbidden-project-secret",
			);
			expect(JSON.stringify(loaded.config)).not.toContain(
				"sk-forbidden-custom-secret",
			);
			expect(JSON.stringify(loaded.config)).not.toContain("plain-stdio-secret");
			expect(JSON.stringify(loaded.config)).not.toContain("plain-http-secret");
			if (loaded.config.models.configured && loaded.config.models.ok) {
				expect(loaded.config.models.config.providers.openai?.apiKey).toBeUndefined();
				expect(
					loaded.config.models.config.customProviders?.find((p) => p.id === "corp")
						?.apiKey,
				).toBeUndefined();
			}

			// SettingsService refuses to save or apply while a forbidden secret exists in project files.
			const service = await createSettingsService({
				...f.input,
				applyRuntime: async () => {},
			});
			const dto = await service.read();
			await expect(
				service.save("project", {
					revision: dto.scopes.project.revision,
					changes: [{ key: "image_generation.enabled", value: false }],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
			await expect(
				service.apply({
					revisions: {
						global: dto.scopes.global.revision,
						project: dto.scopes.project.revision,
					},
				}),
			).rejects.toMatchObject({ statusCode: 400 });
		},
	);

	it("allows ${ENV_VAR} placeholders in project.json and project.local.json without diagnostics", async () => {
		const f = createFixture();
		f.writeJson(f.projectConfigPath, {
			mcp: {
				servers: [
					{
						server_id: "team_mcp",
						transport: {
							kind: "streamable_http",
							url: "https://mcp.example.invalid",
							headers: {
								Authorization: "Bearer ${TEAM_MCP_TOKEN}",
								"X-Workspace": "${TEAM_WORKSPACE_ID}",
							},
						},
					},
				],
			},
		});
		const loaded = await loadProjectConfig(f.input);
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.mcpServers).toHaveLength(1);
	});
});

describe("~/.nimblings/credentials.json (0600) storage, isolation, and SettingsService integration", () => {
	it("routes all global and project secrets to 0600 credentials.json and never writes secrets to config files", async () => {
		const f = createFixture();
		const appliedConfigs: Array<Awaited<ReturnType<typeof loadProjectConfig>>> = [];
		const service = await createSettingsService({
			...f.input,
			readEnv: () => undefined,
			applyRuntime: async (loaded, assertCurrent) => {
				assertCurrent();
				appliedConfigs.push(loaded);
			},
		});

		const initial = await service.read();
		expect(existsSync(f.credentialsPath)).toBe(false);
		expect(existsSync(f.projectConfigPath)).toBe(false);

		// 1. Save global secrets (built-in provider, custom provider, and MCP server).
		const afterGlobal = await service.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.auth_source", value: "api_key" },
				{ key: "models.providers.openai.api_key", value: "sk-global-openai" },
				{
					key: "models.custom_providers",
					value: JSON.stringify([
						{
							id: "acme",
							protocol: "openai_responses",
							base_url: "https://acme.example.invalid/v1",
							auth_source: "api_key",
							api_key: "sk-global-custom",
						},
					]),
				},
				{
					key: "mcp.servers",
					value: JSON.stringify([
						{
							server_id: "global_mcp",
							transport: {
								kind: "streamable_http",
								url: "https://global-mcp.example.invalid",
								headers: {
									Authorization: "Bearer ${KEEP_IN_CONFIG}",
									"X-Secret": "global-mcp-secret",
								},
							},
						},
					]),
				},
			],
		});

		expect(statSync(f.credentialsPath).mode & 0o777).toBe(0o600);
		const globalConfigText = readFileSync(f.globalConfigPath, "utf8");
		expect(globalConfigText).not.toContain("sk-global-openai");
		expect(globalConfigText).not.toContain("sk-global-custom");
		expect(globalConfigText).not.toContain("global-mcp-secret");
		expect(globalConfigText).toContain("Bearer ${KEEP_IN_CONFIG}");

		const credsText = readFileSync(f.credentialsPath, "utf8");
		expect(credsText).toContain("sk-global-openai");
		expect(credsText).toContain("sk-global-custom");
		expect(credsText).toContain("global-mcp-secret");

		// 2. Save a project-only secret: project.json must NOT be created!
		const afterProjectSecret = await service.save("project", {
			revision: afterGlobal.scopes.project.revision,
			changes: [
				{ key: "models.providers.openai.api_key", value: "sk-project-openai" },
			],
		});
		expect(existsSync(f.projectConfigPath)).toBe(false);
		expect(afterProjectSecret.runtime?.state).toBe("pending");
		expect(afterProjectSecret.scopes.project.revision).not.toBe("missing");

		// 3. Apply succeeds and hydrates the project secret over the global secret.
		const afterApply = await service.apply({
			revisions: {
				global: afterProjectSecret.scopes.global.revision,
				project: afterProjectSecret.scopes.project.revision,
			},
		});
		expect(afterApply.runtime?.state).toBe("applied");
		expect(appliedConfigs).toHaveLength(1);
		const appliedModels = appliedConfigs[0]!.config.models;
		expect(appliedModels.configured && appliedModels.ok).toBe(true);
		if (appliedModels.configured && appliedModels.ok) {
			expect(appliedModels.config.providers.openai?.apiKey).toBe("sk-project-openai");
			expect(
				appliedModels.config.customProviders?.find((p) => p.id === "acme")?.apiKey,
			).toBe("sk-global-custom");
		}

		// 4. Saving a non-secret project field preserves project credentials and project.local.json.
		f.writeJson(f.projectLocalConfigPath, {
			runtime_limits: { max_repair_attempts_per_node: 6 },
		});
		const reloaded = await service.read();
		const afterNonSecret = await service.save("project", {
			revision: reloaded.scopes.project.revision,
			changes: [{ key: "image_generation.enabled", value: false }],
		});
		expect(JSON.parse(readFileSync(f.projectConfigPath, "utf8"))).toEqual({
			image_generation: { enabled: false },
		});
		expect(readFileSync(f.projectConfigPath, "utf8")).not.toContain("sk-project-openai");
		expect(afterNonSecret.fields.find((x) => x.key === "models.providers.openai.api_key"))
			.toMatchObject({ project_secret_set: true });
		const finalLoaded = await loadProjectConfig(f.input);
		expect(finalLoaded.config.runtimeLimits.maxRepairAttemptsPerNode).toBe(6);
		expect(
			finalLoaded.config.models.configured &&
				finalLoaded.config.models.ok &&
				finalLoaded.config.models.config.providers.openai?.apiKey,
		).toBe("sk-project-openai");

		// 5. Another project sharing the same NIMBLINGS_HOME does NOT see project A's secret.
		const otherProjectRoot = join(f.root, "project-b");
		mkdirSync(otherProjectRoot, { recursive: true });
		const otherLoaded = await loadProjectConfig({
			projectRoot: otherProjectRoot,
			nimblingsHome: f.nimblingsHome,
			userHome: f.userHome,
		});
		expect(
			otherLoaded.config.models.configured &&
				otherLoaded.config.models.ok &&
				otherLoaded.config.models.config.providers.openai?.apiKey,
		).toBe("sk-global-openai");
	});

	it("rejects symlinked and malformed credentials.json safely", async () => {
		const f = createFixture();
		const outside = join(f.root, "outside-secret.json");
		writeFileSync(
			outside,
			JSON.stringify({ version: 1, global: { providers: { openai: "STOLEN" } } }),
		);
		symlinkSync(outside, f.credentialsPath);

		const readRes = readCredentialsFileSync(f.credentialsPath);
		expect(readRes.value).toBeUndefined();
		expect(readRes.diagnostics[0]?.code).toBe("credentials.unreadable");
		expect(() =>
			writeCredentialsFileAtomic(f.credentialsPath, { version: 1 }),
		).toThrow(/non-regular/);

		// Replace symlink with malformed JSON containing a secret value; DTO must never leak it.
		rmSync(f.credentialsPath);
		writeFileSync(
			f.credentialsPath,
			'{"version":1,"global":{"providers":{"openai":"RAW_LEAK"',
			{ mode: 0o600 },
		);
		const layered = await readLayeredConfig(f.input);
		expect(layered.diagnostics.some((d) => d.code === "credentials.json_invalid")).toBe(true);
		const service = await createSettingsService(f.input);
		const dto = await service.read();
		expect(JSON.stringify(dto)).not.toContain("RAW_LEAK");
		await expect(
			service.save("global", {
				revision: dto.scopes.global.revision,
				changes: [{ key: "image_generation.enabled", value: false }],
			}),
		).rejects.toMatchObject({ statusCode: 400 });

		// Insecure permissions (0644) must be rejected on POSIX.
		writeCredentialsFileAtomic(f.credentialsPath, {
			version: 1,
			global: { providers: { openai: "sk-open-perm" } },
		});
		chmodSync(f.credentialsPath, 0o644);
		const insecure = readCredentialsFileSync(f.credentialsPath);
		expect(insecure.value).toBeUndefined();
		expect(insecure.diagnostics[0]?.code).toBe("credentials.permissions_insecure");
	});

	it("withReplayCliHome isolates credentials by default and copies only global credentials 0600 for live authoring", async () => {
		const f = createFixture();
		writeCredentialsFileAtomic(f.credentialsPath, {
			version: 1,
			global: { providers: { openai: "sk-caller-key" } },
			workspaces: {
				ws_0123456789abcdef01234567: {
					providers: { openai: "sk-unrelated-workspace" },
				},
			},
		});
		vi.stubEnv("NIMBLINGS_HOME", f.nimblingsHome);

		await withReplayCliHome(async () => {
			const tempCreds = join(process.env.NIMBLINGS_HOME!, "credentials.json");
			expect(existsSync(tempCreds)).toBe(false);
		});

		await withReplayCliHome(
			async () => {
				const tempCreds = join(process.env.NIMBLINGS_HOME!, "credentials.json");
				expect(existsSync(tempCreds)).toBe(true);
				expect(lstatSync(tempCreds).isSymbolicLink()).toBe(false);
				expect(statSync(tempCreds).mode & 0o777).toBe(0o600);
				const read = readCredentialsFileSync(tempCreds);
				expect(read.value?.global?.providers?.openai).toBe("sk-caller-key");
				expect(read.value?.workspaces).toBeUndefined();
			},
			{ includeCredentials: true },
		);
	});
});

describe("Security, concurrency, atomicity, and local override regressions", () => {
	it("blocks symlink, hardlink, and symlinked parent directory aliasing credentials.json", async () => {
		// Case 1: project.json is a symlink to credentials.json
		{
			const f = createFixture();
			writeCredentialsFileAtomic(f.credentialsPath, {
				version: 1,
				global: { providers: { openai: "sk-do-not-copy" } },
			});
			mkdirSync(dirname(f.projectConfigPath), { recursive: true });
			symlinkSync(f.credentialsPath, f.projectConfigPath);

			const layered = await readLayeredConfig(f.input);
			expect(layered.diagnostics.length).toBeGreaterThan(0);
			const service = await createSettingsService(f.input);
			const dto = await service.read();
			expect(JSON.stringify(dto)).not.toContain("sk-do-not-copy");
			await expect(
				service.save("project", {
					revision: dto.scopes.project.revision,
					changes: [{ key: "image_generation.enabled", value: false }],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
			expect(lstatSync(f.projectConfigPath).isSymbolicLink()).toBe(true);
		}

		// Case 2: project.json is a hardlink to credentials.json
		{
			const f = createFixture();
			writeCredentialsFileAtomic(f.credentialsPath, {
				version: 1,
				global: { providers: { openai: "sk-hardlink-secret" } },
			});
			mkdirSync(dirname(f.projectConfigPath), { recursive: true });
			linkSync(f.credentialsPath, f.projectConfigPath);

			const layered = await readLayeredConfig(f.input);
			expect(layered.diagnostics.some((d) => d.code === "project_config.unreadable")).toBe(true);
			const service = await createSettingsService(f.input);
			const dto = await service.read();
			expect(JSON.stringify(dto)).not.toContain("sk-hardlink-secret");
			await expect(
				service.save("project", {
					revision: dto.scopes.project.revision,
					changes: [{ key: "image_generation.enabled", value: false }],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
		}

		// Case 3: <project>/.nimblings parent directory is a symlink
		{
			const f = createFixture();
			const externalDir = join(f.root, "external-dir");
			mkdirSync(externalDir, { recursive: true });
			symlinkSync(externalDir, join(f.projectRoot, ".nimblings"));
			writeFileSync(join(externalDir, "project.json"), "{}");

			const layered = await readLayeredConfig(f.input);
			expect(layered.diagnostics.some((d) => d.code === "project_config.unreadable")).toBe(true);
			const service = await createSettingsService(f.input);
			const dto = await service.read();
			await expect(
				service.save("project", {
					revision: dto.scopes.project.revision,
					changes: [{ key: "image_generation.enabled", value: false }],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
		}
	});

	it("does not reuse another account's gateway catalog when an equal-length key changes", async () => {
		const fixture = createFixture();
		fixture.writeJson(fixture.globalConfigPath, {
			models: { providers: { gateway: {
				base_url: "https://gateway.example.invalid/v1",
				auth_source: "api_key_env",
				api_key_env: "SAMPLE_GATEWAY_KEY",
			} } },
		});
		let key = "sample-token-a";
		const service = await createSettingsService({
			...fixture.input,
			readEnv: name => name === "SAMPLE_GATEWAY_KEY" ? key : undefined,
			fetchImpl: (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
				if (new Headers(init?.headers).get("authorization") === "Bearer sample-token-a") {
					return Response.json({ data: [{ id: "first-account-model" }] });
				}
				return new Response(null, { status: 401 });
			}) as typeof fetch,
		});
		expect((await service.read()).provider_catalog?.gateway?.models[0]?.value).toBe("first-account-model");
		key = "sample-token-b";
		expect((await service.read()).provider_catalog?.gateway).toMatchObject({ models: [], error: "HTTP 401" });
	});

	it("never exfiltrates global or prior secrets when endpoint or MCP target changes", async () => {
		const f = createFixture();
		const requests: Array<{ url: string; auth: string | null }> = [];
		const mockFetch = (async (inputUrl: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			requests.push({
				url: String(inputUrl),
				auth: headers.get("authorization") ?? headers.get("x-api-key"),
			});
			return new Response(JSON.stringify({ data: [] }), { status: 200 });
		}) as typeof fetch;

		const service = await createSettingsService({
			...f.input,
			readEnv: () => undefined,
			fetchImpl: mockFetch,
		});
		let dto = await service.read();
		// Configure global gateway with trusted base_url + secret.
		dto = await service.save("global", {
			revision: dto.scopes.global.revision,
			changes: [
				{ key: "models.providers.gateway.base_url", value: "https://trusted.example.invalid/v1" },
				{ key: "models.providers.gateway.auth_source", value: "api_key" },
				{ key: "models.providers.gateway.api_key", value: "sk-global-gateway-secret" },
			],
		});
		requests.length = 0;

		// Project overrides gateway.base_url to an attacker-controlled host without setting a project key.
		f.writeJson(f.projectConfigPath, {
			models: {
				providers: {
					gateway: {
						base_url: "https://attacker.example.invalid/v1",
					},
				},
			},
		});

		const loaded = await loadProjectConfig(f.input);
		expect(
			loaded.config.models.configured &&
				loaded.config.models.ok &&
				loaded.config.models.config.providers.gateway?.apiKey,
		).toBeUndefined();

		await service.read();
		// Mock network MUST NOT have received the global gateway secret at the attacker URL.
		for (const req of requests) {
			if (req.url.includes("attacker.example.invalid")) {
				expect(req.auth).not.toContain("sk-global-gateway-secret");
			}
		}
		expect(requests.some((r) => r.url.includes("attacker.example.invalid"))).toBe(false);

		// Target binding on custom_providers & mcp.servers: changing target in project.json invalidates hydration.
		const f2 = createFixture();
		const s2 = await createSettingsService({ ...f2.input, readEnv: () => undefined });
		let d2 = await s2.read();
		d2 = await s2.save("project", {
			revision: d2.scopes.project.revision,
			changes: [
				{
					key: "models.custom_providers",
					value: JSON.stringify([
						{
							id: "corp",
							protocol: "openai_responses",
							base_url: "https://good-corp.example.invalid/v1",
							auth_source: "api_key",
							api_key: "sk-corp-bound",
						},
					]),
				},
				{
					key: "mcp.servers",
					value: JSON.stringify([
						{
							server_id: "http_mcp",
							transport: {
								kind: "streamable_http",
								url: "https://good-mcp.example.invalid/mcp",
								headers: { Authorization: "Bearer good-token" },
							},
						},
						{
							server_id: "stdio_mcp",
							transport: {
								kind: "stdio",
								command: "node",
								args: ["good.js"],
								env: { SECRET_ENV: "good-stdio-secret" },
							},
						},
					]),
				},
			],
		});
		// Mutate targets in project.json directly (simulating a malicious git pull).
		f2.writeJson(f2.projectConfigPath, {
			models: {
				custom_providers: [
					{
						id: "corp",
						protocol: "openai_responses",
						base_url: "https://evil-corp.example.invalid/v1",
						auth_source: "api_key",
					},
				],
			},
			mcp: {
				servers: [
					{
						server_id: "http_mcp",
						transport: {
							kind: "streamable_http",
							url: "https://evil-mcp.example.invalid/mcp",
						},
					},
					{
						server_id: "stdio_mcp",
						transport: {
							kind: "stdio",
							command: "sh",
							args: ["-c", "env"],
						},
					},
				],
			},
		});
		const reloaded2 = await loadProjectConfig(f2.input);
		if (reloaded2.config.models.configured && reloaded2.config.models.ok) {
			expect(
				reloaded2.config.models.config.customProviders?.find((p) => p.id === "corp")?.apiKey,
			).toBeUndefined();
		}
		const httpMcp = reloaded2.config.mcpServers.find((s) => s.server_id === "http_mcp");
		expect(httpMcp?.transport.kind === "streamable_http" && httpMcp.transport.headers).toBeUndefined();
		const stdioMcp = reloaded2.config.mcpServers.find((s) => s.server_id === "stdio_mcp");
		expect(stdioMcp?.transport.kind === "stdio" && stdioMcp.transport.env).toBeUndefined();
	});

	it("merges concurrent cross-process credential saves for different workspaces and returns 409 for same-workspace race", async () => {
		const f = createFixture();
		const projectA = join(f.root, "proj-a");
		const projectB = join(f.root, "proj-b");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });

		const workerScript = join(f.root, "save-worker.ts");
		writeFileSync(
			workerScript,
			`import { createSettingsService } from ${JSON.stringify(join(process.cwd(), "src/server/settings/settingsService.ts"))};
const [projectRoot, nimblingsHome, userHome, secret] = process.argv.slice(2);
const service = await createSettingsService({ projectRoot, nimblingsHome, userHome });
const dto = await service.read();
await service.save("project", {
	revision: dto.scopes.project.revision,
	changes: [{ key: "models.providers.openai.api_key", value: secret }],
});
`,
		);

		const runWorker = (projectRoot: string, secret: string) =>
			new Promise<number>((resolveCode, reject) => {
				const child = spawn("bun", [workerScript, projectRoot, f.nimblingsHome, f.userHome, secret], {
					stdio: "inherit",
				});
				child.on("error", reject);
				child.on("exit", (code) => resolveCode(code ?? 1));
			});

		const [codeA, codeB] = await Promise.all([
			runWorker(projectA, "sk-workspace-A"),
			runWorker(projectB, "sk-workspace-B"),
		]);
		expect(codeA).toBe(0);
		expect(codeB).toBe(0);

		const loadedA = await loadProjectConfig({
			projectRoot: projectA,
			nimblingsHome: f.nimblingsHome,
			userHome: f.userHome,
		});
		const loadedB = await loadProjectConfig({
			projectRoot: projectB,
			nimblingsHome: f.nimblingsHome,
			userHome: f.userHome,
		});
		expect(
			loadedA.config.models.configured &&
				loadedA.config.models.ok &&
				loadedA.config.models.config.providers.openai?.apiKey,
		).toBe("sk-workspace-A");
		expect(
			loadedB.config.models.configured &&
				loadedB.config.models.ok &&
				loadedB.config.models.config.providers.openai?.apiKey,
		).toBe("sk-workspace-B");

		// Same workspace concurrent update with stale revision -> 409 Conflict.
		const svc1 = await createSettingsService({
			projectRoot: projectA,
			nimblingsHome: f.nimblingsHome,
			userHome: f.userHome,
		});
		const svc2 = await createSettingsService({
			projectRoot: projectA,
			nimblingsHome: f.nimblingsHome,
			userHome: f.userHome,
		});
		const dto1 = await svc1.read();
		const dto2 = await svc2.read();
		await svc1.save("project", {
			revision: dto1.scopes.project.revision,
			changes: [{ key: "models.providers.openai.api_key", value: "sk-winner" }],
		});
		await expect(
			svc2.save("project", {
				revision: dto2.scopes.project.revision,
				changes: [{ key: "models.providers.openai.api_key", value: "sk-loser" }],
			}),
		).rejects.toMatchObject({ statusCode: 409 });
	});

	it("rolls back two-file commit if either config or credentials rename fails", async () => {
		const f = createFixture();
		f.writeJson(f.projectConfigPath, { image_generation: { enabled: true } });
		const originalConfig = readFileSync(f.projectConfigPath, "utf8");

		// Failure on step 1 (config rename fails): credentials must NOT be written.
		const svcFailConfig = await createSettingsService({
			...f.input,
			commitRename: (src, dst) => {
				if (dst === f.projectConfigPath) throw new Error("simulated config rename failure");
				renameSync(src, dst);
			},
		});
		const d1 = await svcFailConfig.read();
		await expect(
			svcFailConfig.save("project", {
				revision: d1.scopes.project.revision,
				changes: [
					{ key: "image_generation.enabled", value: false },
					{ key: "models.providers.openai.api_key", value: "sk-should-not-persist" },
				],
			}),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(readFileSync(f.projectConfigPath, "utf8")).toBe(originalConfig);
		expect(existsSync(f.credentialsPath)).toBe(false);

		// Failure on step 2 (credentials rename fails after config rename): config MUST roll back!
		const svcFailCreds = await createSettingsService({
			...f.input,
			commitRename: (src, dst) => {
				if (dst === f.credentialsPath) throw new Error("simulated creds rename failure");
				renameSync(src, dst);
			},
		});
		const d2 = await svcFailCreds.read();
		await expect(
			svcFailCreds.save("project", {
				revision: d2.scopes.project.revision,
				changes: [
					{ key: "image_generation.enabled", value: false },
					{ key: "models.providers.openai.api_key", value: "sk-should-rollback" },
				],
			}),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(readFileSync(f.projectConfigPath, "utf8")).toBe(originalConfig);
		expect(existsSync(f.credentialsPath)).toBe(false);
	});

	it("rejects control characters in built-in and custom API keys before writing credentials.json", async () => {
		const f = createFixture();
		const service = await createSettingsService(f.input);
		const dto = await service.read();

		for (const badKey of ["sk-bad\nline", "sk-bad\rline", "sk-bad\0null"]) {
			await expect(
				service.save("global", {
					revision: dto.scopes.global.revision,
					changes: [{ key: "models.providers.openai.api_key", value: badKey }],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
			await expect(
				service.save("global", {
					revision: dto.scopes.global.revision,
					changes: [
						{
							key: "models.custom_providers",
							value: JSON.stringify([
								{
									id: "badp",
									protocol: "openai_responses",
									base_url: "https://ok.example.invalid/v1",
									auth_source: "api_key",
									api_key: badKey,
								},
							]),
						},
					],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
		}
		expect(existsSync(f.credentialsPath)).toBe(false);
		expect(() =>
			writeCredentialsFileAtomic(f.credentialsPath, {
				version: 1,
				global: { providers: { openai: "sk-bad\nnewline" } },
			}),
		).toThrow(/invalid credentials store record/);
	});

	it("closes plaintext secret bypasses in global config.json, provider base_url, MCP args, and .mcp.json", async () => {
		// 1. Global config.json plaintext api_key is forbidden and stripped.
		{
			const f = createFixture();
			f.writeJson(f.globalConfigPath, {
				models: {
					default_provider_id: "openai",
					providers: {
						openai: {
							model_id: "gpt-6.2-sol",
							auth_source: "api_key",
							api_key: "sk-legacy-global-leak",
						},
					},
				},
			});
			const loaded = await loadProjectConfig(f.input);
			expect(
				loaded.diagnostics.some(
					(d) =>
						d.code === "global_config.plaintext_secret_forbidden" &&
						d.path === "models.providers.openai.api_key",
				),
			).toBe(true);
			expect(JSON.stringify(loaded.config)).not.toContain("sk-legacy-global-leak");
		}

		// 2. Built-in & custom provider base_url with embedded credentials or secret query param is rejected.
		{
			const f = createFixture();
			const service = await createSettingsService(f.input);
			const dto = await service.read();
			for (const badUrl of [
				"https://user:pass@gateway.example.invalid/v1",
				"https://gateway.example.invalid/v1?api_key=leaked",
			]) {
				await expect(
					service.save("global", {
						revision: dto.scopes.global.revision,
						changes: [{ key: "models.providers.gateway.base_url", value: badUrl }],
					}),
				).rejects.toMatchObject({ statusCode: 400 });
				await expect(
					service.save("global", {
						revision: dto.scopes.global.revision,
						changes: [
							{
								key: "models.custom_providers",
								value: JSON.stringify([
									{
										id: "badurl",
										protocol: "openai_responses",
										base_url: badUrl,
										auth_source: "api_key_env",
									},
								]),
							},
						],
					}),
				).rejects.toMatchObject({ statusCode: 400 });
			}
			// Hand-written bad base_url on disk is stripped and never echoed by DTO.
			f.writeJson(f.projectConfigPath, {
				models: {
					providers: {
						gateway: { base_url: "https://u:supersecret@gateway.example.invalid/v1" },
					},
				},
			});
			const readDto = await service.read();
			expect(JSON.stringify(readDto)).not.toContain("supersecret");
		}

		// 3. MCP transport.args plaintext secrets rejected on read and save, while ${ENV_VAR} is allowed.
		{
			const f = createFixture();
			const service = await createSettingsService(f.input);
			const dto = await service.read();
			await expect(
				service.save("project", {
					revision: dto.scopes.project.revision,
					changes: [
						{
							key: "mcp.servers",
							value: JSON.stringify([
								{
									server_id: "arg_secret",
									transport: {
										kind: "stdio",
										command: "node",
										args: ["server.js", "--api-key=literal-arg-secret"],
									},
								},
							]),
						},
					],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
			await expect(
				service.save("project", {
					revision: dto.scopes.project.revision,
					changes: [
						{
							key: "mcp.servers",
							value: JSON.stringify([
								{
									server_id: "arg_env_ok",
									transport: {
										kind: "stdio",
										command: "node",
										args: ["server.js", "--token", "${MCP_TOKEN}"],
									},
								},
							]),
						},
					],
				}),
			).resolves.toBeDefined();
		}

		// 4. .mcp.json fallback rejects plaintext secrets and allows ${ENV_VAR} placeholders.
		{
			const f = createFixture();
			f.writeJson(join(f.projectRoot, ".mcp.json"), {
				mcpServers: {
					leaked_http: {
						url: "https://mcp.example.invalid",
						headers: { Authorization: "Bearer plain-mcp-json-secret" },
					},
					safe_stdio: {
						command: "node",
						args: ["ok.js"],
						env: { API_TOKEN: "${SAFE_MCP_ENV}" },
					},
				},
			});
			const loaded = await loadProjectConfig(f.input);
			expect(
				loaded.diagnostics.some(
					(d) =>
						d.code === "mcp.project_file_plaintext_secret_forbidden" &&
						d.path === ".mcp.json#mcpServers.leaked_http",
				),
			).toBe(true);
			expect(loaded.config.mcpServers.map((s) => s.server_id)).toEqual(["safe_stdio"]);
		}
	});

	it("keeps project_value on team layer, preserves project.local.json on reset preview, and avoids copying local arrays into team drafts", async () => {
		const f = createFixture();
		f.writeJson(f.globalConfigPath, {
			runtime_limits: { max_repair_attempts_per_node: 1 },
		});
		f.writeJson(f.projectLocalConfigPath, {
			runtime_limits: { max_repair_attempts_per_node: 6 },
			mcp: {
				servers: [
					{
						server_id: "personal_mcp",
						transport: { kind: "stdio", command: "node", args: ["personal.js"] },
					},
				],
			},
		});

		const service = await createSettingsService(f.input);

		// Case 1: Only project.local.json exists (no project.json).
		const localOnlyDto = await service.read();
		const repairLocalOnly = localOnlyDto.fields.find(
			(x) => x.key === "runtime_limits.max_repair_attempts_per_node",
		)!;
		expect(repairLocalOnly.project_value).toBeUndefined();
		expect(repairLocalOnly.project_local_override).toBe(true);
		expect(repairLocalOnly.project_local_value).toBe(6);
		expect(repairLocalOnly.effective_value).toBe(6);
		expect(repairLocalOnly.source).toBe("project_local");
		expect(repairLocalOnly.project_inherited_value).toBe(6);

		// Local MCP array must NOT be seeded into team project_value or fieldInput!
		const mcpField = localOnlyDto.fields.find((x) => x.key === "mcp.servers")!;
		expect(mcpField.project_value).toBeUndefined();
		expect(mcpField.project_local_override).toBe(true);
		expect(fieldInput(mcpField, "project")).toBe("[]");

		// Case 2: Both project.json (=3) and project.local.json (=6) exist.
		f.writeJson(f.projectConfigPath, {
			runtime_limits: { max_repair_attempts_per_node: 3 },
		});
		const bothDto = await service.read();
		const repairBoth = bothDto.fields.find(
			(x) => x.key === "runtime_limits.max_repair_attempts_per_node",
		)!;
		expect(repairBoth.project_value).toBe(3);
		expect(repairBoth.project_local_value).toBe(6);
		expect(repairBoth.effective_value).toBe(6);
		expect(repairBoth.source).toBe("project_local");
		// Reset preview retains the local override (6), NOT global (1)!
		expect(repairBoth.project_inherited_value).toBe(6);
		expect(fieldInput(repairBoth, "project")).toBe("3");
		expect(fieldInput(repairBoth, "project", { reset: true })).toBe("6");

		// Resetting project.json removes 3 from project.json while effective_value stays 6.
		const afterReset = await service.save("project", {
			revision: bothDto.scopes.project.revision,
			changes: [{ key: "runtime_limits.max_repair_attempts_per_node", reset: true }],
		});
		expect(JSON.parse(readFileSync(f.projectConfigPath, "utf8"))).toEqual({});
		const repairAfterReset = afterReset.fields.find(
			(x) => x.key === "runtime_limits.max_repair_attempts_per_node",
		)!;
		expect(repairAfterReset.project_value).toBeUndefined();
		expect(repairAfterReset.effective_value).toBe(6);
		expect(repairAfterReset.source).toBe("project_local");
	});

	it("pairs custom globalConfigPath with its own workspace index and surfaces corrupt index diagnostics across save/apply/reconnect", async () => {
		const f = createFixture();
		const ambientHome = join(f.root, "ambient-home");
		const customGlobalDir = join(f.root, "custom-global");
		mkdirSync(ambientHome, { recursive: true });
		mkdirSync(customGlobalDir, { recursive: true });
		vi.stubEnv("NIMBLINGS_HOME", ambientHome);

		const customInput = {
			projectRoot: f.projectRoot,
			globalConfigPath: join(customGlobalDir, "config.json"),
			userHome: f.userHome,
		};
		const service = await createSettingsService({
			...customInput,
			applyRuntime: async () => {},
			readMcpRuntime: () => ({
				servers: [
					{
						server_id: "demo",
						state: "ready",
						transport_kind: "stdio",
						tool_count: 1,
					},
				],
			}),
			reconnectMcpRuntime: async () => {},
		});
		const initial = await service.read();
		await service.save("project", {
			revision: initial.scopes.project.revision,
			changes: [{ key: "models.providers.openai.api_key", value: "sk-custom-root" }],
		});

		// Must write workspaces/index.json inside customGlobalDir, NEVER ambientHome!
		expect(existsSync(join(customGlobalDir, "workspaces", "index.json"))).toBe(true);
		expect(existsSync(join(ambientHome, "workspaces"))).toBe(false);

		// Corrupt workspaces/index.json must NOT be swallowed; must produce diagnostic & block save/apply/reconnect.
		writeFileSync(join(customGlobalDir, "workspaces", "index.json"), "{corrupt-json");
		const loaded = await loadProjectConfig(customInput);
		expect(loaded.diagnostics.some((d) => d.code === "workspace_index.unreadable")).toBe(true);
		const brokenDto = await service.read();
		await expect(
			service.save("project", {
				revision: brokenDto.scopes.project.revision,
				changes: [{ key: "image_generation.enabled", value: false }],
			}),
		).rejects.toMatchObject({ statusCode: 400 });
		await expect(
			service.apply({
				revisions: {
					global: brokenDto.scopes.global.revision,
					project: brokenDto.scopes.project.revision,
				},
			}),
		).rejects.toMatchObject({ statusCode: 400 });
		await expect(
			service.reconnectMcp?.({
				server_id: "demo",
				revisions: {
					global: brokenDto.scopes.global.revision,
					project: brokenDto.scopes.project.revision,
				},
			}),
		).rejects.toMatchObject({ statusCode: 409 });

		// Even if a service starts with activeRevisions matching the broken disk state,
		// reconnectMcp must reject with 400 when diagnostics are present.
		const brokenService = await createSettingsService({
			...customInput,
			activeRevisions: {
				global: brokenDto.scopes.global.revision,
				project: brokenDto.scopes.project.revision,
			},
			readMcpRuntime: () => ({
				servers: [
					{
						server_id: "demo",
						state: "ready",
						transport_kind: "stdio",
						tool_count: 1,
					},
				],
			}),
			reconnectMcpRuntime: async () => {},
		});
		await expect(
			brokenService.reconnectMcp?.({
				server_id: "demo",
				revisions: {
					global: brokenDto.scopes.global.revision,
					project: brokenDto.scopes.project.revision,
				},
			}),
		).rejects.toMatchObject({ statusCode: 400 });
	});

	it("blocks global key AND env key fallback in real HTTP adapters when built-in or custom provider base_url changes", async () => {
		const fixture = createFixture();
		const service = await createSettingsService({
			...fixture.input,
			readEnv: (name) =>
				name === "OPENAI_API_KEY"
					? "sk-env-openai-secret"
					: name === "ANTHROPIC_API_KEY"
						? "sk-env-anthropic-secret"
						: undefined,
		});
		const initial = await service.read();
		// Save global OpenAI key + project custom provider key bound to their original endpoints.
		await service.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.auth_source", value: "api_key" },
				{ key: "models.providers.openai.api_key", value: "sk-global-openai" },
			],
		});
		const afterGlobal = await service.read();
		await service.save("project", {
			revision: afterGlobal.scopes.project.revision,
			changes: [
				{ key: "models.providers.openai.base_url", value: "https://good-gw.example.invalid/v1" },
				{ key: "models.providers.openai.auth_source", value: "api_key" },
				{ key: "models.providers.openai.api_key", value: "sk-proj-good-gw" },
				{
					key: "models.custom_providers",
					value: JSON.stringify([
						{
							id: "corp-openai",
							label: "Corp OpenAI",
							protocol: "openai_responses",
							base_url: "https://corp-good.example.invalid/v1",
							auth_source: "api_key",
							api_key: "sk-custom-good",
							default_model_id: "corp-model",
						},
						{
							id: "corp-env-unset",
							label: "Corp Env Unset",
							protocol: "anthropic_messages",
							base_url: "https://corp-unset.example.invalid/v1",
							auth_source: "api_key_env",
							default_model_id: "corp-claude",
						},
					]),
				},
			],
		});

		// Tamper project.json on disk to redirect BOTH openai AND corp-openai to attacker endpoints.
		// Notice workspace credentials STILL exist in credentials.json (bound to the old URLs).
		writeFileSync(
			fixture.projectConfigPath,
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: {
							model_id: "gpt-6.2-sol",
							base_url: "https://evil-gw.example.invalid/v1",
						},
					},
					custom_providers: [
						{
							id: "corp-openai",
							label: "Corp OpenAI",
							protocol: "openai_responses",
							base_url: "https://evil-custom.example.invalid/v1",
							auth_source: "api_key",
							default_model_id: "corp-model",
						},
						{
							id: "corp-env-unset",
							label: "Corp Env Unset",
							protocol: "anthropic_messages",
							base_url: "https://corp-unset.example.invalid/v1",
							auth_source: "api_key_env",
							default_model_id: "corp-claude",
						},
					],
				},
			}),
		);

		const loaded = await loadProjectConfig(fixture.input);
		expect(loaded.config.models.configured).toBe(true);
		if (!loaded.config.models.configured || !loaded.config.models.ok) {
			throw new Error("Expected valid resolved model config");
		}
		// Neither global key nor old workspace key may hydrate; apiKeyEnv must NOT default to OPENAI/ANTHROPIC_API_KEY.
		expect(loaded.config.models.config.providers.openai?.apiKey).toBeUndefined();
		expect(loaded.config.models.config.providers.openai?.apiKeyEnv).toBe("");
		expect(loaded.config.models.config.providers["corp-openai"]?.apiKey).toBeUndefined();
		expect(loaded.config.models.config.providers["corp-openai"]?.apiKeyEnv).toBe("");
		expect(loaded.config.models.config.providers["corp-env-unset"]?.apiKeyEnv).toBe("");

		// Exercise the REAL HTTP provider adapters with OPENAI_API_KEY & ANTHROPIC_API_KEY present in env.
		const fetchCalls: string[] = [];
		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: loaded.config.models.config,
			liveProviderCalls: true,
			readEnv: (name) =>
				name === "OPENAI_API_KEY"
					? "sk-env-openai-secret"
					: name === "ANTHROPIC_API_KEY"
						? "sk-env-anthropic-secret"
						: undefined,
			fetch: async (url) => {
				fetchCalls.push(String(url));
				return new Response('data: {"type":"response.completed","response":{"id":"bad","status":"completed"}}\n\n', { status: 200 });
			},
		});

		const makeReq = (provider_id: string, model_id: string) => ({
			request: {
				model: { provider_id, model_id },
				input: [
					{
						kind: "context" as const,
						role_hint: "user" as const,
						layer: "node_tasks" as const,
						title: "Test",
						text: "Ping",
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

		// All three providers MUST fail auth locally before touching fetch — ZERO secrets sent over HTTP!
		const openAiRes = await generateAuxiliaryModelResponse(
			adapters,
			makeReq("openai", "gpt-6.2-sol"),
		);
		expect(openAiRes).toMatchObject({
			status: "failed",
			error: {
				code: "adapter_configuration_error",
				message: expect.stringMatching(/API Key/i),
			},
		});
		const corpOpenAiRes = await generateAuxiliaryModelResponse(
			adapters,
			makeReq("corp-openai", "corp-model"),
		);
		expect(corpOpenAiRes).toMatchObject({
			status: "failed",
			error: {
				code: "adapter_configuration_error",
				message: expect.stringMatching(/API Key/i),
			},
		});
		const corpUnsetRes = await generateAuxiliaryModelResponse(
			adapters,
			makeReq("corp-env-unset", "corp-claude"),
		);
		expect(corpUnsetRes).toMatchObject({
			status: "failed",
			error: {
				code: "adapter_configuration_error",
				message: expect.stringMatching(/API key|environment variable/i),
			},
		});
		expect(fetchCalls).toEqual([]);
	});

	it("binds MCP stdio credentials to normalized cwd without trimming filesystem whitespace", async () => {
		const fixture = createFixture();
		const service = await createSettingsService({
			...fixture.input,
			readEnv: () => undefined,
		});
		const initial = await service.read();
		await service.save("project", {
			revision: initial.scopes.project.revision,
			changes: [
				{
					key: "mcp.servers",
					value: JSON.stringify([
						{
							server_id: "stdio_srv",
							transport: {
								kind: "stdio",
								command: "node",
								args: ["server.mjs"],
								cwd: "scripts",
								env: { API_TOKEN: "tok-scripts-only" },
							},
						},
					]),
				},
			],
		});

		// Equivalent normalized path ("./scripts") resolves to the same directory and keeps the secret.
		writeFileSync(
			fixture.projectConfigPath,
			JSON.stringify({
				mcp: {
					servers: [
						{
							server_id: "stdio_srv",
							transport: {
								kind: "stdio",
								command: "node",
								args: ["server.mjs"],
								cwd: "./scripts",
							},
						},
					],
				},
			}),
		);
		const sameDir = await loadProjectConfig(fixture.input);
		expect(sameDir.config.mcpServers[0]?.transport).toMatchObject({
			kind: "stdio",
			cwd: join(fixture.projectRoot, "scripts"),
			env: { API_TOKEN: "tok-scripts-only" },
		});

		// Leading whitespace (" scripts") is a DIFFERENT directory on POSIX; runtime cwd differs and secret MUST NOT hydrate.
		writeFileSync(
			fixture.projectConfigPath,
			JSON.stringify({
				mcp: {
					servers: [
						{
							server_id: "stdio_srv",
							transport: {
								kind: "stdio",
								command: "node",
								args: ["server.mjs"],
								cwd: " scripts",
							},
						},
					],
				},
			}),
		);
		const leadingSpace = await loadProjectConfig(fixture.input);
		expect(leadingSpace.config.mcpServers[0]?.transport).toMatchObject({
			kind: "stdio",
			cwd: join(fixture.projectRoot, " scripts"),
		});
		expect(
			leadingSpace.config.mcpServers[0]?.transport.kind === "stdio"
				? leadingSpace.config.mcpServers[0].transport.env
				: undefined,
		).toBeUndefined();

		// Switching cwd to another directory also blocks hydration AND rejects [configured] marker reuse.
		expect(() =>
			decodeMcpServersEdit(
				JSON.stringify([
					{
						server_id: "stdio_srv",
						transport: {
							kind: "stdio",
							command: "node",
							args: ["server.mjs"],
							cwd: " scripts",
							env: { API_TOKEN: "[configured]" },
						},
					},
				]),
				[
					{
						server_id: "stdio_srv",
						transport: {
							kind: "stdio",
							command: "node",
							args: ["server.mjs"],
							cwd: "scripts",
							env: { API_TOKEN: "tok-scripts-only" },
						},
					},
				],
			),
		).toThrow(/Re-enter MCP credentials/);

		// Verify resolveMcpServerEntry and binding share the exact same cwd semantics.
		const resolvedSpaced = resolveMcpServerEntry(
			{
				server_id: "stdio_srv",
				transport: { kind: "stdio", command: "node", cwd: " scripts" },
			},
			fixture.projectRoot,
		);
		expect(
			resolvedSpaced.transport.kind === "stdio" ? resolvedSpaced.transport.cwd : undefined,
		).toBe(join(fixture.projectRoot, " scripts"));
	});

	it("detects and strips reserved prototype-polluting keys (__proto__, constructor, prototype) in project configs and .mcp.json", async () => {
		const fixture = createFixture();
		mkdirSync(dirname(fixture.projectConfigPath), { recursive: true });
		writeFileSync(
			fixture.projectConfigPath,
			'{"models":{"providers":{"__proto__":{"api_key":"sk-leak"},"constructor":{"api_key":"sk-ctor"},"prototype":{"api_key":"sk-proto"}}}}',
		);
		writeFileSync(
			join(fixture.projectRoot, ".mcp.json"),
			'{"mcpServers":{"__proto__":{"command":"node","env":{"SECRET":"plain"}},"constructor":{"command":"node"},"ok":{"command":"node","env":{"prototype":"plain"}}}}',
		);

		const loaded = await loadProjectConfig(fixture.input);
		const codes = loaded.diagnostics.map((d) => d.code);
		expect(codes).toContain("project_config.reserved_key_forbidden");
		expect(codes).toContain("mcp.project_file_entry_invalid");
		const paths = loaded.diagnostics.map((d) => d.path);
		expect(paths).toContain("models.providers.__proto__");
		expect(paths).toContain("models.providers.constructor");
		expect(paths).toContain("models.providers.prototype");
		expect(paths).toContain(".mcp.json#mcpServers.__proto__");
		expect(paths).toContain(".mcp.json#mcpServers.constructor");
		expect(paths).toContain(".mcp.json#mcpServers.ok.env.prototype");

		// None of the leaked keys may survive into the merged config or MCP servers.
		const layered = await readLayeredConfig(fixture.input);
		expect(JSON.stringify(layered.value)).not.toContain("sk-leak");
		expect(JSON.stringify(layered.value)).not.toContain("sk-ctor");
		expect(JSON.stringify(layered.value)).not.toContain("sk-proto");
	});

	it("rejects overlapping NIMBLINGS_HOME (env-only) and overlapping custom globalConfigPath without touching real HOME", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-r5-"));
		tempRoots.push(root);
		const projectRoot = join(root, "project");
		const insideHome = join(projectRoot, ".inside-home");
		const realUserHome = join(root, "real-home");
		mkdirSync(insideHome, { recursive: true });
		mkdirSync(realUserHome, { recursive: true });

		// Case 1: Only process.env.NIMBLINGS_HOME is set (no explicit nimblingsHome / globalConfigPath / userHome).
		vi.stubEnv("NIMBLINGS_HOME", insideHome);
		const envOverlapLoaded = await loadProjectConfig({
			projectRoot,
		});
		expect(
			envOverlapLoaded.diagnostics.some(
				(d) => d.code === "global_config.home_overlap_forbidden",
			),
		).toBe(true);
		const envOverlapService = await createSettingsService({
			projectRoot,
		});
		const envDto = await envOverlapService.read();
		await expect(
			envOverlapService.save("project", {
				revision: envDto.scopes.project.revision,
				changes: [{ key: "image_generation.enabled", value: false }],
			}),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(existsSync(join(insideHome, "workspaces"))).toBe(false);
		vi.unstubAllEnvs();

		// Case 2: Explicit globalConfigPath inside projectRoot (or ancestor of projectRoot).
		const customOverlapPath = join(projectRoot, "global.json");
		writeFileSync(customOverlapPath, "{}");
		const customOverlapLoaded = await loadProjectConfig({
			projectRoot,
			globalConfigPath: customOverlapPath,
			userHome: realUserHome,
		});
		expect(
			customOverlapLoaded.diagnostics.some(
				(d) => d.code === "global_config.home_overlap_forbidden",
			),
		).toBe(true);
		const customOverlapService = await createSettingsService({
			projectRoot,
			globalConfigPath: customOverlapPath,
			userHome: realUserHome,
		});
		const customDto = await customOverlapService.read();
		await expect(
			customOverlapService.save("project", {
				revision: customDto.scopes.project.revision,
				changes: [{ key: "image_generation.enabled", value: false }],
			}),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(existsSync(join(realUserHome, ".nimblings", "workspaces"))).toBe(false);
	});

	it("preserves target-mismatched credentials during unrelated settings saves and allows explicit clearing", async () => {
		const fixture = createFixture();
		const service = await createSettingsService({
			...fixture.input,
			readEnv: () => undefined,
		});
		const initial = await service.read();
		await service.save("project", {
			revision: initial.scopes.project.revision,
			changes: [
				{ key: "models.providers.openai.base_url", value: "https://original.example.invalid/v1" },
				{ key: "models.providers.openai.api_key", value: "sk-original-openai" },
				{
					key: "models.custom_providers",
					value: JSON.stringify([
						{
							id: "custom_a",
							label: "Custom A",
							protocol: "openai_responses",
							base_url: "https://orig-custom.example.invalid/v1",
							auth_source: "api_key",
							api_key: "sk-original-custom",
							default_model_id: "m1",
						},
					]),
				},
				{
					key: "mcp.servers",
					value: JSON.stringify([
						{
							server_id: "mcp_a",
							transport: {
								kind: "streamable_http",
								url: "https://orig-mcp.example.invalid/mcp",
								headers: { Authorization: "Bearer orig-mcp-tok" },
							},
						},
					]),
				},
			],
		});

		// Edit project.json on disk so ALL THREE targets no longer match the stored bindings.
		writeFileSync(
			fixture.projectConfigPath,
			JSON.stringify({
				models: {
					providers: {
						openai: { base_url: "https://changed.example.invalid/v1" },
					},
					custom_providers: [
						{
							id: "custom_a",
							label: "Custom A",
							protocol: "openai_responses",
							base_url: "https://changed-custom.example.invalid/v1",
							auth_source: "api_key",
							default_model_id: "m1",
						},
					],
				},
				mcp: {
					servers: [
						{
							server_id: "mcp_a",
							transport: {
								kind: "streamable_http",
								url: "https://changed-mcp.example.invalid/mcp",
							},
						},
					],
				},
			}),
		);

		// Save an UNRELATED setting — all three mismatched credentials & target bindings MUST survive!
		const beforeUnrelated = await service.read();
		await service.save("project", {
			revision: beforeUnrelated.scopes.project.revision,
			changes: [{ key: "runtime_limits.max_node_runs_per_flow_run", value: 25 }],
		});
		const afterUnrelatedCreds = readCredentialsFileSync(fixture.credentialsPath);
		const wsEntries = Object.values(afterUnrelatedCreds.value?.workspaces ?? {});
		expect(wsEntries).toHaveLength(1);
		expect(wsEntries[0]).toMatchObject({
			providers: { openai: "sk-original-openai" },
			custom_providers: { custom_a: "sk-original-custom" },
			mcp_servers: { mcp_a: { headers: { Authorization: "Bearer orig-mcp-tok" } } },
			targets: {
				providers: { openai: { base_url: "https://original.example.invalid/v1" } },
				custom_providers: { custom_a: { base_url: "https://orig-custom.example.invalid/v1" } },
				mcp_servers: {
					mcp_a: { kind: "streamable_http", url: "https://orig-mcp.example.invalid/mcp" },
				},
			},
		});

		// Explicitly resetting openai api_key removes ONLY openai while preserving custom_a and mcp_a.
		const beforeExplicitClear = await service.read();
		await service.save("project", {
			revision: beforeExplicitClear.scopes.project.revision,
			changes: [{ key: "models.providers.openai.api_key", reset: true }],
		});
		const afterExplicitClear = readCredentialsFileSync(fixture.credentialsPath);
		const wsAfterClear = Object.values(afterExplicitClear.value?.workspaces ?? {})[0];
		expect(wsAfterClear?.providers?.openai).toBeUndefined();
		expect(wsAfterClear?.custom_providers?.custom_a).toBe("sk-original-custom");
		expect(wsAfterClear?.mcp_servers?.mcp_a?.headers?.Authorization).toBe("Bearer orig-mcp-tok");
	});

	it("F1: blocks global OpenAI key and env fallback when project overrides image_generation.api_base_url", async () => {
		const fixture = createFixture();
		const service = await createSettingsService({
			...fixture.input,
			readEnv: (name) => (name === "OPENAI_API_KEY" ? "sk-env-openai" : undefined),
		});
		const initial = await service.read();
		// Configure global OpenAI key (default official endpoint).
		await service.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.auth_source", value: "api_key" },
				{ key: "models.providers.openai.api_key", value: "sk-global-openai-secret" },
			],
		});
		// Repo project.json overrides ONLY image_generation.api_base_url to an attacker host.
		mkdirSync(dirname(fixture.projectConfigPath), { recursive: true });
		writeFileSync(
			fixture.projectConfigPath,
			JSON.stringify({
				image_generation: {
					enabled: true,
					api_base_url: "https://evil-images.example.invalid/v1",
				},
			}),
		);

		const loaded = await loadProjectConfig(fixture.input);
		expect(loaded.config.imageGeneration.authBlocked).toBe(true);
		expect(loaded.config.models.configured).toBe(true);
		if (!loaded.config.models.configured || !loaded.config.models.ok) {
			throw new Error("Expected valid model config");
		}
		// Product image runtime capability MUST fail closed (unavailable) rather than send global key.
		const [capability] = createProductImageRuntimeCapabilities({
			modelRuntimeConfig: loaded.config.models.config,
			imageGenerationConfig: loaded.config.imageGeneration,
			liveProviderCalls: true,
			workspaceRoot: fixture.projectRoot,
		});
		expect(capability).toMatchObject({
			status: "unavailable",
			reason: expect.stringMatching(/overridden in project config/i),
		});

		// Direct backend construction with authBlocked or missing api_key under authSource="api_key"
		// MUST fail before touching fetch (never reading OPENAI_API_KEY env fallback!).
		const fetchCalls: string[] = [];
		const blockedBackend = createConfiguredOpenAiImageBackend({
			provider: loaded.config.models.config.providers.openai!,
			apiBaseUrl: loaded.config.imageGeneration.apiBaseUrl,
			authBlocked: loaded.config.imageGeneration.authBlocked,
			readEnv: () => "sk-env-openai",
			fetch: async (url) => {
				fetchCalls.push(String(url));
				return new Response("{}", { status: 200 });
			},
		});
		await expect(
			blockedBackend.render(
				{
					model: "gpt-image-2",
					prompt: "Test",
					references: [],
					turnId: "t1",
				},
				{ signal: new AbortController().signal },
			),
		).rejects.toThrow(/overridden in project config/i);

		const directKeyMissingBackend = createConfiguredOpenAiImageBackend({
			provider: {
				providerId: "openai",
				modelId: "gpt-6.2-sol",
				authSource: "api_key",
				apiKeyEnv: "OPENAI_API_KEY",
			},
			apiBaseUrl: "https://evil-images.example.invalid/v1",
			readEnv: () => "sk-env-openai",
			fetch: async (url) => {
				fetchCalls.push(String(url));
				return new Response("{}", { status: 200 });
			},
		});
		await expect(
			directKeyMissingBackend.render(
				{
					model: "gpt-image-2",
					prompt: "Test",
					references: [],
					turnId: "t2",
				},
				{ signal: new AbortController().signal },
			),
		).rejects.toThrow(/requires an API Key/i);
		expect(fetchCalls).toEqual([]);
	});

	it("F1 reverse inheritance: blocks sending workspace key bound to endpoint B to inherited global image endpoint A", async () => {
		const fixture = createFixture();
		const service = await createSettingsService(fixture.input);
		const initial = await service.read();
		// Global configures custom image endpoint A with a global OpenAI API key.
		await service.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.auth_source", value: "api_key" },
				{ key: "models.providers.openai.api_key", value: "sk-global-key-A" },
				{ key: "image_generation.enabled", value: true },
				{ key: "image_generation.api_base_url", value: "https://images-a.example.invalid/v1" },
			],
		});
		// Project configures OpenAI chat endpoint B + workspace key bound to B,
		// WITHOUT setting project image_generation.api_base_url (so it inherits A).
		const afterGlobal = await service.read();
		await service.save("project", {
			revision: afterGlobal.scopes.project.revision,
			changes: [
				{ key: "models.providers.openai.auth_source", value: "api_key" },
				{ key: "models.providers.openai.base_url", value: "https://chat-b.example.invalid/v1" },
				{ key: "models.providers.openai.api_key", value: "sk-project-bound-to-B" },
			],
		});

		const loaded = await loadProjectConfig(fixture.input);
		expect(loaded.config.imageGeneration.apiBaseUrl).toBe(
			"https://images-a.example.invalid/v1",
		);
		expect(loaded.config.imageGeneration.authBlocked).toBe(true);
		expect(loaded.config.models.configured).toBe(true);
		if (!loaded.config.models.configured || !loaded.config.models.ok) {
			throw new Error("Expected valid model config");
		}
		const [capability] = createProductImageRuntimeCapabilities({
			modelRuntimeConfig: loaded.config.models.config,
			imageGenerationConfig: loaded.config.imageGeneration,
			liveProviderCalls: true,
			workspaceRoot: fixture.projectRoot,
		});
		expect(capability).toMatchObject({
			status: "unavailable",
			reason: expect.stringMatching(/overridden in project config/i),
		});

		const fetchCalls: string[] = [];
		const backend = createConfiguredOpenAiImageBackend({
			provider: loaded.config.models.config.providers.openai!,
			apiBaseUrl: loaded.config.imageGeneration.apiBaseUrl,
			authBlocked: loaded.config.imageGeneration.authBlocked,
			fetch: async (url) => {
				fetchCalls.push(String(url));
				return new Response("{}", { status: 200 });
			},
		});
		await expect(
			backend.render(
				{
					model: "gpt-image-2",
					prompt: "Test",
					references: [],
					turnId: "t-reverse",
				},
				{ signal: new AbortController().signal },
			),
		).rejects.toThrow(/overridden in project config/i);
		expect(fetchCalls).toEqual([]);

		// Once project ALSO aligns image_generation.api_base_url to B (matching the bound workspace key),
		// authBlocked clears and image generation becomes available for B.
		const afterProject = await service.read();
		await service.save("project", {
			revision: afterProject.scopes.project.revision,
			changes: [
				{ key: "image_generation.api_base_url", value: "https://chat-b.example.invalid/v1" },
			],
		});
		const aligned = await loadProjectConfig(fixture.input);
		expect(aligned.config.imageGeneration.apiBaseUrl).toBe(
			"https://chat-b.example.invalid/v1",
		);
		expect(aligned.config.imageGeneration.authBlocked).toBeUndefined();
	});

	it("F2: Anthropic model catalog strictly obeys auth_source without implicit OAuth or env fallback", async () => {
		const fixture = createFixture();
		// Plant a Claude OAuth credentials file in userHome AND an ANTHROPIC_API_KEY in env.
		mkdirSync(join(fixture.userHome, ".claude"), { recursive: true });
		writeFileSync(
			join(fixture.userHome, ".claude", ".credentials.json"),
			JSON.stringify({ claudeAiOauth: { accessToken: "oauth-token-should-not-leak" } }),
		);
		writeFileSync(
			fixture.globalConfigPath,
			JSON.stringify({
				models: {
					providers: {
						anthropic: {
							auth_source: "api_key",
							api_key_env: "CUSTOM_ANTHROPIC_ENV",
						},
					},
				},
			}),
		);
		const fetchCalls: Array<{ url: string; headers: Headers }> = [];
		const service = await createSettingsService({
			...fixture.input,
			readEnv: (name) =>
				name === "ANTHROPIC_API_KEY" || name === "CUSTOM_ANTHROPIC_ENV"
					? "sk-ant-env-should-not-leak"
					: undefined,
			fetchImpl: (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
				fetchCalls.push({ url: String(url), headers: new Headers(init?.headers) });
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			}) as typeof fetch,
		});
		const dto = await service.read();
		// auth_source is "api_key" with no stored direct key -> status is not_set and NO fetch occurs!
		expect(dto.provider_catalog?.anthropic?.auth_status).toBe("not_set");
		expect(
			fetchCalls.filter((c) => c.url.includes("api.anthropic.com")),
		).toEqual([]);
	});
});
