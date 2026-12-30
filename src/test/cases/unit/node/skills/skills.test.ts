import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadProjectConfig } from "../../../../../config";
import {
	buildSkillRuntimeCatalog,
	createSkillCatalogLoadCapability,
	createSkillCatalogResourceReadCapability,
	discoverSkills,
	loadSkill,
	readSkillResource,
	renderSkillSummaries,
} from "../../../../../skills/index";
import { createFixtureSkillRoot } from "../../../../support/fixtures/skills/fixtureSkills";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe("skills", () => {
	it("discovers deterministic fixture skill catalogs", async () => {
		const root = tempDir();
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout and accessibility.",
		});
		writeSkill(root, "database-migration", {
			description: "Use when changing database schemas.",
			body: "# Database Migration\n\nValidate migration safety.",
			reference: "Postgres notes",
		});

		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
			now: () => "2026-05-17T00:00:00.000Z",
		});

		expect(catalog).toMatchObject({
			built_at: "2026-05-17T00:00:00.000Z",
			diagnostics: [],
			all_manifests: [
				{ name: "database-migration" },
				{ name: "frontend-review" },
			],
		});
		expect(catalog.active_by_name["database-migration"]).toMatchObject({
			frontmatter: {
				description: "Use when changing database schemas.",
			},
			body_preview: {
				first_heading: "Database Migration",
			},
			resources: {
				has_references: true,
				entries: [
					{
						kind: "reference",
						relative_path: "references/notes.md",
					},
				],
			},
		});
	});

	it("builds body-free runtime catalog snapshots from configured project roots", async () => {
		const container = tempDir();
		const root = join(container, "project");
		const userHome = join(container, "user-home");
		mkdirSync(join(root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(root, ".nimblings", "project.json"),
			JSON.stringify({
				skills: {
					roots: [".nimblings/skills"],
				},
			}),
			"utf8",
		);
		writeSkill(join(root, ".nimblings", "skills"), "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nSECRET INSTRUCTIONS",
		});

		const captainConfig = await loadProjectConfig({
			projectRoot: root,
			userHome,
			globalConfigPath: join(userHome, ".nimblings", "config.json"),
		});
		const runtime = await buildSkillRuntimeCatalog({
			roots: captainConfig.config.skills.roots,
			source: {
				project_root: captainConfig.source.projectRoot,
				config_path: captainConfig.source.configPath,
				found: captainConfig.source.found,
			},
			configDiagnostics: captainConfig.diagnostics,
			now: () => "2026-05-17T00:00:00.000Z",
		});
		const loaded = runtime.loadSkill({ name: "frontend-review" });

		expect(runtime.snapshot).toMatchObject({
			kind: "skill.catalog_snapshot",
			active_skill_count: 1,
			manifest_count: 1,
			source: { found: true },
			active_skills: [
				expect.objectContaining({
					name: "frontend-review",
					root_source: "project_config",
				}),
			],
		});
		expect(JSON.stringify(runtime.snapshot)).not.toContain("SECRET");
		expect(loaded).toMatchObject({
			ok: true,
			instructions: expect.stringContaining("SECRET INSTRUCTIONS"),
		});
	});

	it("marks shadowed duplicate skill manifests inactive in catalog snapshots", async () => {
		const firstRoot = tempDir();
		const secondRoot = tempDir();
		writeSkill(firstRoot, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nPrimary instructions.",
		});
		writeSkill(secondRoot, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nShadowed instructions.",
		});

		const runtime = await buildSkillRuntimeCatalog({
			roots: [
				createFixtureSkillRoot({
					root_id: "fixture_primary",
					absolute_path: firstRoot,
				}),
				createFixtureSkillRoot({
					root_id: "fixture_shadowed",
					absolute_path: secondRoot,
					precedence: 100,
				}),
			],
		});

		expect(runtime.snapshot.active_skills).toHaveLength(1);
		expect(runtime.snapshot.all_manifests).toHaveLength(2);
		expect(
			runtime.snapshot.all_manifests.filter((manifest) => manifest.active),
		).toEqual([
			expect.objectContaining({
				name: "frontend-review",
				root_id: "fixture_primary",
			}),
		]);
	});

	it("rejects invalid skill frontmatter without partially registering", async () => {
		const root = tempDir();
		const skillDir = join(root, "bad-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: Bad Skill\n---\n# Missing description\n",
			"utf8",
		);

		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});

		expect(catalog.all_manifests).toEqual([]);
		expect(catalog.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"skill_name_invalid",
			"skill_name_dir_mismatch",
			"skill_description_missing",
		]);
	});

	it("renders summaries and candidates without leaking instruction bodies", async () => {
		const root = tempDir();
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nSECRET INSTRUCTIONS",
		});
		writeSkill(root, "database-migration", {
			description: "Use when changing database schemas.",
			body: "# Database Migration\n\nSECRET DATABASE INSTRUCTIONS",
		});
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});

		const summaries = renderSkillSummaries({
			catalog,
			policy: { allow: ["frontend-review"] },
		});

		expect(summaries.summaries.map((summary) => summary.name)).toEqual([
			"frontend-review",
		]);
		expect(summaries.text).not.toContain("SECRET");
		expect(JSON.stringify(summaries)).not.toContain("SECRET");
	});

	it("loads skill instructions only through explicit load", async () => {
		const root = tempDir();
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout and accessibility.",
		});
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});
		const manifest = catalog.active_by_name["frontend-review"];

		expect(loadSkill({ catalog, name: "missing" })).toMatchObject({
			ok: false,
			diagnostic: { code: "skill_not_found" },
		});
		expect(
			loadSkill({
				catalog,
				name: "frontend-review",
				expected_content_hash: "stale",
			}),
		).toMatchObject({
			ok: false,
			diagnostic: { code: "skill_hash_mismatch" },
		});

		const loaded = loadSkill({
			catalog,
			name: "frontend-review",
			expected_content_hash: manifest.content_hash,
		});
		expect(loaded).toMatchObject({
			ok: true,
			instructions: "# Frontend Review\n\nCheck layout and accessibility.",
		});
	});

	it("adapts catalog loads to the tool:skill.load capability contract", async () => {
		const root = tempDir();
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout and accessibility.",
			reference: "Reference notes",
		});
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});
		const manifest = catalog.active_by_name["frontend-review"];
		const loadCapability = createSkillCatalogLoadCapability({ catalog });

		expect(
			loadCapability({
				name: "frontend-review",
				expected_content_hash: manifest.content_hash,
			}),
		).toMatchObject({
			ok: true,
			name: "frontend-review",
			description: "Use when reviewing UI implementation.",
			content_hash: manifest.content_hash,
			instructions: "# Frontend Review\n\nCheck layout and accessibility.",
			resources: {
				has_references: true,
				entries: [
					{
						kind: "reference",
						relative_path: "references/notes.md",
					},
				],
			},
		});
		expect(
			loadCapability({
				name: "frontend-review",
				expected_content_hash: "stale",
			}),
		).toMatchObject({
			ok: false,
			code: "skill_hash_mismatch",
			structured: {
				kind: "skill.load_failed",
				skill_name: "frontend-review",
			},
		});
	});

	it("reads inventoried reference resources as text with metadata", async () => {
		const root = tempDir();
		const reference = "Reference notes\n";
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout and accessibility.",
			reference,
		});
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});

		const read = await readSkillResource({
			catalog,
			name: "frontend-review",
			relative_path: "references/notes.md",
		});

		expect(read).toMatchObject({
			ok: true,
			resource: {
				name: "frontend-review",
				kind: "reference",
				relative_path: "references/notes.md",
				size_bytes: Buffer.byteLength(reference),
				content_hash: sha256(Buffer.from(reference)),
				mime: "text/markdown",
				content: {
					encoding: "utf8",
					text: reference,
				},
			},
		});
	});

	it("adapts resource reads to the injected tool capability contract", async () => {
		const root = tempDir();
		const reference = "Reference notes\n";
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout and accessibility.",
			reference,
		});
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});
		const readResource = createSkillCatalogResourceReadCapability({ catalog });

		const read = await readResource({
			name: "frontend-review",
			relative_path: "references/notes.md",
		});

		expect(read).toEqual({
			ok: true,
			skill_name: "frontend-review",
			skill_revision_id: expect.stringMatching(/^skill_revision_/),
			resource_kind: "reference",
			relative_path: "references/notes.md",
			content_hash: sha256(Buffer.from(reference)),
			size_bytes: Buffer.byteLength(reference),
			mime: "text/markdown",
			content: reference,
			text: reference,
		});
	});

	it("reads inventoried binary assets as base64 bytes", async () => {
		const root = tempDir();
		const asset = Buffer.from([0, 159, 146, 150, 255]);
		writeSkill(root, "icon-helper", {
			description: "Use when preparing icon assets.",
			body: "# Icon Helper\n\nUse the binary asset.",
			asset,
		});
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});

		const read = await readSkillResource({
			catalog,
			name: "icon-helper",
			relative_path: "assets/icon.bin",
		});

		expect(read).toMatchObject({
			ok: true,
			resource: {
				name: "icon-helper",
				kind: "asset",
				relative_path: "assets/icon.bin",
				size_bytes: asset.byteLength,
				content_hash: sha256(asset),
				mime: "application/octet-stream",
				content: {
					encoding: "base64",
					bytes_base64: asset.toString("base64"),
				},
			},
		});
	});

	it("rejects stale resource hashes", async () => {
		const root = tempDir();
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout and accessibility.",
			reference: "Reference notes\n",
		});
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});

		const read = await readSkillResource({
			catalog,
			name: "frontend-review",
			relative_path: "references/notes.md",
			expected_content_hash: "stale",
		});

		expect(read).toMatchObject({
			ok: false,
			diagnostic: {
				code: "skill_resource_hash_mismatch",
				skill_name: "frontend-review",
				path: "references/notes.md",
			},
		});
	});

	it("rejects resource traversal and script reads", async () => {
		const root = tempDir();
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout and accessibility.",
			reference: "Reference notes\n",
			script: "#!/usr/bin/env bash\necho no\n",
		});
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});

		await expect(
			readSkillResource({
				catalog,
				name: "frontend-review",
				relative_path: "../frontend-review/SKILL.md",
			}),
		).resolves.toMatchObject({
			ok: false,
			diagnostic: {
				code: "skill_resource_path_invalid",
				skill_name: "frontend-review",
			},
		});
		await expect(
			readSkillResource({
				catalog,
				name: "frontend-review",
				relative_path: "scripts/run.sh",
			}),
		).resolves.toMatchObject({
			ok: false,
			diagnostic: {
				code: "skill_resource_kind_denied",
				skill_name: "frontend-review",
				path: "scripts/run.sh",
			},
		});
	});

	it("rejects missing, uninventoried, and directory resources", async () => {
		const root = tempDir();
		writeSkill(root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout and accessibility.",
			reference: "Reference notes\n",
		});
		const skillDir = join(root, "frontend-review");
		mkdirSync(join(skillDir, "references", "folder"), { recursive: true });
		const catalog = await discoverSkills({
			roots: [createFixtureSkillRoot({ absolute_path: root })],
		});

		unlinkSync(join(skillDir, "references", "notes.md"));
		await expect(
			readSkillResource({
				catalog,
				name: "frontend-review",
				relative_path: "references/notes.md",
			}),
		).resolves.toMatchObject({
			ok: false,
			diagnostic: {
				code: "skill_resource_missing",
				skill_name: "frontend-review",
				path: "references/notes.md",
			},
		});

		writeFileSync(join(skillDir, "references", "extra.md"), "late", "utf8");
		await expect(
			readSkillResource({
				catalog,
				name: "frontend-review",
				relative_path: "references/extra.md",
			}),
		).resolves.toMatchObject({
			ok: false,
			diagnostic: {
				code: "skill_resource_not_in_inventory",
				skill_name: "frontend-review",
				path: "references/extra.md",
			},
		});

		catalog.active_by_name["frontend-review"].resources.entries.push({
			kind: "reference",
			relative_path: "references/folder",
			size_bytes: 0,
		});
		await expect(
			readSkillResource({
				catalog,
				name: "frontend-review",
				relative_path: "references/folder",
			}),
		).resolves.toMatchObject({
			ok: false,
			diagnostic: {
				code: "skill_resource_not_file",
				skill_name: "frontend-review",
				path: "references/folder",
			},
		});
	});
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-skills-"));
	tempDirs.push(dir);
	return dir;
}

function writeSkill(
	root: string,
	name: string,
	input: {
		description: string;
		body: string;
		reference?: string;
		asset?: Buffer;
		script?: string;
	},
): void {
	const skillDir = join(root, name);
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(
		join(skillDir, "SKILL.md"),
		[
			"---",
			`name: ${name}`,
			`description: ${input.description}`,
			"---",
			input.body,
			"",
		].join("\n"),
		"utf8",
	);
	if (input.reference) {
		mkdirSync(join(skillDir, "references"), { recursive: true });
		writeFileSync(
			join(skillDir, "references", "notes.md"),
			input.reference,
			"utf8",
		);
	}
	if (input.asset) {
		mkdirSync(join(skillDir, "assets"), { recursive: true });
		writeFileSync(join(skillDir, "assets", "icon.bin"), input.asset);
	}
	if (input.script) {
		mkdirSync(join(skillDir, "scripts"), { recursive: true });
		writeFileSync(join(skillDir, "scripts", "run.sh"), input.script, "utf8");
	}
}

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}
