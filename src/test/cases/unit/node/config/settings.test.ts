import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntimeModelProviderAdapters } from "../../../../../model";
import { createSettingsService } from "../../../../../server/settings/settingsService";
import { handleSettingsRoute } from "../../../../../server/http/settingsRoutes";
import type {
	SettingsReadDTO,
	SettingsSaveDTO,
	SettingsScope,
} from "../../../../../server/settings/settingsContracts";
import {
	loadProjectConfig,
} from "../../../../../config";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-settings-"));
	roots.push(root);
	const input = {
		projectRoot: join(root, "workspace"),
		userHome: join(root, "home"),
		globalConfigPath: join(root, "global", "config.json"),
		configPath: join(root, "workspace", ".nimblings", "project.json"),
		projectLocalConfigPath: join(root, "workspace", ".nimblings", "project.local.json"),
		credentialsPath: join(root, "global", "credentials.json"),
	};
	mkdirSync(input.projectRoot, { recursive: true });
	return {
		...input,
		write(scope: SettingsScope, value: unknown) {
			const path =
				scope === "global" ? input.globalConfigPath : input.configPath;
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, JSON.stringify(value));
		},
	};
}
function field(dto: SettingsReadDTO, key: string) {
	const result = dto.fields.find((field) => field.key === key);
	if (!result) throw new Error("Missing field");
	return result;
}

describe("Global and Project settings", () => {
	it("saves Unlimited as an explicit override, applies null, and resets back to the inherited limit", async () => {
		const f = fixture();
		const names = ["max_model_calls_per_turn", "max_tool_invocations_per_turn", "max_captain_model_calls_per_turn", "max_captain_tool_invocations_per_turn", "max_node_runs_per_flow_run"];
		f.write("global", { runtime_limits: Object.fromEntries(names.map(name => [name, 35])) });
		const applied: unknown[] = [];
		const service = await createSettingsService({ ...f, applyRuntime: async (loaded, assertCurrent) => {
			assertCurrent();
			applied.push(loaded.config.runtimeLimits);
		} });
		let dto = await service.read();
		dto = await service.save("project", { revision: dto.scopes.project.revision,
			changes: names.map(name => ({ key: `runtime_limits.${name}`, value: null })),
		});
		for (const name of names) expect(field(dto, `runtime_limits.${name}`)).toMatchObject({
			allow_unlimited: true, source: "project", default_value: null,
			project_value: null, effective_value: null, global_value: 35, project_inherited_value: 35,
		});
		expect(JSON.parse(readFileSync(f.configPath, "utf8"))).toEqual({ runtime_limits: Object.fromEntries(names.map(name => [name, null])) });
		expect(dto.runtime?.state).toBe("pending");
		dto = await service.apply({ revisions: { global: dto.scopes.global.revision, project: dto.scopes.project.revision } });
		expect(dto.runtime?.state).toBe("applied");
		expect(applied).toEqual([{
			maxModelCallsPerTurn: null, maxToolInvocationsPerTurn: null,
			maxCaptainModelCallsPerTurn: null, maxCaptainToolInvocationsPerTurn: null,
			maxNodeRunsPerFlowRun: null, maxRepairAttemptsPerNode: 2,
		}]);
		const reloaded = await (await createSettingsService(f)).read();
		for (const name of names) expect(field(reloaded, `runtime_limits.${name}`).project_value).toBeNull();
		dto = await service.save("project", { revision: dto.scopes.project.revision,
			changes: names.map(name => ({ key: `runtime_limits.${name}`, reset: true })),
		});
		for (const name of names) {
			expect(field(dto, `runtime_limits.${name}`)).toMatchObject({ source: "global", effective_value: 35 });
			expect(field(dto, `runtime_limits.${name}`).project_value).toBeUndefined();
		}
		dto = await service.save("global", { revision: dto.scopes.global.revision,
			changes: names.map(name => ({ key: `runtime_limits.${name}`, value: null })),
		});
		for (const name of names) expect(field(dto, `runtime_limits.${name}`)).toMatchObject({
			source: "global", global_value: null, global_effective_value: null, project_inherited_value: null, effective_value: null,
		});
		const key = "runtime_limits.max_model_calls_per_turn";
		dto = await service.save("project", { revision: dto.scopes.project.revision, changes: [{ key, value: 7 }] });
		expect(field(dto, key)).toMatchObject({ project_value: 7, effective_value: 7, project_inherited_value: null });
		expect((await loadProjectConfig(f)).config.runtimeLimits.maxModelCallsPerTurn).toBe(7);
	});

	it("saves direct API Keys without returning their values, preserves inheritance, and resets cleanly", async () => {
		const f = fixture();
		const service = await createSettingsService({
			...f,
			readEnv: () => undefined,
		});
		const key = "models.providers.openai.api_key";
		let dto = await service.read();
		expect(
			field(dto, "models.captain_graph_generator.model_id").effective_value,
		).toBe("gpt-6.2-sol");
		expect(dto.skill_paths).toEqual({
			global: join(f.userHome, ".nimblings/skills"),
			project: join(f.projectRoot, ".nimblings/skills"),
			projectLocal: join(f.projectRoot, ".nimblings/skills.local"),
		});
		dto = await service.save("global", {
			revision: dto.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.auth_source", value: "api_key" },
				{ key, value: "TEST_GLOBAL_SECRET" },
				{ key: "models.captain_graph_generator.model_id", value: "gpt-5.6-luna" },
				{ key: "models.captain_graph_generator.reasoning_effort", value: "low" },
				{ key: "models.nimbling_agent.model_id", value: "gpt-5.6-terra" },
				{ key: "models.nimbling_agent.reasoning_effort", value: "high" },
			],
		});
		expect(field(dto, key)).toMatchObject({
			global_secret_set: true,
			project_secret_set: false,
			effective_value: null,
			credential_status: "configured",
			source: "global",
		});
		expect(JSON.stringify(dto)).not.toContain("TEST_GLOBAL_SECRET");
		dto = await service.save("project", {
			revision: dto.scopes.project.revision,
			changes: [{ key, value: "TEST_PROJECT_SECRET" }],
		});
		expect(field(dto, key)).toMatchObject({
			global_secret_set: true,
			project_secret_set: true,
			source: "project",
		});
		expect(JSON.stringify(dto)).not.toMatch(/TEST_(GLOBAL|PROJECT)_SECRET/);
		let loaded = (await loadProjectConfig(f)).config.models;
		expect(loaded.configured && loaded.ok && loaded.config.providers.openai?.apiKey).toBe(
			"TEST_PROJECT_SECRET",
		);
		expect(loaded.configured && loaded.ok && loaded.config.selections.nimbling_agent).toMatchObject({
			modelId: "gpt-5.6-terra",
			reasoningEffort: "high",
		});
		dto = await service.save("project", {
			revision: dto.scopes.project.revision,
			changes: [{ key, reset: true }],
		});
		loaded = (await loadProjectConfig(f)).config.models;
		expect(loaded.configured && loaded.ok && loaded.config.providers.openai?.apiKey).toBe(
			"TEST_GLOBAL_SECRET",
		);
		dto = await service.save("global", {
			revision: dto.scopes.global.revision,
			changes: [{ key, reset: true }],
		});
		expect(field(dto, key)).toMatchObject({
			global_secret_set: false,
			project_secret_set: false,
			credential_status: "not_set",
		});
		expect(
			JSON.stringify(
				await (
					await createSettingsService({ ...f, readEnv: () => undefined })
				).read(),
			),
		).not.toMatch(/TEST_(GLOBAL|PROJECT)_SECRET/);
	});

	it("represents an unset authored reasoning effort as null in reset previews and saved effective values", async () => {
		const f = fixture();
		f.write("global", {
			models: {
				providers: {
					openai: {
						model_id: "gpt-5.6",
						auth_source: "codex_chatgpt",
						reasoning_effort: "high",
					},
				},
			},
		});
		const service = await createSettingsService(f);
		const initial = await service.read();
		const key = "models.providers.openai.reasoning_effort";
		expect(field(initial, key)).toMatchObject({
			default_value: "max",
			effective_value: "high",
			global_effective_value: "high",
			global_inherited_value: null,
			project_inherited_value: "high",
		});
		const saved = await service.save("global", {
			revision: initial.scopes.global.revision,
			changes: [{ key, reset: true }],
		});
		expect(field(saved, key)).toMatchObject({
			default_value: "max",
			effective_value: null,
			global_effective_value: null,
			global_inherited_value: null,
			project_inherited_value: null,
		});
		const runtime = (await loadProjectConfig(f)).config.models;
		expect(
			runtime.configured && runtime.ok && runtime.config.providers.openai?.reasoningEffort,
		).toBeUndefined();
		for (const entry of saved.fields) {
			for (const property of [
				"effective_value",
				"global_effective_value",
				"global_inherited_value",
				"project_inherited_value",
			] as const)
				expect(entry[property]).not.toBeUndefined();
		}
	});

	it("rejects every skill-root path rejected by the runtime before changing disk", async () => {
		const f = fixture();
		f.write("project", { skills: { roots: ["local-skills"] } });
		const before = readFileSync(f.configPath, "utf8");
		const service = await createSettingsService(f);
		const initial = await service.read();
		for (const root of [
			"https://example.com/skills",
			"nul\0skills",
			"file:///tmp/skills",
			"../outside",
		]) {
			await expect(
				service.save("project", {
					revision: initial.scopes.project.revision,
					changes: [{ key: "skills.roots", value: [root] }],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
			expect(readFileSync(f.configPath, "utf8")).toBe(before);
		}
		const saved = await service.save("project", {
			revision: initial.scopes.project.revision,
			changes: [{ key: "skills.roots", value: ["valid/skills"] }],
		});
		expect(field(saved, "skills.roots").effective_value).toEqual([
			"valid/skills",
		]);
		const loaded = await loadProjectConfig(f);
		expect(loaded.diagnostics).toEqual([]);
		expect(
			loaded.config.skills.roots.some(
				(root) => root.absolute_path === join(f.projectRoot, "valid/skills"),
			),
		).toBe(true);
	});

	it("shows scope-specific effective values and real reset previews for derived model selections", async () => {
		const f = fixture();
		f.write("global", {
			models: {
				providers: {
					openai: {
						model_id: "global-model",
						auth_source: "codex_chatgpt",
						reasoning_effort: "high",
					},
				},
				flow_runtime: { model_id: "global-flow" },
			},
		});
		f.write("project", {
			models: {
				providers: {
					openai: {
						model_id: "project-model",
						auth_source: "api_key_env",
						api_key_env: "MISSING_TEST_KEY",
					},
				},
				flow_runtime: { model_id: "project-flow" },
			},
		});
		const service = await createSettingsService({
			...f,
			readEnv: () => undefined,
		});
		const dto = await service.read();
		expect(field(dto, "models.captain_graph_generator.model_id")).toMatchObject({
			default_value: "gpt-6.2-sol",
			global_effective_value: "global-model",
			effective_value: "project-model",
		});
		expect(field(dto, "models.flow_runtime.model_id")).toMatchObject({
			global_effective_value: "global-flow",
			effective_value: "project-flow",
			global_inherited_value: "global-model",
			project_inherited_value: "global-flow",
		});
		expect(field(dto, "models.providers.openai.api_key_env")).toMatchObject({
			credential_status: "not_set",
			global_credential_status: "codex_login",
		});
		await expect(
			service.save("global", {
				revision: dto.scopes.global.revision,
				changes: [{ key: "models.default_provider_id", value: "anthropic" }],
			}),
		).rejects.toMatchObject({ statusCode: 400 });
	});

	it("merges project config sections with object inheritance and array replacement", async () => {
		const f = fixture();
		f.write("global", {
			models: {
				providers: {
					openai: { model_id: "global-model", auth_source: "codex_chatgpt" },
				},
			},
			skills: { roots: ["global-skills"] },
			runtime_limits: { max_model_calls_per_turn: 19 },
			image_generation: { model: "gpt-image-2.5-sunburst" },
		});
		f.write("project", {
			models: { providers: { openai: { model_id: "project-model" } } },
			skills: { roots: ["project-skills"] },
			runtime_limits: { max_captain_model_calls_per_turn: 35 },
		});
		const loaded = await loadProjectConfig(f);
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.models).toMatchObject({
			configured: true,
			ok: true,
			config: {
				providers: {
					openai: { modelId: "project-model", authSource: "codex_chatgpt" },
				},
			},
		});
		expect(loaded.config.imageGeneration.model).toBe("gpt-image-2.5-sunburst");
		expect(
			loaded.config.skills.roots.map(
				(root) => root.absolute_path,
			),
		).toEqual([
			join(f.projectRoot, "project-skills"),
			join(f.projectRoot, ".nimblings", "skills.local"),
			join(f.projectRoot, ".nimblings", "skills"),
			join(f.userHome, ".nimblings", "skills"),
		]);
		expect(
			loaded.config.runtimeLimits,
		).toMatchObject({ maxModelCallsPerTurn: 19, maxCaptainModelCallsPerTurn: 35 });
		expect(loaded.config.models).toMatchObject({
			configured: true,
			ok: true,
			config: { defaultModelId: "project-model" },
		});
	});

	it("saves exact scopes atomically, retains unknown fields, resets to global then built-in values", async () => {
		const f = fixture();
		f.write("global", {
			runtime_limits: { max_model_calls_per_turn: 17 },
			extension: { untouched: [1, 2] },
		});
		f.write("project", {
			runtime_limits: { max_model_calls_per_turn: 23 },
			other: { keep: true },
		});
		const service = await createSettingsService(f);
		const initial = await service.read();
		expect(initial.restart_required).toBe(false);
		expect(
			field(initial, "runtime_limits.max_model_calls_per_turn"),
		).toMatchObject({
			source: "project",
			effective_value: 23,
			global_value: 17,
			project_value: 23,
		});
		const globalBytes = readFileSync(f.globalConfigPath, "utf8");
		const reset = await service.save("project", {
			revision: initial.scopes.project.revision,
			changes: [
				{ key: "runtime_limits.max_model_calls_per_turn", reset: true },
			],
		});
		expect(
			field(reset, "runtime_limits.max_model_calls_per_turn"),
		).toMatchObject({ source: "global", effective_value: 17 });
		expect(reset.restart_required).toBe(true);
		expect(readFileSync(f.globalConfigPath, "utf8")).toBe(globalBytes);
		expect(JSON.parse(readFileSync(f.configPath, "utf8"))).toEqual({
			other: { keep: true },
		});
		const defaults = await service.save("global", {
			revision: reset.scopes.global.revision,
			changes: [
				{ key: "runtime_limits.max_model_calls_per_turn", reset: true },
			],
		});
		expect(
			field(defaults, "runtime_limits.max_model_calls_per_turn"),
		).toMatchObject({ source: "default", effective_value: null });
		expect(JSON.parse(readFileSync(f.globalConfigPath, "utf8"))).toEqual({
			extension: { untouched: [1, 2] },
		});
		expect(readdirSync(dirname(f.configPath)).sort()).toEqual([".gitignore", "project.json"]);
		expect(
			(await (await createSettingsService(f)).read()).restart_required,
		).toBe(false);
	});

	it("rejects stale and simultaneous writes without losing the winning update", async () => {
		const f = fixture();
		const service = await createSettingsService(f);
		const initial = await service.read();
		const input: SettingsSaveDTO = {
			revision: initial.scopes.project.revision,
			changes: [{ key: "image_generation.enabled", value: false }],
		};
		const results = await Promise.allSettled([
			service.save("project", input),
			service.save("project", input),
		]);
		expect(results.map((result) => result.status)).toEqual([
			"fulfilled",
			"rejected",
		]);
		await expect(service.save("project", input)).rejects.toMatchObject({
			statusCode: 409,
		});
		expect(JSON.parse(readFileSync(f.configPath, "utf8"))).toEqual({
			image_generation: { enabled: false },
		});
	});

	it("retains malformed JSON and reports safe diagnostics instead of raw contents", async () => {
		const f = fixture();
		mkdirSync(dirname(f.configPath), { recursive: true });
		const malformed = '{"api_key":"DO_NOT_EXPOSE"';
		writeFileSync(f.configPath, malformed);
		const service = await createSettingsService(f);
		const dto = await service.read();
		expect(JSON.stringify(dto)).not.toContain("DO_NOT_EXPOSE");
		await expect(
			service.save("project", {
				revision: dto.scopes.project.revision,
				changes: [{ key: "image_generation.enabled", value: false }],
			}),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(readFileSync(f.configPath, "utf8")).toBe(malformed);
	});

	it("validates types, model selections, credentials, endpoints and skill boundaries before writing", async () => {
		const f = fixture();
		const service = await createSettingsService(f);
		const initial = await service.read();
		for (const change of [
			{ key: "runtime_limits.max_repair_attempts_per_node", value: null },
			{ key: "runtime_limits.max_model_calls_per_turn", value: 0 },
			{ key: "runtime_limits.max_model_calls_per_turn", value: "30" },
			{ key: "models.flow_runtime.provider_id", value: "anthropic" },
			{
				key: "models.providers.openai.api_key_env",
				value: "sk-secret-not-a-variable",
			},
			{
				key: "image_generation.api_base_url",
				value: "https://user:secret@images.example/v1",
			},
			{
				key: "image_generation.api_base_url",
				value: "https://images.example/v1?api_key=secret",
			},
			{
				key: "image_generation.api_base_url",
				value: "https://images.example/v1",
			},
			{ key: "skills.roots", value: ["../outside"] },
			{ key: "__proto__.polluted", value: true },
		]) {
			await expect(
				service.save("project", {
					revision: initial.scopes.project.revision,
					changes: [change],
				}),
			).rejects.toMatchObject({ statusCode: 400 });
			expect(existsSync(f.configPath)).toBe(false);
		}
	});

	it("initializes minimal valid model settings and exposes only environment references and presence", async () => {
		const f = fixture();
		const service = await createSettingsService({
			...f,
			readEnv: (name) =>
				name === "MY_OPENAI_KEY" ? "DO_NOT_EXPOSE_SECRET" : undefined,
		});
		const initial = await service.read();
		expect(
			field(initial, "models.providers.openai.api_key_env").credential_status,
		).toBe("not_set");
		const saved = await service.save("global", {
			revision: initial.scopes.global.revision,
			changes: [
				{ key: "models.providers.openai.auth_source", value: "api_key_env" },
				{ key: "models.providers.openai.api_key_env", value: "MY_OPENAI_KEY" },
				{
					key: "image_generation.api_base_url",
					value: "https://images.example/v1",
				},
				{ key: "image_generation.model", value: "compatible-images/model-v2" },
			],
		});
		expect(field(saved, "models.providers.openai.api_key_env")).toMatchObject({
			global_value: "MY_OPENAI_KEY",
			credential_status: "configured",
		});
		expect(JSON.stringify(saved)).not.toContain("DO_NOT_EXPOSE_SECRET");
		expect(readFileSync(f.globalConfigPath, "utf8")).not.toContain(
			"DO_NOT_EXPOSE_SECRET",
		);
		expect(existsSync(f.configPath)).toBe(false);
		expect((await loadProjectConfig(f)).config.imageGeneration).toEqual({
			enabled: true,
			apiBaseUrl: "https://images.example/v1",
			model: "compatible-images/model-v2",
		});
		const raw = JSON.parse(readFileSync(f.globalConfigPath, "utf8"));
		expect(Object.keys(raw.models)).toEqual(["providers"]);
	});
});

describe("settings HTTP boundary without listeners", () => {
	it("reads and writes through JSON while rejecting foreign origins and oversized bodies", async () => {
		const f = fixture();
		const service = await createSettingsService(f);
		function request(
			body: string,
			headers: Record<string, string | undefined> = {},
			method = "PUT",
		) {
			return Object.assign(Readable.from([body]), {
				method,
				headers: {
					host: "127.0.0.1:3210",
					"content-type": "application/json",
					origin: "http://127.0.0.1:3210",
					...headers,
				},
			});
		}
		const get = await handleSettingsRoute(service, request("", {}, "GET"), [
			"settings",
		]);
		expect(get.statusCode).toBe(200);
		const initial: SettingsReadDTO = JSON.parse(get.body);
		const body = JSON.stringify({
			revision: initial.scopes.project.revision,
			changes: [{ key: "image_generation.enabled", value: false }],
		});
		for (const headers of [
			{ origin: "https://foreign.example" },
			{ "content-type": "text/plain" },
			{ origin: "null" },
		]) {
			expect(
				(
					await handleSettingsRoute(service, request(body, headers), [
						"settings",
						"project",
					])
				).statusCode,
			).toBe(400);
		}
		expect(
			(
				await handleSettingsRoute(service, request("x".repeat(65537)), [
					"settings",
					"project",
				])
			).statusCode,
		).toBe(400);
		expect(existsSync(f.configPath)).toBe(false);
		const saved = await handleSettingsRoute(service, request(body), [
			"settings",
			"project",
		]);
		expect(saved.statusCode).toBe(200);
		expect(
			(
				await handleSettingsRoute(service, request(body), [
					"settings",
					"project",
				])
			).statusCode,
		).toBe(409);
	});
});

describe("saved settings Apply boundary", () => {
	function revisions(dto: SettingsReadDTO) {
		return {
			global: dto.scopes.global.revision,
			project: dto.scopes.project.revision,
		};
	}
	it("reports the exact startup snapshot, rejects stale revisions, and makes repeated Apply a no-op", async () => {
		const f = fixture();
		let applied = 0;
		const service = await createSettingsService({
			...f,
			activeRevisions: { global: "old-runtime", project: "missing" },
			applyRuntime: async (config, assertCurrent) => {
				assertCurrent();
				expect(config.source.revisions).toEqual(
					revisions(await service.read()),
				);
				applied++;
			},
		});
		const first = await service.read();
		expect(first.runtime).toMatchObject({
			state: "pending",
			active_revisions: { global: "old-runtime" },
		});
		await expect(
			service.apply({ revisions: { global: "stale", project: "missing" } }),
		).rejects.toMatchObject({ statusCode: 409 });
		const after = await service.apply({ revisions: revisions(first) });
		expect(after.runtime).toMatchObject({
			state: "applied",
			active_revisions: revisions(first),
		});
		await service.apply({ revisions: revisions(after) });
		expect(applied).toBe(1);
	});

	it("retains pending/old active revision after runtime prepare failure and rejects invalid saved configuration", async () => {
		const f = fixture();
		let attempts = 0;
		const service = await createSettingsService({
			...f,
			applyRuntime: async () => {
				attempts++;
				throw new Error("SECRET provider detail");
			},
		});
		const initial = await service.read();
		const saved = await service.save("project", {
			revision: initial.scopes.project.revision,
			changes: [{ key: "image_generation.enabled", value: false }],
		});
		await expect(
			service.apply({ revisions: revisions(saved) }),
		).rejects.toThrow("previous runtime configuration is still active");
		expect((await service.read()).runtime).toMatchObject({
			state: "pending",
			active_revisions: revisions(initial),
		});
		f.write("project", { runtime_limits: { max_node_runs_per_flow_run: -1 } });
		await expect(
			service.apply({ revisions: revisions(await service.read()) }),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(attempts).toBe(1);
	});

	it("publishes applying state, rejects simultaneous saves/apply, and checks disk again before committing", async () => {
		const f = fixture();
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const service = await createSettingsService({
			...f,
			applyRuntime: async (_, assertCurrent) => {
				entered();
				await blocked;
				assertCurrent();
			},
		});
		const initial = await service.read();
		const saved = await service.save("project", {
			revision: initial.scopes.project.revision,
			changes: [{ key: "image_generation.enabled", value: false }],
		});
		const pending = service.apply({ revisions: revisions(saved) });
		await started;
		expect((await service.read()).runtime?.state).toBe("applying");
		await expect(
			service.apply({ revisions: revisions(saved) }),
		).rejects.toMatchObject({ statusCode: 409 });
		await expect(
			service.save("global", {
				revision: saved.scopes.global.revision,
				changes: [{ key: "image_generation.enabled", value: true }],
			}),
		).rejects.toMatchObject({ statusCode: 409 });
		f.write("global", { image_generation: { model: "gpt-image-1" } });
		release();
		await expect(pending).rejects.toMatchObject({ statusCode: 409 });
		expect((await service.read()).runtime).toMatchObject({
			state: "pending",
			active_revisions: revisions(initial),
		});
	});

	it("resolves inherited secret presence using Project sibling authentication overrides without exposing a key", async () => {
		const f = fixture();
		f.write("global", {
			models: {
				providers: {
					openai: { model_id: "gpt-5.6-sol", auth_source: "codex_chatgpt" },
				},
			},
		});
		f.write("project", {
			models: {
				providers: {
					openai: {
						auth_source: "api_key",
						api_key_env: "TEST_APPLY_KEY",
					},
				},
			},
		});
		const service = await createSettingsService({
			...f,
			readEnv: () => undefined,
		});
		const before = await service.read();
		const dto = await service.save("project", {
			revision: before.scopes.project.revision,
			changes: [{ key: "models.providers.openai.api_key", value: "PROJECT_SECRET" }],
		});
		expect(field(dto, "models.providers.openai.api_key")).toMatchObject({
			global_credential_status: "codex_login",
			credential_status: "configured",
			project_inherited_credential_status: "not_set",
		});
		expect(JSON.stringify(dto)).not.toContain("PROJECT_SECRET");
		expect(readFileSync(f.configPath, "utf8")).not.toContain("PROJECT_SECRET");
		expect(readFileSync(f.credentialsPath, "utf8")).toContain("PROJECT_SECRET");
	});
});

describe("sparse Project model inheritance", () => {
	it.each([
		{
			key: "models.captain_graph_generator.model_id",
			value: "gpt-6-astra",
			expected: { captain_graph_generator: { model_id: "gpt-6-astra" } },
		},
		{
			key: "models.providers.anthropic.model_id",
			value: "claude-sonnet",
			expected: { providers: { anthropic: { model_id: "claude-sonnet" } } },
		},
		{
			key: "models.providers.openai.api_key",
			value: "SPARSE_SECRET",
			expected: undefined,
		},
		{
			key: "models.providers.openai.auth_source",
			value: "api_key",
			expected: { providers: { openai: { auth_source: "api_key" } } },
		},
		{
			key: "models.providers.openai.reasoning_effort",
			value: "high",
			expected: { providers: { openai: { reasoning_effort: "high" } } },
		},
	])(
		"writes only the explicitly changed field $key",
		async ({ key, value, expected }) => {
			const f = fixture();
			const service = await createSettingsService(f);
			const before = await service.read();
			const saved = await service.save("project", {
				revision: before.scopes.project.revision,
				changes: [{ key, value }],
			});
			if (expected === undefined) {
				expect(existsSync(f.configPath)).toBe(false);
				expect(readFileSync(f.credentialsPath, "utf8")).toContain(value);
			} else {
				expect(JSON.parse(readFileSync(f.configPath, "utf8"))).toEqual({
					models: expected,
				});
			}
			expect((await loadProjectConfig(f)).diagnostics).toEqual([]);
			const global = await service.save("global", {
				revision: saved.scopes.global.revision,
				changes: [
					{ key: "models.providers.openai.model_id", value: "gpt-5.6-terra" },
					{ key: "models.providers.openai.auth_source", value: "api_key_env" },
					{ key: "models.providers.openai.reasoning_effort", value: "low" },
				],
			});
			expect(
				field(global, "models.providers.openai.model_id").effective_value,
			).toBe("gpt-5.6-terra");
			expect(
				field(global, "models.providers.openai.reasoning_effort")
					.effective_value,
			).toBe(key.endsWith("reasoning_effort") ? "high" : "low");
			expect(
				field(global, "models.captain_graph_generator.model_id").effective_value,
			).toBe(
				key === "models.captain_graph_generator.model_id"
					? "gpt-6-astra"
					: "gpt-5.6-terra",
			);
			if (expected === undefined) {
				expect(existsSync(f.configPath)).toBe(false);
			} else {
				expect(JSON.parse(readFileSync(f.configPath, "utf8"))).toEqual({
					models: expected,
				});
			}
		},
	);

	it("preserves legacy explicit provider model authentication and effort omissions", async () => {
		const f = fixture();
		f.write("project", {
			models: { providers: { openai: { model_id: "gpt-5.6-sol" } } },
		});
		const loaded = (await loadProjectConfig(f)).config.models;
		expect(loaded.configured && loaded.ok && loaded.config.providers.openai).toMatchObject({
			authSource: "api_key_env",
			modelId: "gpt-5.6-sol",
		});
		expect(
			loaded.configured && loaded.ok && loaded.config.providers.openai?.reasoningEffort,
		).toBeUndefined();
	});
});

describe("Model credential lifecycle", () => {
	it("disables local logins without changing external credentials and restores discovery on reset", async () => {
		const f = fixture();
		const claude = join(f.userHome, ".claude", ".credentials.json");
		const codex = join(f.userHome, ".codex", "auth.json");
		const login = JSON.stringify({ claudeAiOauth: { accessToken: "fixture-token" } });
		for (const file of [claude, codex]) {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, login);
		}
		f.write("global", { models: {
			providers: {
				openai: { model_id: "gpt-6.2-sol", auth_source: "codex_chatgpt" },
				anthropic: { model_id: "claude-sonnet-4-6", auth_source: "claude_oauth" },
			},
			flow_runtime: { provider_id: "anthropic" },
		} });
		let requests = 0;
		const service = await createSettingsService({ ...f, fetchImpl: Object.assign(async () => {
			requests++;
			return Response.json({ data: [{ id: "fixture-model" }] });
		}, { preconnect: () => {} }), applyRuntime: async () => {} });
		let dto = await service.read();
		const keys = ["openai", "anthropic"].map(id => `models.providers.${id}.local_oauth_enabled`);
		for (const key of keys) expect(field(dto, key).effective_value).toBe(true);
		expect(requests).toBeGreaterThan(0);
		requests = 0;
		dto = await service.save("global", { revision: dto.scopes.global.revision,
			changes: keys.map(key => ({ key, value: false })),
		});
		dto = await service.apply({ revisions: { global: dto.scopes.global.revision, project: dto.scopes.project.revision } });
		await service.warmupProviderCatalog?.();
		expect(requests).toBe(0);
		const loaded = (await loadProjectConfig(f)).config.models;
		if (!loaded.configured || !loaded.ok) throw new Error("Disabled settings must still apply");
		const adapters = createRuntimeModelProviderAdapters({ runtimeConfig: loaded.config, liveProviderCalls: true });
		for (const id of ["openai", "anthropic"]) {
			const adapter = adapters.find(a => a.id === id)!;
			const events = adapter.stream({ request: {
				model: { provider_id: id, model_id: "fixture" }, input: [], provenance: {},
			} });
			expect((await events[Symbol.asyncIterator]().next()).value).toMatchObject({
				kind: "failed", error: { message: expect.stringContaining("Local OAuth is disabled") },
			});
			expect(dto.provider_catalog?.[id]).toMatchObject({ auth_status: "not_set", models: [] });
			expect(field(dto, `models.providers.${id}.api_key`).credential_status).toBe("not_set");
			expect(loaded.config.providers[id]).toMatchObject({ authSource: "unavailable", apiKeyEnv: "" });
			expect(dto.notices).toContainEqual(expect.stringContaining(`Local OAuth is disabled for ${id}`));
		}
		dto = await service.save("global", { revision: dto.scopes.global.revision,
			changes: keys.map(key => ({ key, reset: true })),
		});
		expect(requests).toBeGreaterThan(0);
		expect(dto.provider_catalog?.openai?.auth_status).toBe("codex_login");
		expect(dto.provider_catalog?.anthropic?.auth_status).toBe("claude_oauth");
		for (const file of [claude, codex]) expect(readFileSync(file, "utf8")).toBe(login);
	});

	it("keeps direct API key authentication available with local logins off", async () => {
		const f = fixture();
		const providers = Object.fromEntries(["openai", "anthropic"].map(id => [id, {
			model_id: "fixture", auth_source: "api_key", local_oauth_enabled: false,
		}]));
		f.write("global", { models: { providers } });
		const service = await createSettingsService(f);
		const dto = await service.save("global", { revision: (await service.read()).scopes.global.revision,
			changes: Object.keys(providers).map(id => ({ key: `models.providers.${id}.api_key`, value: "fixture-key" })),
		});
		const loaded = (await loadProjectConfig(f)).config.models;
		if (!loaded.configured || !loaded.ok) throw new Error("Expected configured providers");
		for (const id of Object.keys(providers)) {
			expect(dto.provider_catalog?.[id]?.auth_status).toBe("configured");
			expect(loaded.config.providers[id]).toMatchObject({ authSource: "api_key", apiKey: "fixture-key" });
		}
	});

	it("removes a custom key from the credentials store", async () => {
		const f = fixture();
		const service = await createSettingsService(f);
		const key = "models.custom_providers";
		const provider = { id: "custom-test", base_url: "https://custom.example.invalid/v1", auth_source: "api_key" };
		let dto = await service.read();
		for (const edit of [{ api_key: "custom-secret" }, { clear_api_key: true }]) {
			dto = await service.save("global", { revision: dto.scopes.global.revision,
				changes: [{ key, value: JSON.stringify([{ ...provider, ...edit }]) }],
			});
			expect(readFileSync(f.credentialsPath, "utf8").includes("custom-secret")).toBe(!edit.clear_api_key);
			expect(JSON.parse(String(field(dto, key).global_value))[0].api_key_set).toBe(!edit.clear_api_key);
		}
	});

	it("resets scoped keys and permits applying removal of a selected gateway", async () => {
		const f = fixture();
		f.write("global", { models: { default_provider_id: "gateway", providers: {
			gateway: { model_id: "legacy", base_url: "https://legacy.example.invalid/v1", auth_source: "api_key" },
		} } });
		const service = await createSettingsService({ ...f, applyRuntime: async () => {} });
		let dto = await service.read();
		const keys = ["openai", "anthropic", "gateway"].map(id => `models.providers.${id}.api_key`);
		for (const scope of ["global", "project"] as const) {
			dto = await service.save(scope, { revision: dto.scopes[scope].revision,
				changes: keys.map(key => ({ key, value: scope + "-secret" })),
			});
			expect(readFileSync(f.credentialsPath, "utf8")).toContain(scope + "-secret");
		}
		for (const scope of ["project", "global"] as const) {
			const resets = [...keys];
			if (scope === "global") resets.push("models.providers.gateway.base_url", "models.providers.gateway.model_id", "models.providers.gateway.auth_source");
			dto = await service.save(scope, { revision: dto.scopes[scope].revision,
				changes: resets.map(key => ({ key, reset: true })),
			});
			expect(readFileSync(f.credentialsPath, "utf8")).not.toContain(scope + "-secret");
			for (const key of keys) expect(field(dto, key).global_secret_set).toBe(scope === "project");
		}
		dto = await service.apply({ revisions: { global: dto.scopes.global.revision, project: dto.scopes.project.revision } });
		expect(dto.notices?.join(" ")).toContain("gateway is no longer configured");
		expect(JSON.parse(readFileSync(f.globalConfigPath, "utf8")).models.providers?.gateway).toBeUndefined();
	});
});
