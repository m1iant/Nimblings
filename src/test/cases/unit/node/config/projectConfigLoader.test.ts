import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadProjectConfig } from "../../../../../config/index";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("project config loader", () => {
	it("loads current project config sections through one resolved entry point", async () => {
		const container = tempDir();
		const root = join(container, "project");
		const userHome = join(container, "user-home");
		mkdirSync(root, { recursive: true });
		writeProjectConfig(root, {
			skills: {
				roots: [".nimblings/skills"],
				fixture_roots: ["fixtures/skills"],
				codex_compatible_roots_enabled: true,
			},
			models: {
				default_provider_id: "openai",
				providers: {
					openai: { model_id: "gpt-5.5-project-flow" },
					anthropic: { model_id: "claude-project-root" },
				},
				flow_runtime: { provider_id: "openai" },
				captain_graph_generator: { provider_id: "anthropic" },
				debug: { persist_raw_model_payloads: false },
			},
			runtime_limits: {
				max_model_calls_per_turn: 7,
				max_tool_invocations_per_turn: 11,
				max_captain_model_calls_per_turn: 18,
				max_captain_tool_invocations_per_turn: 17,
				max_repair_attempts_per_node: 0,
				max_node_runs_per_flow_run: 42,
			},
		});

		const loaded = await loadProjectConfig({
			projectRoot: root,
			userHome,
			globalConfigPath: join(userHome, ".nimblings", "config.json"),
			cwd: ".",
		});

		expect(loaded.source).toEqual({
			projectRoot: root,
			configPath: join(root, ".nimblings", "project.json"),
			found: true,
			revisions: { global: "missing", project: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.skills.roots.map((entry) => entry.source)).toEqual([
			"fixture",
			"project_config",
			"nimblings_project_local",
			"codex_compatible_local",
			"nimblings_global",
		]);
		expect(loaded.config.runtimeLimits).toEqual({
			maxModelCallsPerTurn: 7,
			maxToolInvocationsPerTurn: 11,
			maxCaptainModelCallsPerTurn: 18,
			maxCaptainToolInvocationsPerTurn: 17,
			maxRepairAttemptsPerNode: 0,
			maxNodeRunsPerFlowRun: 42,
		});
		expect(loaded.config.models).toMatchObject({
			configured: true,
			ok: true,
			config: {
				debug: { persistRawModelPayloads: false },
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
			},
		});
	});

	it("returns section defaults without model diagnostics when config is absent", async () => {
		const container = tempDir();
		const root = join(container, "project");
		const userHome = join(container, "user-home");
		mkdirSync(root, { recursive: true });

		const loaded = await loadProjectConfig({
			projectRoot: root,
			userHome,
			globalConfigPath: join(userHome, ".nimblings", "config.json"),
		});

		expect(loaded.source).toMatchObject({
			found: false,
			configPath: join(root, ".nimblings", "project.json"),
		});
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.models).toEqual({
			configured: false,
			diagnostics: [],
		});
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
		expect(loaded.config.runtimeLimits).toEqual({
			maxModelCallsPerTurn: null,
			maxToolInvocationsPerTurn: null,
			maxCaptainModelCallsPerTurn: null,
			maxCaptainToolInvocationsPerTurn: null,
			maxRepairAttemptsPerNode: 2,
			maxNodeRunsPerFlowRun: null,
		});
	});

	it("aggregates deterministic diagnostics without activating unknown sections", async () => {
		const container = tempDir();
		const root = join(container, "project");
		const userHome = join(container, "user-home");
		mkdirSync(root, { recursive: true });
		writeProjectConfig(root, {
			skills: {
				roots: ["../outside"],
				global_skills_enabled: false,
				project_skills_enabled: false,
				custom: true,
			},
			models: true,
			runtime_limits: "many",
			hooks: { enabled: true },
		});

		const loaded = await loadProjectConfig({
			projectRoot: root,
			userHome,
			globalConfigPath: join(userHome, ".nimblings", "config.json"),
		});

		expect(loaded.config.models).toMatchObject({
			configured: true,
			ok: false,
		});
		expect(loaded.config.skills.roots).toEqual([]);
		expect(loaded.config.runtimeLimits).toEqual({
			maxModelCallsPerTurn: null,
			maxToolInvocationsPerTurn: null,
			maxCaptainModelCallsPerTurn: null,
			maxCaptainToolInvocationsPerTurn: null,
			maxRepairAttemptsPerNode: 2,
			maxNodeRunsPerFlowRun: null,
		});
		expect(loaded.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"project_config.unknown_section",
			"project_config.skills_unknown_field",
			"skill_root.path_outside_project",
			"model_runtime.section_invalid",
			"project_config.runtime_limits_invalid",
		]);
		expect(loaded.diagnostics.map((diagnostic) => diagnostic.path)).toEqual([
			"hooks",
			"skills.custom",
			"../outside",
			"models",
			"runtime_limits",
		]);
	});
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-project-config-"));
	tempDirs.push(dir);
	return dir;
}

function writeProjectConfig(root: string, value: unknown): void {
	mkdirSync(join(root, ".nimblings"), { recursive: true });
	writeFileSync(
		join(root, ".nimblings", "project.json"),
		JSON.stringify(value),
		"utf8",
	);
}
