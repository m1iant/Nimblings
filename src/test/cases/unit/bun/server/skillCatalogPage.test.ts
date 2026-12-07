import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createAppServerHttpReadRouter,
	getSkillCatalogEntryPageRoute,
	getSkillCatalogPageRoute,
	getSkillCatalogResourcePageRoute,
	readElementPage,
	readElementTree,
	readSkillCatalogEntryPage,
	readSkillCatalogPage,
	readSkillCatalogResourcePage,
} from "../../../../../server";
import { readModelHintSchema, runtimeRefSchema } from "../../../../../core";
import type { SkillCatalogSnapshot } from "../../../../../skills";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { skillCatalogSnapshotFixture } from "../../../../support/harnesses/storageHarness";

describe("server Skill catalog page", () => {
	it("returns the active Skill catalog without inlining Skill bodies", async () => {
		const db = await openTempSessionDb();
		const snapshot: SkillCatalogSnapshot = skillCatalogSnapshotFixture({
			catalogId: "catalog_frontend",
			skillName: "frontend-review",
			description: "Use when reviewing UI implementation.",
		});
		const root = snapshot.roots[0];
		if (root) root.absolute_path = "/secret/skill/catalog/root";
		snapshot.diagnostics_count = 2;
		snapshot.diagnostics = [
			{
				code: "skill.config.invalid_teammate",
				message: "secret skill catalog diagnostic body",
				path: "/secret/skill/catalog/config.json",
				teammate_id: "secret_teammate_id",
				source: "config",
			},
			{
				code: "skill.manifest.invalid",
				message: "secret skill manifest diagnostic body",
				path: "/secret/skill/SKILL.md",
				skill_name: "secret-skill-name",
				source: "skills",
			},
		];
		const context = createContext(db, snapshot);

		const page = await readSkillCatalogPage(context);

		expect(page).toMatchObject({
			status: "ok",
			kind: "skill_catalog",
			session_id: "session_test",
			catalog_status: "active",
			catalog_id: "catalog_frontend",
			active_snapshot: {
				catalog_id: "catalog_frontend",
				active_count: 1,
				manifest_count: 1,
				diagnostics: {
					count: 2,
					codes: ["skill.config.invalid_teammate", "skill.manifest.invalid"],
					codes_truncated: false,
					sources: {
						config: 1,
						skills: 1,
						unknown: 0,
					},
					has_messages: true,
					has_paths: true,
					has_skill_names: true,
					has_teammate_ids: true,
				},
				roots: [
					{
						root_id: "project_config_1",
						source: "project_config",
						precedence: 100,
						phase: "phase2",
						project_relative_path: ".nimblings/skills",
						has_absolute_path: true,
					},
				],
			},
			entries: [
				{
					catalog_id: "catalog_frontend",
					skill_name: "frontend-review",
					root_source: "project_config",
					active: true,
					resource_hints: {
						has_scripts: false,
						has_references: false,
						has_assets: false,
						has_openai_agent_metadata: false,
						resource_count: 0,
					},
				},
			],
		});
		if (page.status !== "ok" || page.kind !== "skill_catalog") {
			throw new Error("expected ok Skill catalog page");
		}

		runtimeRefSchema.parse(page.target_ref);
		for (const ref of page.related_refs) runtimeRefSchema.parse(ref);
		for (const hint of page.read_model_hints) readModelHintSchema.parse(hint);
		for (const entry of page.entries) {
			runtimeRefSchema.parse(entry.target_ref);
			for (const hint of entry.read_model_hints)
				readModelHintSchema.parse(hint);
		}
		expect(JSON.stringify(page)).not.toContain("Visible Heading");
		expect(JSON.stringify(page)).not.toContain("roots_json");
		expect(JSON.stringify(page)).not.toContain("resource_hints_json");
		expect(JSON.stringify(page)).not.toContain("resources_json");
		expect(JSON.stringify(page)).not.toContain("/secret/skill/catalog/root");
		expect(JSON.stringify(page)).not.toContain("diagnostics_json");
		expect(JSON.stringify(page)).not.toContain(
			"secret skill catalog diagnostic body",
		);
		expect(JSON.stringify(page)).not.toContain(
			"secret skill manifest diagnostic body",
		);
		expect(JSON.stringify(page)).not.toContain("/secret/skill");
		expect(JSON.stringify(page)).not.toContain("secret-skill-name");
		expect(JSON.stringify(page)).not.toContain("secret_teammate_id");
	});

	it("returns one Skill catalog entry detail without loading Skill bodies", async () => {
		const db = await openTempSessionDb();
		const snapshot = skillCatalogSnapshotFixture({
			catalogId: "catalog_frontend",
			skillName: "frontend-review",
			description: "Use when reviewing UI implementation.",
		});
		const context = createContext(db, snapshot);
		const skillId = "project_config_1:frontend-review";

		const page = await readSkillCatalogEntryPage(context, {
			catalogId: "catalog_frontend",
			skillId,
		});

		expect(page).toMatchObject({
			status: "ok",
			kind: "skill_catalog_entry",
			session_id: "session_test",
			catalog_id: "catalog_frontend",
			skill_name: "frontend-review",
			entry: {
				skill_id: skillId,
				description: "Use when reviewing UI implementation.",
				resource_hints: {
					has_scripts: false,
					has_references: false,
					has_assets: false,
					has_openai_agent_metadata: false,
					resource_count: 0,
				},
				resources: [],
			},
		});
		if (!page || page.status !== "ok") {
			throw new Error("expected ok Skill entry page");
		}
		runtimeRefSchema.parse(page.target_ref);
		for (const ref of page.related_refs) runtimeRefSchema.parse(ref);
		for (const hint of page.read_model_hints) readModelHintSchema.parse(hint);
		expect(JSON.stringify(page)).not.toContain("Visible Heading");

		await expect(
			getSkillCatalogEntryPageRoute(context, {
				sessionId: "session_test",
				catalogId: "catalog_frontend",
				skillId: "missing_skill",
			}),
		).resolves.toMatchObject({
			http_status: 404,
			body: { status: "not_found", skill_id: "missing_skill" },
		});
	});

	it("returns one Skill resource metadata page without loading resource bodies", async () => {
		const db = await openTempSessionDb();
		const snapshot = skillCatalogSnapshotFixture({
			catalogId: "catalog_frontend",
			skillName: "frontend-review",
			description: "Use when reviewing UI implementation.",
			resources: {
				has_scripts: false,
				has_references: true,
				has_assets: false,
				has_openai_agent_metadata: false,
				entries: [
					{
						kind: "reference",
						relative_path: "references/checklist.md",
						size_bytes: 128,
					},
				],
			},
		});
		const context = createContext(db, snapshot);
		const skillId = "project_config_1:frontend-review";

		const page = await readSkillCatalogResourcePage(context, {
			catalogId: "catalog_frontend",
			skillId,
			relativePath: "references/checklist.md",
		});

		expect(page).toMatchObject({
			status: "ok",
			kind: "skill_catalog_resource",
			session_id: "session_test",
			catalog_id: "catalog_frontend",
			skill_id: skillId,
			resource: {
				kind: "reference",
				relative_path: "references/checklist.md",
				size_bytes: 128,
			},
			entry: {
				skill_id: skillId,
				resource_hints: {
					has_scripts: false,
					has_references: true,
					has_assets: false,
					has_openai_agent_metadata: false,
					resource_count: 1,
				},
				resources: [
					{
						kind: "reference",
						relative_path: "references/checklist.md",
						target_ref: {
							kind: "skill_catalog_resource",
							catalog_id: "catalog_frontend",
							skill_id: skillId,
							relative_path: "references/checklist.md",
						},
						read_model_hints: [
							{
								kind: "skill_catalog_resource",
								catalog_id: "catalog_frontend",
								skill_id: skillId,
								relative_path: "references/checklist.md",
							},
						],
					},
				],
			},
		});
		if (!page || page.status !== "ok") {
			throw new Error("expected ok Skill resource page");
		}
		runtimeRefSchema.parse(page.target_ref);
		for (const ref of page.related_refs) runtimeRefSchema.parse(ref);
		for (const hint of page.read_model_hints) readModelHintSchema.parse(hint);
		expect(JSON.stringify(page)).not.toContain("Visible Heading");
		expect(JSON.stringify(page)).not.toContain("resources_json");
		expect(JSON.stringify(page)).not.toContain("resource_hints_json");

		const entryPage = await readSkillCatalogEntryPage(context, {
			catalogId: "catalog_frontend",
			skillId,
		});
		expect(entryPage).toMatchObject({
			status: "ok",
			kind: "skill_catalog_entry",
			related_refs: expect.arrayContaining([
				expect.objectContaining({
					kind: "skill_catalog_resource",
					catalog_id: "catalog_frontend",
					skill_id: skillId,
					relative_path: "references/checklist.md",
				}),
			]),
			read_model_hints: expect.arrayContaining([
				expect.objectContaining({
					kind: "skill_catalog_resource",
					catalog_id: "catalog_frontend",
					skill_id: skillId,
					relative_path: "references/checklist.md",
				}),
			]),
		});

		await expect(
			getSkillCatalogResourcePageRoute(context, {
				sessionId: "session_test",
				catalogId: "catalog_frontend",
				skillId,
				relativePath: "references/missing.md",
			}),
		).resolves.toMatchObject({
			http_status: 404,
			body: {
				status: "not_found",
				skill_id: skillId,
				relative_path: "references/missing.md",
			},
		});
	});

	it("returns an empty ok page when Skills are not configured", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);

		await expect(readSkillCatalogPage(context)).resolves.toMatchObject({
			status: "ok",
			kind: "skill_catalog",
			catalog_status: "empty",
			target_ref: { kind: "session", session_id: "session_test" },
			entries: [],
		});
	});

	it("maps route session and empty catalog state without fabricating data", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);

		await expect(
			getSkillCatalogPageRoute(context, { sessionId: "session_other" }),
		).resolves.toMatchObject({
			http_status: 404,
			body: { status: "not_found", session_id: "session_other" },
		});
		await expect(readSkillCatalogPage(context)).resolves.toMatchObject({
			status: "ok",
			catalog_status: "empty",
		});
		await expect(
			getSkillCatalogPageRoute(context, { sessionId: "session_test" }),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				catalog_status: "empty",
			},
		});
	});

	it("is exposed through the framework-free HTTP read router", async () => {
		const db = await openTempSessionDb();
		const snapshot = skillCatalogSnapshotFixture({
			catalogId: "catalog_backend",
			skillName: "database-migration",
			description: "Use when changing database schemas.",
			resources: {
				has_scripts: false,
				has_references: true,
				has_assets: false,
				has_openai_agent_metadata: false,
				entries: [
					{
						kind: "reference",
						relative_path: "references/migrations.md",
						size_bytes: 96,
					},
				],
			},
		});
		const context = createContext(db, snapshot);
		const router = createAppServerHttpReadRouter(context);

		await expect(readElementTree(context)).resolves.toMatchObject({
			status: "ok",
			nodes: [
				{
					children: expect.arrayContaining([
						expect.objectContaining({
							element_id: "skill-catalog",
							kind: "skill_catalog",
							children: [
								expect.objectContaining({
									kind: "skill_catalog_entry",
									children: [
										expect.objectContaining({
											kind: "skill_catalog_resource",
											label: "references/migrations.md",
										}),
									],
								}),
							],
						}),
					]),
				},
			],
		});
		await expect(
			readElementPage(context, "skill-catalog"),
		).resolves.toMatchObject({
			status: "ok",
			page_kind: "skill_catalog",
			body: { catalog_id: "catalog_backend" },
		});

		const response = await router.handle({
			method: "GET",
			path: `/sessions/session_test/skill-catalog/catalog_backend/entries/${encodeURIComponent("project_config_1:database-migration")}`,
		});

		expect(response.statusCode).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({
			status: "ok",
			kind: "skill_catalog_entry",
			catalog_id: "catalog_backend",
			entry: { skill_name: "database-migration" },
		});

		const resourceResponse = await router.handle({
			method: "GET",
			path: `/sessions/session_test/skill-catalog/catalog_backend/entries/${encodeURIComponent("project_config_1:database-migration")}/resources/${encodeURIComponent("references/migrations.md")}`,
		});

		expect(resourceResponse.statusCode).toBe(200);
		expect(JSON.parse(resourceResponse.body)).toMatchObject({
			status: "ok",
			kind: "skill_catalog_resource",
			catalog_id: "catalog_backend",
			resource: { relative_path: "references/migrations.md" },
		});
	});
});

function createContext(
	db: AppServerContext["db"],
	snapshot?: SkillCatalogSnapshot,
): AppServerContext {
	return {
		sessionId: "session_test",
		db,
		...(snapshot
			? { readCurrentSkillCatalogSnapshot: () => snapshot }
			: undefined),
	} as AppServerContext;
}
