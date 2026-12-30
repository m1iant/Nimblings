import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	loadProjectConfig,
	resolveDefaultSkillPaths,
	resolveSkillCaptainConfig,
} from "../../../../../config";
import {
	buildSkillRuntimeCatalog,
} from "../../../../../skills";

const ownedRoots: string[] = [];
afterEach(() => {
	for (const root of ownedRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
		expect(existsSync(root)).toBe(false);
	}
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-default-skills-"));
	ownedRoots.push(root);
	const projectRoot = join(root, "workspace");
	const userHome = join(root, "user-home");
	return {
		projectRoot,
		userHome,
		globalConfigPath: join(userHome, ".nimblings", "config.json"),
		configPath: join(projectRoot, ".nimblings", "project.json"),
	};
}

function writeConfig(path: string, value: unknown) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

function writeSkill(root: string, name: string, body: string) {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: Test ${name}.\n---\n${body}\n`,
	);
}

describe("Nimblings default Skill folders", () => {
	it("automatically loads Global, Project and configured Skills through the project config loader", async () => {
		const f = fixture();
		const paths = resolveDefaultSkillPaths(f);
		writeSkill(paths.global, "global-guide", "Global instructions");
		writeSkill(paths.project, "project-guide", "Project instructions");
		writeSkill(join(f.projectRoot, "extra-skills"), "configured-guide", "Configured instructions");
		writeConfig(f.configPath, { skills: { roots: ["extra-skills"] } });
		const loaded = await loadProjectConfig(f);
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.skills).toMatchObject({
			globalSkillsEnabled: true,
			projectSkillsEnabled: true,
			codexCompatibleRootsEnabled: false,
			defaultPaths: {
				global: join(f.userHome, ".nimblings", "skills"),
				projectLocal: join(f.projectRoot, ".nimblings", "skills.local"),
				project: join(f.projectRoot, ".nimblings", "skills"),
			},
		});
		const runtime = await buildSkillRuntimeCatalog({
			roots: loaded.config.skills.roots,
		});
		expect(runtime.catalog.diagnostics).toEqual([]);
		expect(Object.keys(runtime.catalog.active_by_name).sort()).toEqual([
			"configured-guide",
			"global-guide",
			"project-guide",
		]);
		expect(runtime.loadSkill({ name: "global-guide" })).toMatchObject({
			ok: true,
			instructions: expect.stringContaining("Global instructions"),
		});
		expect(runtime.loadSkill({ name: "configured-guide" })).toMatchObject({
			ok: true,
			instructions: expect.stringContaining("Configured instructions"),
		});
		expect(runtime.catalog.active_by_name["configured-guide"].root_id).toBe("project_config_1");
	});

	it("keeps missing default folders quiet and still reports an unreadable authored root", async () => {
		const f = fixture();
		const defaults = await buildSkillRuntimeCatalog({
			roots: resolveSkillCaptainConfig(f).roots,
		});
		expect(defaults.catalog.diagnostics).toEqual([]);
		const custom = await buildSkillRuntimeCatalog({
			roots: resolveSkillCaptainConfig({ ...f, config: { roots: ["missing"] } })
				.roots,
		});
		expect(custom.catalog.diagnostics).toEqual([
			expect.objectContaining({
				code: "skill_root_unreadable",
				path: join(f.projectRoot, "missing"),
			}),
		]);
		mkdirSync(dirname(resolveDefaultSkillPaths(f).global), { recursive: true });
		writeFileSync(resolveDefaultSkillPaths(f).global, "not a directory");
		const brokenDefault = await buildSkillRuntimeCatalog({
			roots: resolveSkillCaptainConfig(f).roots,
		});
		expect(brokenDefault.catalog.diagnostics).toEqual([
			expect.objectContaining({
				code: "skill_root_unreadable",
				path: resolveDefaultSkillPaths(f).global,
			}),
		]);
	});

	it("preserves custom, Project, optional compatibility, Global precedence", async () => {
		const f = fixture();
		const paths = resolveDefaultSkillPaths(f);
		const ordered = [
			join(f.projectRoot, "extras"),
			paths.projectLocal,
			paths.project,
			join(f.projectRoot, ".agents", "skills"),
			paths.global,
		];
		for (const [index, root] of ordered.entries()) {
			for (let name = index; name < ordered.length; name++)
				writeSkill(root, `guide-${name}`, `Instructions from root ${index}`);
		}
		const resolved = resolveSkillCaptainConfig({
			...f,
			config: { roots: ["extras"], codex_compatible_roots_enabled: true },
		});
		expect(resolved.roots.map((root) => root.source)).toEqual([
			"project_config",
			"nimblings_project_local",
			"nimblings_project",
			"codex_compatible_local",
			"nimblings_global",
		]);
		const runtime = await buildSkillRuntimeCatalog({ roots: resolved.roots });
		for (const index of ordered.keys())
			expect(runtime.loadSkill({ name: `guide-${index}` })).toMatchObject({
				ok: true,
				instructions: expect.stringContaining("Instructions from root 0"),
			});
		// Every suffix of the root list proves its highest remaining scope wins.
		for (let index = 1; index < ordered.length; index++) {
			const remaining = await buildSkillRuntimeCatalog({
				roots: resolved.roots.slice(index),
			});
			expect(remaining.loadSkill({ name: `guide-${index}` })).toMatchObject({
				ok: true,
				instructions: expect.stringContaining(
					`Instructions from root ${index}`,
				),
			});
		}
	});

	it("deduplicates normalized explicit/default roots and a project equal to user home", () => {
		const f = fixture();
		const resolved = resolveSkillCaptainConfig({
			...f,
			config: { roots: [".nimblings/skills", "./.nimblings/../.nimblings/skills"] },
		});
		expect(
			resolved.roots.filter(
				(root) => root.absolute_path === resolved.defaultPaths.project,
			),
		).toHaveLength(1);
		expect(resolved.roots[0].source).toBe("project_config");
		const sameHome = resolveSkillCaptainConfig({ ...f, projectRoot: f.userHome });
		expect(sameHome.roots.map((root) => root.source)).toEqual([
			"nimblings_project_local",
			"nimblings_project",
		]);
	});

	it("supports independent disable switches and layered Project overrides without changing custom path behavior", async () => {
		const f = fixture();
		writeConfig(f.globalConfigPath, {
			skills: {
				global_skills_enabled: false,
				project_skills_enabled: false,
				roots: ["extra-skills"],
			},
		});
		const disabled = await loadProjectConfig(f);
		expect(disabled.diagnostics).toEqual([]);
		expect(disabled.config.skills.roots.map((root) => root.absolute_path)).toEqual([
			join(f.projectRoot, "extra-skills"),
		]);
		writeConfig(f.configPath, { skills: { project_skills_enabled: true } });
		const projectOnly = await loadProjectConfig(f);
		expect(projectOnly.config.skills.roots.map((root) => root.source)).toEqual([
			"project_config",
			"nimblings_project_local",
			"nimblings_project",
		]);
		writeConfig(f.configPath, { skills: { global_skills_enabled: true } });
		const globalOnly = await loadProjectConfig(f);
		expect(globalOnly.config.skills.roots.map((root) => root.source)).toEqual([
			"project_config",
			"nimblings_global",
		]);
		writeConfig(f.configPath, { skills: { codex_compatible_roots_enabled: true } });
		const compatibleOnly = await loadProjectConfig(f);
		expect(compatibleOnly.config.skills.roots.map((root) => root.source)).toEqual([
			"project_config",
			"codex_compatible_local",
		]);
		writeConfig(f.configPath, { skills: { roots: ["../outside"] } });
		const invalid = await loadProjectConfig(f);
		expect(invalid.config.skills.roots).toEqual([]);
		expect(invalid.diagnostics).toEqual([
			expect.objectContaining({ code: "skill_root.path_outside_project" }),
		]);
	});

	it("reports invalid toggle values while restoring the enabled default", async () => {
		const f = fixture();
		writeConfig(f.configPath, {
			skills: { global_skills_enabled: "false", project_skills_enabled: 0 },
		});
		const loaded = await loadProjectConfig(f);
		expect(loaded.config.skills).toMatchObject({
			globalSkillsEnabled: true,
			projectSkillsEnabled: true,
		});
		expect(loaded.diagnostics.map((item) => [item.code, item.path])).toEqual([
			["project_config.boolean_invalid", "skills.global_skills_enabled"],
			["project_config.boolean_invalid", "skills.project_skills_enabled"],
		]);
	});
});
