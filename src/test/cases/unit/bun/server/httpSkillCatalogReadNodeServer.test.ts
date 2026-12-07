import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { skillCatalogSnapshotFixture } from "../../../../support/harnesses/storageHarness";

describe("server Node HTTP Skill catalog read adapter", () => {
	it("serves encoded Skill entry metadata without inlining Skill bodies", async () => {
		const db = await openTempSessionDb();
		const catalogId = "catalog_skill_http_entry";
		const skillName = "release-planning";
		const skillId = `project_config_1:${skillName}`;
		const skillCatalog = skillCatalogSnapshotFixture({
				catalogId,
				skillName,
				description: "Use when planning release steps.",
				resources: {
					has_scripts: false,
					has_references: true,
					has_assets: false,
					has_openai_agent_metadata: false,
					entries: [
						{
							kind: "reference",
							relative_path: "references/release-plan.md",
							size_bytes: 256,
						},
					],
				},
		});
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			readCurrentSkillCatalogSnapshot: () => skillCatalog,
		} as unknown as AppServerContext);

		try {
			const entry = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog/${catalogId}/entries/${encodeURIComponent(skillId)}`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog/${catalogId}/entries/${encodeURIComponent("project_config_1:missing-skill")}`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/skill-catalog/${catalogId}/entries/${encodeURIComponent(skillId)}`,
			);

			expect(entry.statusCode).toBe(200);
			expect(entry.body).toMatchObject({
				status: "ok",
				kind: "skill_catalog_entry",
				session_id: "session_app_server",
				catalog_id: catalogId,
				skill_name: skillName,
				entry: {
					skill_id: skillId,
					description: "Use when planning release steps.",
					resource_hints: {
						has_references: true,
						resource_count: 1,
					},
					resources: [
						{
							kind: "reference",
							relative_path: "references/release-plan.md",
							size_bytes: 256,
						},
					],
				},
			});
			const serialized = JSON.stringify(entry.body);
			expectSkillCatalogReadRedacted(serialized, db);

			expect(missing.statusCode).toBe(404);
			expect(missing.body).toMatchObject({
				status: "not_found",
				session_id: "session_app_server",
				catalog_id: catalogId,
				skill_id: "project_config_1:missing-skill",
			});
			expectSkillCatalogReadRedacted(JSON.stringify(missing.body), db);

			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				catalog_id: catalogId,
				skill_id: skillId,
			});
			expectSkillCatalogReadRedacted(JSON.stringify(wrongSession.body), db);
		} finally {
			await listener.close();
		}
	});

	it("serves encoded Skill resource metadata paths without inlining bodies", async () => {
		const db = await openTempSessionDb();
		const catalogId = "catalog_skill_http_resource";
		const skillName = "release-planning";
		const skillId = `project_config_1:${skillName}`;
		const relativePath = "references/release plan: v1% done.md";
		const skillCatalog = skillCatalogSnapshotFixture({
				catalogId,
				skillName,
				description: "Use when planning release steps.",
				resources: {
					has_scripts: false,
					has_references: true,
					has_assets: false,
					has_openai_agent_metadata: false,
					entries: [
						{
							kind: "reference",
							relative_path: relativePath,
							size_bytes: 256,
						},
					],
				},
		});
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			readCurrentSkillCatalogSnapshot: () => skillCatalog,
		} as unknown as AppServerContext);

		try {
			const encoded = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog/${catalogId}/entries/${encodeURIComponent(skillId)}/resources/${encodeURIComponent(relativePath)}`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog/${catalogId}/entries/${encodeURIComponent(skillId)}/resources/${encodeURIComponent("references/missing-resource.md")}`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/skill-catalog/${catalogId}/entries/${encodeURIComponent(skillId)}/resources/${encodeURIComponent(relativePath)}`,
			);

			expect(encoded.statusCode).toBe(200);
			expect(encoded.body).toMatchObject({
				status: "ok",
				kind: "skill_catalog_resource",
				session_id: "session_app_server",
				catalog_id: catalogId,
				skill_id: skillId,
				resource: {
					kind: "reference",
					relative_path: relativePath,
					size_bytes: 256,
				},
			});
			const serialized = JSON.stringify(encoded.body);
			expectSkillCatalogReadRedacted(serialized, db);

			expect(missing.statusCode).toBe(404);
			expect(missing.body).toMatchObject({
				status: "not_found",
				session_id: "session_app_server",
				catalog_id: catalogId,
				skill_id: skillId,
				relative_path: "references/missing-resource.md",
			});
			expectSkillCatalogReadRedacted(JSON.stringify(missing.body), db);

			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				catalog_id: catalogId,
				skill_id: skillId,
				relative_path: relativePath,
			});
			expectSkillCatalogReadRedacted(JSON.stringify(wrongSession.body), db);

			const multipart = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog/${catalogId}/entries/${encodeURIComponent(skillId)}/resources/references/${encodeURIComponent("release plan: v1% done.md")}`,
			);

			expect(multipart.statusCode).toBe(404);
			expect(multipart.body).toMatchObject({
				status: "not_found",
				code: "route_not_found",
			});
			expectSkillCatalogReadRedacted(JSON.stringify(multipart.body), db);
		} finally {
			await listener.close();
		}
	});
});

function expectSkillCatalogReadRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"Visible Heading",
		"body_preview",
		"skill_md_path",
		"skill_dir",
		"/workspace/project",
		'"project_root"',
		'"config_path"',
		'"absolute_path"',
		"resources_json",
		"resource_hints_json",
		"active_skills",
		"all_manifests",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}
