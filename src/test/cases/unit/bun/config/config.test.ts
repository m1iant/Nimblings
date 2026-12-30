import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { parseAuthoredModelRuntimeConfig } from "../../../../../config/modelRuntimeConfig";

import type { DiscoverSkillsInput } from "../../../../../skills";
import {
	createTeammateRegistry,
	loadProjectConfig,
	resolveDefaultProductModelRuntimeConfig,
	resolveModelRuntimeConfig,
	resolveRuntimeLimitsConfig,
	resolveSkillCaptainConfig,
} from "../../../../../config/index";

const tempDirs: string[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe("config teammate registry", () => {
	it("loads deterministic Markdown teammate definitions", async () => {
		const root = tempDir();
		writeTeammate(root, "developer", {
			name: "Developer",
			description: "Use for implementation work.",
			prompt: "Implement with care.",
			extraFrontmatter: ["reasoning_effort: high", "tags:", "  - coding"],
		});
		writeTeammate(root, "tester", {
			name: "Tester",
			description: "Use for verification work.",
			prompt: "Verify behavior.",
		});

		const registry = createTeammateRegistry({
			now: () => "2026-05-17T00:00:00.000Z",
		});
		const snapshot = await registry.load(root);

		expect(snapshot).toMatchObject({
			projectRoot: root,
			diagnostics: [],
			loadedAt: "2026-05-17T00:00:00.000Z",
			teammates: [
				{
					id: "developer",
					name: "Developer",
					reasoningEffort: "high",
					tags: ["coding"],
					prompt: "Implement with care.",
					projectRelativePath: ".nimblings/teammates/developer.md",
					definitionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
				},
				{ id: "tester" },
			],
		});
		await expect(registry.get(root, "tester")).resolves.toMatchObject({
			id: "tester",
			description: "Use for verification work.",
		});
	});

	it("reports invalid character files without registering partial definitions", async () => {
		const root = tempDir();
		const teammateRoot = join(root, ".nimblings", "teammates");
		mkdirSync(teammateRoot, { recursive: true });
		writeFileSync(
			join(teammateRoot, "bad.md"),
			"---\nschema_version: 1\nid: wrong\nname: Bad\n---\n",
			"utf8",
		);

		const snapshot = await createTeammateRegistry().load(root);

		expect(snapshot.teammates).toEqual([]);
		expect(snapshot.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"teammate.description.required",
			"teammate.prompt.required",
			"teammate.id.filename_mismatch",
		]);
	});

	it("creates, updates, and deletes files through the shared mutation context", async () => {
		const root = tempDir();
		const registry = createTeammateRegistry();
		const ctx = { projectRoot: root };

		const created = await registry.create(
			{
				projectRoot: root,
				id: "developer",
				name: "Developer",
				description: "Use for implementation.",
				prompt: "Write production code.",
			},
			ctx,
		);
		const originalHash = created.definitionHash;
		expect(
			readFileSync(
				join(root, ".nimblings", "teammates", "developer.md"),
				"utf8",
			),
		).toContain("schema_version: 1");

		const updated = await registry.update(
			{
				projectRoot: root,
				id: "developer",
				patch: {
					name: "Senior Developer",
					prompt: "Write reviewed production code.",
				},
			},
			ctx,
		);
		expect(updated).toMatchObject({
			id: "developer",
			name: "Senior Developer",
			prompt: "Write reviewed production code.",
		});
		expect(updated.definitionHash).not.toBe(originalHash);

		await registry.delete({ projectRoot: root, id: "developer" }, ctx);
		await expect(registry.list(root)).resolves.toEqual([]);
	});

	it("resolves teammate refs with definition hashes", async () => {
		const root = tempDir();
		writeTeammate(root, "validator", {
			name: "Validator",
			description: "Use for final review.",
			prompt: "Review outputs.",
		});
		const registry = createTeammateRegistry();

		await expect(
			registry.resolveRefs({
				projectRoot: root,
				refs: [{ teammateId: "validator" }],
			}),
		).resolves.toMatchObject({
			ok: true,
			refs: [
				{
					teammateId: "validator",
					displayName: "Validator",
					definitionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
				},
			],
		});
		await expect(
			registry.resolveRefs({
				projectRoot: root,
				refs: [{ teammateId: "missing" }],
			}),
		).resolves.toMatchObject({
			ok: false,
			diagnostics: [{ code: "teammate.ref.not_found" }],
		});
	});

	it("reads Teammate files on a read-only diagnostics refresh", async () => {
		const root = tempDir();
		writeTeammate(root, "observer", {
			name: "Observer",
			description: "Use for observation.",
			prompt: "Observe only.",
		});
		const registry = createTeammateRegistry();

		await expect(
			registry.refresh(
				{ projectRoot: root, mode: "read_only_diagnostics" },
				{ projectRoot: root },
			),
		).resolves.toMatchObject({
			teammates: [{ id: "observer" }],
		});
	});

	it("reads current Teammate content in both refresh modes", async () => {
		const root = tempDir();
		const registry = createTeammateRegistry({
			now: () => "2026-05-17T00:00:00.000Z",
		});
		const ctx = {
			projectRoot: root,
			sessionId: "session_refresh",
			clientCommandId: "command_refresh",
		};

		const created = await registry.create(
			{
				projectRoot: root,
				id: "observer",
				name: "Observer",
				description: "Use for observation.",
				prompt: "Observe only.",
			},
			ctx,
		);
		const acceptedHash = created.definitionHash;
		writeTeammate(root, "observer", {
			name: "Observer",
			description: "Use for observation.",
			prompt: "Observe external edits.",
		});

		const diagnosticsSnapshot = await registry.refresh(
			{ projectRoot: root, mode: "read_only_diagnostics" },
			ctx,
		);
		const diagnosticsHash =
			diagnosticsSnapshot.byId.get("observer")?.definitionHash;

		expect(diagnosticsHash).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
		expect(diagnosticsHash).not.toBe(acceptedHash);
		const mutatingSnapshot = await registry.refresh(
			{ projectRoot: root, mode: "mutating" },
			ctx,
		);
		expect(mutatingSnapshot.byId.get("observer")?.definitionHash).toBe(
			diagnosticsHash,
		);
	});

});

describe("config skill roots", () => {
	it("resolves authored and default skill roots for skills discovery", () => {
		const root = tempDir();

		const resolved = resolveSkillCaptainConfig({
			projectRoot: root,
			userHome: join(root, "user-home"),
			cwd: ".",
			config: {
				roots: [".nimblings/skills", "skills/extra"],
				fixture_roots: ["fixtures/skills"],
				codex_compatible_roots_enabled: true,
			},
		});
		const discoverInput: DiscoverSkillsInput = { roots: resolved.roots };

		expect(resolved).toMatchObject({
			projectRoot: root,
			cwd: root,
			codexCompatibleRootsEnabled: true,
			diagnostics: [],
		});
		expect(discoverInput.roots).toEqual([
			expect.objectContaining({
				root_id: "fixture_1",
				source: "fixture",
				absolute_path: join(root, "fixtures", "skills"),
				precedence: 0,
				phase: "phase1",
				project_relative_path: "fixtures/skills",
			}),
			expect.objectContaining({
				root_id: "project_config_2",
				source: "project_config",
				absolute_path: join(root, ".nimblings", "skills"),
				precedence: 100,
				phase: "phase2",
				project_relative_path: ".nimblings/skills",
			}),
			expect.objectContaining({
				root_id: "project_config_3",
				source: "project_config",
				absolute_path: join(root, "skills", "extra"),
				precedence: 101,
				phase: "phase2",
				project_relative_path: "skills/extra",
			}),
			expect.objectContaining({
				root_id: "nimblings_project_local_4",
				source: "nimblings_project_local",
				absolute_path: join(root, ".nimblings", "skills.local"),
				precedence: 350,
			}),
			expect.objectContaining({
				root_id: "codex_compatible_local_5",
				source: "codex_compatible_local",
				absolute_path: join(root, ".agents", "skills"),
				precedence: 500,
				phase: "phase2",
				project_relative_path: ".agents/skills",
			}),
			expect.objectContaining({
				root_id: "nimblings_global_6",
				source: "nimblings_global",
				absolute_path: join(root, "user-home", ".nimblings", "skills"),
				precedence: 600,
				phase: "phase2",
			}),
		]);
	});

	it("rejects unsafe skill root paths without returning them", () => {
		const root = tempDir();

		const resolved = resolveSkillCaptainConfig({
			projectRoot: root,
			userHome: join(root, "user-home"),
			config: {
				roots: ["../outside", "https://example.com/skills", ""],
				global_skills_enabled: false,
				project_skills_enabled: false,
			},
		});

		expect(resolved.roots).toEqual([]);
		expect(resolved.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"skill_root.path_outside_project",
			"skill_root.path_scheme_unsupported",
			"skill_root.path_invalid",
		]);
	});

	it("loads project config skills section into resolved skill roots", async () => {
		const container = tempDir();
		const root = join(container, "project");
		const userHome = join(container, "user-home");
		mkdirSync(join(root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(root, ".nimblings", "project.json"),
			JSON.stringify({
				skills: {
					roots: [".nimblings/skills"],
					fixture_roots: ["fixtures/skills"],
					codex_compatible_roots_enabled: true,
				},
			}),
			"utf8",
		);

		const loaded = await loadProjectConfig({
			globalConfigPath: join(userHome, ".nimblings", "config.json"),
			projectRoot: root,
			userHome,
			cwd: ".",
		});
		const discoverInput: DiscoverSkillsInput = { roots: loaded.config.skills.roots };

		expect(loaded.source).toMatchObject({
			projectRoot: root,
			configPath: join(root, ".nimblings", "project.json"),
			found: true,
		});
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.skills.cwd).toBe(root);
		expect(discoverInput.roots.map((entry) => entry.source)).toEqual([
			"fixture",
			"project_config",
			"nimblings_project_local",
			"codex_compatible_local",
			"nimblings_global",
		]);
		expect(discoverInput.roots.map((entry) => entry.absolute_path)).toEqual([
			join(root, "fixtures", "skills"),
			join(root, ".nimblings", "skills"),
			join(root, ".nimblings", "skills.local"),
			join(root, ".agents", "skills"),
			join(userHome, ".nimblings", "skills"),
		]);
	});

	it("returns default skill roots when project config is absent", async () => {
		const container = tempDir();
		const root = join(container, "project");
		const userHome = join(container, "user-home");
		mkdirSync(root, { recursive: true });

		const loaded = await loadProjectConfig({
			globalConfigPath: join(userHome, ".nimblings", "config.json"),
			projectRoot: root,
			userHome,
		});

		expect(loaded.source).toMatchObject({
			found: false,
			configPath: join(root, ".nimblings", "project.json"),
		});
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.skills.roots).toEqual([
			expect.objectContaining({ source: "nimblings_project_local", absolute_path: join(root, ".nimblings", "skills.local") }),
			expect.objectContaining({
				source: "nimblings_project",
				absolute_path: join(root, ".nimblings", "skills"),
			}),
			expect.objectContaining({
				source: "nimblings_global",
				absolute_path: join(userHome, ".nimblings", "skills"),
			}),
		]);
	});

	it.each([true, false, "no"])("treats the removed bundled switch value %j as an unknown skills field", async (value) => {
		const container = tempDir();
		const root = join(container, "project");
		const userHome = join(container, "user-home");
		mkdirSync(join(root, ".nimblings"), { recursive: true });
		writeFileSync(join(root, ".nimblings", "project.json"), JSON.stringify({
			skills: { bundled_skills_enabled: value },
		}));
		const loaded = await loadProjectConfig({
			projectRoot: root,
			userHome,
			globalConfigPath: join(userHome, ".nimblings", "config.json"),
		});
		expect(loaded.diagnostics).toEqual([{
			code: "project_config.skills_unknown_field",
			message: "Unknown skills config field: bundled_skills_enabled",
			path: "skills.bundled_skills_enabled",
		}]);
		expect(loaded.config.skills.diagnostics).toEqual(loaded.diagnostics);
		expect(loaded.config.skills.roots.map((entry) => entry.source)).toEqual([
			"nimblings_project_local",
			"nimblings_project", "nimblings_global",
		]);
	});

	it("reports invalid project config skills section diagnostics", async () => {
		const container = tempDir();
		const root = join(container, "project");
		const userHome = join(container, "user-home");
		mkdirSync(join(root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(root, ".nimblings", "project.json"),
			JSON.stringify({
				skills: {
					roots: ["../outside"],
					fixture_roots: "fixtures/skills",
					global_skills_enabled: "no",
					extra: true,
				},
			}),
			"utf8",
		);

		const loaded = await loadProjectConfig({
			projectRoot: root,
			userHome,
			globalConfigPath: join(userHome, ".nimblings", "config.json"),
		});

		expect(loaded.config.skills.roots.map((entry) => entry.source)).toEqual([
			"nimblings_project_local",
			"nimblings_project",
			"nimblings_global",
		]);
		expect(loaded.config.skills.globalSkillsEnabled).toBe(true);
		expect(loaded.config.skills.diagnostics).toEqual([
			{
				code: "project_config.skills_unknown_field",
				message: "Unknown skills config field: extra",
				path: "skills.extra",
			},
			{
				code: "project_config.string_array_invalid",
				message: "skills.fixture_roots must be an array of strings.",
				path: "skills.fixture_roots",
			},
			{
				code: "project_config.boolean_invalid",
				message: "skills.global_skills_enabled must be a boolean.",
				path: "skills.global_skills_enabled",
			},
			{
				code: "skill_root.path_outside_project",
				message: "Skill root path project_config:100 must stay inside the project root.",
				path: "../outside",
			},
		]);
		expect(loaded.diagnostics).toEqual(loaded.config.skills.diagnostics);
	});
});

describe("config model runtime selection", () => {
	it("uses gpt-6.2-sol with max effort and Codex ChatGPT auth as the built-in product default", () => {
		expect(resolveDefaultProductModelRuntimeConfig()).toMatchObject({
			defaultProviderId: "openai",
			defaultModelId: "gpt-6.2-sol",
			providers: {
				openai: {
					modelId: "gpt-6.2-sol",
					authSource: "codex_chatgpt",
					reasoningEffort: "max",
				},
			},
			selections: {
				flow_runtime: {
					model: { provider_id: "openai", model_id: "gpt-6.2-sol" },
				},
				captain_graph_generator: {
					model: { provider_id: "openai", model_id: "gpt-6.2-sol" },
				},
			},
			debug: { persistRawModelPayloads: false },
		});
	});

	it("keeps provider raw payload persistence off unless explicitly opted in", () => {
		const baseConfig = {
			default_provider_id: "openai",
			providers: {
				openai: { model_id: "gpt-5.6" },
			},
			flow_runtime: { provider_id: "openai" },
			captain_graph_generator: { provider_id: "openai" },
		} as const;

		expect(resolveModelRuntimeConfig(baseConfig)).toMatchObject({
			ok: true,
			config: { debug: { persistRawModelPayloads: false } },
		});
		expect(
			resolveModelRuntimeConfig({
				...baseConfig,
				debug: { persist_raw_model_payloads: true },
			}),
		).toMatchObject({
			ok: true,
			config: { debug: { persistRawModelPayloads: true } },
		});
		expect(
			resolveModelRuntimeConfig({
				...baseConfig,
				debug: { persist_raw_model_payloads: false },
			}),
		).toMatchObject({
			ok: true,
			config: { debug: { persistRawModelPayloads: false } },
		});

		const invalidValue = resolveModelRuntimeConfig({
			...baseConfig,
			debug: {
				persist_raw_model_payloads: "true" as unknown as boolean,
			},
		});
		expect(invalidValue.ok).toBe(false);
		expect(invalidValue).not.toHaveProperty("config");
		expect(
			invalidValue.diagnostics.map((diagnostic) => diagnostic.code),
		).toEqual(["model_runtime.boolean_invalid"]);

		const invalidSection = resolveModelRuntimeConfig({
			...baseConfig,
			debug: true as unknown as { persist_raw_model_payloads?: boolean },
		});
		expect(invalidSection.ok).toBe(false);
		expect(invalidSection).not.toHaveProperty("config");
		expect(
			invalidSection.diagnostics.map((diagnostic) => diagnostic.code),
		).toEqual(["model_runtime.debug_invalid"]);
	});

	it("resolves separate flow runtime and Captain GraphGenerator model refs", () => {
		const resolved = resolveModelRuntimeConfig({
			default_provider_id: "openai",
			providers: {
				openai: {
					model_id: "gpt-5.5-compatible-flow",
					api_key_env: "NIMBLINGS_OPENAI_API_KEY",
					pricing: {
						currency: "USD",
						input_per_million_tokens: 2,
						cached_input_per_million_tokens: 0.5,
						output_per_million_tokens: 10,
					},
				},
				anthropic: {
					model_id: "claude-configured-captain",
				},
			},
			flow_runtime: {
				provider_id: "openai",
			},
			captain_graph_generator: {
				provider_id: "anthropic",
			},
		});

		expect(resolved).toMatchObject({
			ok: true,
			config: {
				defaultProviderId: "openai",
				defaultModelId: "gpt-5.5-compatible-flow",
				debug: { persistRawModelPayloads: false },
				providers: {
					openai: {
						modelId: "gpt-5.5-compatible-flow",
						apiKeyEnv: "NIMBLINGS_OPENAI_API_KEY",
						pricing: {
							currency: "USD",
							inputPerMillionTokens: 2,
							cachedInputPerMillionTokens: 0.5,
							outputPerMillionTokens: 10,
						},
					},
					anthropic: {
						modelId: "claude-configured-captain",
						apiKeyEnv: "ANTHROPIC_API_KEY",
					},
				},
				selections: {
					flow_runtime: {
						model: {
							provider_id: "openai",
							model_id: "gpt-5.5-compatible-flow",
						},
					},
					captain_graph_generator: {
						model: {
							provider_id: "anthropic",
							model_id: "claude-configured-captain",
						},
					},
				},
			},
		});
	});

	it("resolves Codex ChatGPT auth only for the OpenAI provider", () => {
		const resolved = resolveModelRuntimeConfig({
			default_provider_id: "openai",
			providers: {
				openai: {
					model_id: "gpt-5.6-sol",
					auth_source: "codex_chatgpt",
				},
			},
			flow_runtime: { provider_id: "openai" },
			captain_graph_generator: { provider_id: "openai" },
		});
		expect(resolved).toMatchObject({
			ok: true,
			config: {
				providers: {
					openai: {
						modelId: "gpt-5.6-sol",
						authSource: "codex_chatgpt",
					},
				},
			},
		});

		const invalid = resolveModelRuntimeConfig({
			default_provider_id: "anthropic",
			providers: {
				anthropic: {
					model_id: "claude-captain",
					auth_source: "codex_chatgpt",
				},
			},
			flow_runtime: { provider_id: "anthropic" },
			captain_graph_generator: { provider_id: "anthropic" },
		});
		expect(invalid.ok).toBe(false);
		expect(invalid.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"model_runtime.auth_source_provider_invalid",
		]);
	});

	it("validates provider reasoning effort", () => {
		const valid = resolveModelRuntimeConfig({
			providers: {
				openai: { model_id: "gpt-5.6", reasoning_effort: "max" },
			},
		});
		expect(valid).toMatchObject({
			ok: true,
			config: { providers: { openai: { reasoningEffort: "max" } } },
		});

		const invalid = resolveModelRuntimeConfig({
			providers: {
				openai: { model_id: "gpt-5.6", reasoning_effort: "extreme" },
			},
		});
		expect(invalid.ok).toBe(false);
		expect(invalid.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
			"model_runtime.reasoning_effort_invalid",
		);
	});

	it("defaults to unlimited reconnect and preserves explicit disabled and finite policies", () => {
		const baseConfig = {
			default_provider_id: "openai",
			providers: {
				openai: {
					model_id: "gpt-5.5-compatible-flow",
				},
			},
			flow_runtime: { provider_id: "openai" },
			captain_graph_generator: { provider_id: "openai" },
		};
		const disabled = resolveModelRuntimeConfig({
			...baseConfig,
			retry: {
				enabled: false,
				max_attempts: 2,
				base_delay_ms: 25,
			},
		});
		const enabled = resolveModelRuntimeConfig({
			...baseConfig,
			retry: {
				enabled: true,
				max_attempts: 4,
				base_delay_ms: 25,
				max_delay_ms: 250,
			},
		});

		expect(disabled).toMatchObject({
			ok: true,
			config: { retry: { policy: { max_attempts: 1 } } },
		});
		expect(resolveModelRuntimeConfig(baseConfig)).toMatchObject({ok:true,config:{retry:{policy:{}}}});
		expect(enabled).toMatchObject({
			ok: true,
			config: {
				retry: {
					policy: {
						max_attempts: 4,
						base_delay_ms: 25,
						max_delay_ms: 250,
					},
				},
			},
		});
	});

	it("rejects missing and unsupported provider runtime config", () => {
		const resolved = resolveModelRuntimeConfig({
			default_provider_id: "local",
			providers: {
				openai: {
					model_id: "gpt-5.5-compatible-flow",
					unsupported_field: "https://example.invalid",
				},
				local: {
					model_id: "local-model",
				},
			},
			flow_runtime: {
				provider_id: "anthropic",
			},
			captain_graph_generator: {
				provider_id: "openai",
				provider_native: true,
			},
		});

		expect(resolved.ok).toBe(false);
		expect(resolved.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"model_runtime.provider_field_unsupported",
			"model_runtime.provider_unknown",
			"model_runtime.default_provider_unknown",
			"model_runtime.selection_provider_missing",
			"model_runtime.selection_unknown_field",
			"model_runtime.selection_provider_unknown",
		]);
	});

	it("accepts models.limits overrides and exposes them as resolved model limits", () => {
		const diagnostics: Parameters<typeof parseAuthoredModelRuntimeConfig>[1] = [];
		const authored = parseAuthoredModelRuntimeConfig({
			default_provider_id: "openai",
			providers: { openai: { model_id: "gpt-5.6-sol" } },
			flow_runtime: { provider_id: "openai" },
			captain_graph_generator: { provider_id: "openai" },
			limits: { "gpt-5.6-sol": { compact_percent: 80, usable_percent: 90 } },
		}, diagnostics);
		expect(diagnostics).toEqual([]);
		const resolved = resolveModelRuntimeConfig(authored);
		if (!resolved.ok) throw new Error(resolved.diagnostics.map((diagnostic) => diagnostic.code).join(","));
		expect(resolved.config.modelLimits).toEqual({ "gpt-5.6-sol": { compact_percent: 80, usable_percent: 90 } });
		expect(resolved.diagnostics).toEqual([]);
		const invalid = resolveModelRuntimeConfig({
			default_provider_id: "openai",
			providers: { openai: { model_id: "gpt-5.6-sol" } },
			flow_runtime: { provider_id: "openai" },
			captain_graph_generator: { provider_id: "openai" },
			limits: { "gpt-5.6-sol": { context_window: -5 } },
		});
		expect(invalid.diagnostics.map((diagnostic) => diagnostic.path)).toContain("models.limits.gpt-5.6-sol.context_window");
	});

	it("rejects invalid model retry config", () => {
		const resolved = resolveModelRuntimeConfig({
			default_provider_id: "openai",
			providers: {
				openai: { model_id: "gpt-5.5-compatible-flow" },
			},
			flow_runtime: { provider_id: "openai" },
			captain_graph_generator: { provider_id: "openai" },
			retry: {
				enabled: "yes" as unknown as boolean,
				max_attempts: 0,
				base_delay_ms: 1.5,
				max_delay_ms: -1,
				jitter: true,
			},
		});

		expect(resolved.ok).toBe(false);
		expect(resolved.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"model_runtime.retry_unknown_field",
			"model_runtime.boolean_invalid",
			"model_runtime.positive_integer_invalid",
			"model_runtime.positive_integer_invalid",
			"model_runtime.positive_integer_invalid",
		]);
	});

	it("rejects invalid provider pricing config", () => {
		const resolved = resolveModelRuntimeConfig({
			default_provider_id: "openai",
			providers: {
				openai: {
					model_id: "gpt-5.5-compatible-flow",
					pricing: {
						input_per_million_tokens: -1,
						custom_price: 123,
					},
				},
			},
			flow_runtime: { provider_id: "openai" },
			captain_graph_generator: { provider_id: "openai" },
		});

		expect(resolved.ok).toBe(false);
		expect(resolved.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"model_runtime.pricing_field_unsupported",
			"model_runtime.number_invalid",
		]);
	});

	it("loads model runtime selection from project config", async () => {
		const root = tempDir();
		mkdirSync(join(root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(root, ".nimblings", "project.json"),
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: { model_id: "gpt-5.5-project-flow" },
						anthropic: { model_id: "claude-project-root" },
					},
					flow_runtime: { provider_id: "openai" },
					captain_graph_generator: { provider_id: "anthropic" },
					retry: {
						enabled: true,
						max_attempts: 2,
						base_delay_ms: 25,
						max_delay_ms: 100,
					},
					debug: { persist_raw_model_payloads: true },
				},
			}),
			"utf8",
		);

		const absentGlobal = join(tempDir(), "absent-global.json");
		const loaded = await loadProjectConfig({ projectRoot: root, globalConfigPath: absentGlobal });

		expect(loaded.source).toMatchObject({
			projectRoot: root,
			configPath: join(root, ".nimblings", "project.json"),
			found: true,
		});
		expect(loaded.config.models).toMatchObject({
			configured: true,
			ok: true,
			diagnostics: [],
			config: {
				debug: { persistRawModelPayloads: true },
				selections: {
					flow_runtime: {
						model: {
							provider_id: "openai",
							model_id: "gpt-5.5-project-flow",
						},
					},
					captain_graph_generator: {
						model: {
							provider_id: "anthropic",
							model_id: "claude-project-root",
						},
					},
				},
				retry: {
					policy: {
						max_attempts: 2,
						base_delay_ms: 25,
						max_delay_ms: 100,
					},
				},
			},
		});
	});
});

describe("config runtime limits", () => {
	it("resolves defaults and authored runtime_limits values", () => {
		expect(resolveRuntimeLimitsConfig(undefined)).toEqual({
			limits: {
				maxModelCallsPerTurn: null,
				maxToolInvocationsPerTurn: null,
				maxCaptainModelCallsPerTurn: null,
				maxCaptainToolInvocationsPerTurn: null,
				maxRepairAttemptsPerNode: 2,
				maxNodeRunsPerFlowRun: null,
			},
			diagnostics: [],
		});

		expect(
			resolveRuntimeLimitsConfig({
				max_model_calls_per_turn: 5,
				max_tool_invocations_per_turn: 8,
				max_captain_model_calls_per_turn: 13,
				max_captain_tool_invocations_per_turn: 12,
				max_repair_attempts_per_node: 0,
				max_node_runs_per_flow_run: 21,
			}),
		).toEqual({
			limits: {
				maxModelCallsPerTurn: 5,
				maxToolInvocationsPerTurn: 8,
				maxCaptainModelCallsPerTurn: 13,
				maxCaptainToolInvocationsPerTurn: 12,
				maxRepairAttemptsPerNode: 0,
				maxNodeRunsPerFlowRun: 21,
			},
			diagnostics: [],
		});
	});

	it("loads runtime_limits alongside the other project config sections", async () => {
		const root = tempDir();
		mkdirSync(join(root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(root, ".nimblings", "project.json"),
			JSON.stringify({
				runtime_limits: {
					max_model_calls_per_turn: 7,
					max_tool_invocations_per_turn: 11,
					max_captain_model_calls_per_turn: 18,
					max_captain_tool_invocations_per_turn: 17,
					max_repair_attempts_per_node: 1,
					max_node_runs_per_flow_run: 42,
				},
				skills: {
					roots: [".nimblings/skills"],
				},
				models: {
					default_provider_id: "openai",
					providers: {
						openai: { model_id: "gpt-5.5-compatible-flow" },
					},
				},
			}),
			"utf8",
		);

		const absentGlobal = join(tempDir(), "absent-global.json");
		const loaded = await loadProjectConfig({ projectRoot: root, globalConfigPath: absentGlobal });

		expect(loaded.source).toMatchObject({
			projectRoot: root,
			configPath: join(root, ".nimblings", "project.json"),
			found: true,
		});
		expect(loaded.config.runtimeLimits).toEqual({
			maxModelCallsPerTurn: 7,
			maxToolInvocationsPerTurn: 11,
			maxCaptainModelCallsPerTurn: 18,
			maxCaptainToolInvocationsPerTurn: 17,
			maxRepairAttemptsPerNode: 1,
			maxNodeRunsPerFlowRun: 42,
		});
		expect(loaded.diagnostics).toEqual([]);
	});

	it("reports invalid runtime_limits fields and falls back per field", async () => {
		const root = tempDir();
		mkdirSync(join(root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(root, ".nimblings", "project.json"),
			JSON.stringify({
				runtime_limits: {
					max_model_calls_per_turn: 0,
					max_tool_invocations_per_turn: "many",
					max_repair_attempts_per_node: -1,
					max_node_runs_per_flow_run: 99,
					custom: true,
				},
			}),
			"utf8",
		);

		const absentGlobal = join(tempDir(), "absent-global.json");
		const loaded = await loadProjectConfig({ projectRoot: root, globalConfigPath: absentGlobal });

		expect(loaded.config.runtimeLimits).toEqual({
			maxModelCallsPerTurn: null,
			maxToolInvocationsPerTurn: null,
			maxCaptainModelCallsPerTurn: null,
			maxCaptainToolInvocationsPerTurn: null,
			maxRepairAttemptsPerNode: 2,
			maxNodeRunsPerFlowRun: 99,
		});
		expect(loaded.diagnostics).toEqual([
			{
				code: "runtime_limits.unknown_field",
				message: "Unknown runtime_limits config field: custom",
				path: "runtime_limits.custom",
			},
			{
				code: "runtime_limits.positive_integer_invalid",
				message: "runtime_limits.max_model_calls_per_turn must be a positive integer or null for unlimited.",
				path: "runtime_limits.max_model_calls_per_turn",
			},
			{
				code: "runtime_limits.positive_integer_invalid",
				message: "runtime_limits.max_tool_invocations_per_turn must be a positive integer or null for unlimited.",
				path: "runtime_limits.max_tool_invocations_per_turn",
			},
			{
				code: "runtime_limits.non_negative_integer_invalid",
				message: "runtime_limits.max_repair_attempts_per_node must be a non-negative integer.",
				path: "runtime_limits.max_repair_attempts_per_node",
			},
		]);
	});
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-config-"));
	tempDirs.push(dir);
	return dir;
}

function writeTeammate(
	root: string,
	id: string,
	input: {
		name: string;
		description: string;
		prompt: string;
		extraFrontmatter?: string[];
	},
): void {
	const teammateRoot = join(root, ".nimblings", "teammates");
	mkdirSync(teammateRoot, { recursive: true });
	writeFileSync(
		join(teammateRoot, `${id}.md`),
		[
			"---",
			"schema_version: 1",
			`id: ${id}`,
			`name: ${input.name}`,
			`description: ${input.description}`,
			...(input.extraFrontmatter ?? []),
			"---",
			input.prompt,
			"",
		].join("\n"),
		"utf8",
	);
}
