import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { listenAppServerNodeHttpServer } from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { writeSkillFile } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createConfiguredSkillContext } from "../../../../support/fixtures/server/configuredSkillContext.support";

describe("server Node HTTP Skill catalog refresh adapter", () => {
	it("refreshes configured Skill catalog through the real Node HTTP listener and read routes", async () => {
		const db = await openTempSessionDb();
		writeSkillConfig(db.session.project_root);
		writeSkillFile(db.session.project_root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.\nsecret-skill-body-token",
		});
		const clock = createDeterministicClock({
			now: "2026-05-23T10:20:00.000Z",
			step_ms: 1,
		});
		const context = await createConfiguredSkillContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("http-skill-catalog-refresh"),
			now: () => clock.tick(),
			skillCatalogNow: () => "2026-05-23T10:20:30.000Z",
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});
		let refreshCalls = 0;
		const refreshSkillCatalog = context.refreshSkillCatalog.bind(context);
		context.refreshSkillCatalog = async () => {
			refreshCalls += 1;
			return refreshSkillCatalog();
		};
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const initialCatalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog`,
			);
			expect(initialCatalog.statusCode).toBe(200);
			expect(initialCatalog.body).toMatchObject({
				status: "ok",
				kind: "skill_catalog",
				catalog_status: "active",
				entries: [expect.objectContaining({ skill_name: "frontend-review" })],
			});

			writeSkillFile(db.session.project_root, "backend-review", {
				description: "Use when reviewing API implementation.",
				body: "# Backend Review\n\nCheck API behavior.\nrefreshed-skill-body-token",
			});
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/skill-catalog/refresh`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_skill_http_wrong_session",
						payload: {
							reason: "HTTP_SKILL_REFRESH_WRONG_REASON_SECRET",
							allow_while_active_flow_runs:
								"HTTP_SKILL_REFRESH_WRONG_ALLOW_SECRET",
							requested_by: {
								actor_id: "HTTP_SKILL_REFRESH_WRONG_ACTOR_SECRET",
								conversation_id: "conversation_skill_http_wrong_session",
								turn_id: "turn_skill_http_wrong_session",
							},
						},
					}),
				},
			);

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});
			expect(refreshCalls).toBe(0);
			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain("HTTP_SKILL_REFRESH_WRONG");
			expect(wrongSessionSerialized).not.toContain("invalid_reason");
			expect(wrongSessionSerialized).not.toContain(
				"invalid_allow_while_active_flow_runs",
			);
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);

			const refreshed = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog/refresh`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_skill_http_refresh",
						payload: {
							reason: "config_reload",
							allow_while_active_flow_runs: true,
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_skill_http_refresh",
								turn_id: "turn_skill_http_refresh",
							},
						},
					}),
				},
			);
			const idempotentRetry = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog/refresh`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_skill_http_refresh",
						payload: {
							reason: "config_reload",
							allow_while_active_flow_runs: true,
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_skill_http_refresh",
								turn_id: "turn_skill_http_refresh",
							},
						},
					}),
				},
			);
			const commandConflict = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog/refresh`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_skill_http_refresh",
						payload: {
							reason: "refresh",
							allow_while_active_flow_runs: true,
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_skill_http_refresh",
								turn_id: "turn_skill_http_refresh_conflict",
							},
						},
					}),
				},
			);

			expect(refreshed.statusCode).toBe(200);
			expect(refreshCalls).toBe(3);
			expect(refreshed.body).toMatchObject({
				status: "completed",
				command_id: "client_command_skill_http_refresh",
				command_type: "skills.catalog.refresh",
				result_ref: {
					kind: "skill_catalog",
					session_id: "session_app_server",
					catalog_id: expect.any(String),
				},
				read_model_hint: {
					kind: "skill_catalog_page",
					session_id: "session_app_server",
					catalog_id: expect.any(String),
				},
			});
			expect(idempotentRetry).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: "client_command_skill_http_refresh",
					command_type: "skills.catalog.refresh",
					result_ref: {
						kind: "skill_catalog",
						session_id: "session_app_server",
						catalog_id: expect.any(String),
					},
					read_model_hint: {
						kind: "skill_catalog_page",
						session_id: "session_app_server",
						catalog_id: expect.any(String),
					},
				},
			});
			expect(commandConflict).toMatchObject({
				statusCode: 200,
				body: {
					status: "completed",
					command_id: "client_command_skill_http_refresh",
					command_type: "skills.catalog.refresh",
					result_ref: {
						kind: "skill_catalog",
						session_id: "session_app_server",
						catalog_id: expect.any(String),
					},
				},
			});
			expect(refreshCalls).toBe(3);

			const refreshedCatalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/skill-catalog`,
			);
			expect(refreshedCatalog.statusCode).toBe(200);
			expect(refreshedCatalog.body).toMatchObject({
				status: "ok",
				kind: "skill_catalog",
				catalog_status: "active",
				active_snapshot: {
					active_count: 2,
				},
				entries: expect.arrayContaining([
					expect.objectContaining({ skill_name: "frontend-review" }),
					expect.objectContaining({ skill_name: "backend-review" }),
				]),
			});
			const refreshedBody = refreshedCatalog.body as SkillCatalogBody;
			expect(refreshedBody.catalog_id).toBe(
				(commandConflict.body as SkillRefreshCommandBody).result_ref?.catalog_id,
			);
			expect(hasSkill(refreshedBody.entries, "backend-review")).toBe(true);
			expect(context.toolRuntimeManifest).toMatchObject({
				capabilities: expect.arrayContaining([
					expect.objectContaining({
						capability_id: "runtime.skills.configured",
						status: "enabled",
						tool_ids: ["tool:skill.load", "tool:skill.resource.read"],
						handler_count: 2,
					}),
				]),
			});

			const serialized = JSON.stringify({
				refreshed: refreshed.body,
				idempotentRetry: idempotentRetry.body,
				commandConflict: commandConflict.body,
				catalog: refreshedCatalog.body,
			});
			expect(serialized).not.toContain("secret-skill-body-token");
			expect(serialized).not.toContain("refreshed-skill-body-token");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain("manifest_json");
			expect(serialized).not.toContain("resources_json");
			expect(serialized).not.toContain("diagnostics_json");
		} finally {
			await listener.close();
		}
	});
});

function writeSkillConfig(projectRoot: string): void {
	mkdirSync(join(projectRoot, ".nimblings"), { recursive: true });
	writeFileSync(
		join(projectRoot, ".nimblings", "project.json"),
		JSON.stringify({
			skills: {
				roots: [".nimblings/skills"],
			},
		}),
		"utf8",
	);
}

async function fetchJson(
	url: string,
	init?: RequestInit,
): Promise<{ statusCode: number; body: unknown }> {
	const response = await fetch(url, init);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function hasSkill(
	entries: readonly SkillCatalogEntryBody[],
	name: string,
): boolean {
	return entries.some((entry) => entry.skill_name === name);
}

type SkillCatalogBody = {
	catalog_id?: string;
	entries: SkillCatalogEntryBody[];
};

type SkillCatalogEntryBody = {
	skill_name: string;
};

type SkillRefreshCommandBody = {
	result_ref?: { catalog_id?: string };
};
