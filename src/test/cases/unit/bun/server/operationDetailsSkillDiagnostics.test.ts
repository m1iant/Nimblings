import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	getOperationDetailRoute,
	readOperationDetail,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendNativeDirectToolEvent } from "../../../../support/fixtures/server/nativeToolInvocationFixtures.support";

const MISSING_HASH = "c".repeat(64);
const SKILL_HASH = "d".repeat(64);
const RESOURCE_HASH = "e".repeat(64);
const SKILL_REVISION_ID = `skill_revision_${SKILL_HASH}`;
const RESOURCE_REVISION_ID = `skill_resource_revision_${RESOURCE_HASH}`;

describe("server Skill ToolDetail diagnostics", () => {
	it("surfaces failed Skill tool diagnostics without requiring raw error parsing", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_skill_missing_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-20T01:01:00.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_missing",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_missing",
				operation_id: "tool_invocation_app_skill_missing",
				tool_kind: "skill_loader",
				tool_id: "tool:skill.load",
				invocation_surface: "ai_node_tool_call",
				input: {
					name: "missing-skill",
					expected_content_hash: MISSING_HASH,
				},
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_skill_missing_failed",
			event_type: "tools.tool_invocation.failed",
			payload_schema_version: 1,
			occurred_at: "2026-05-20T01:01:01.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_missing",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_missing",
				operation_id: "tool_invocation_app_skill_missing",
				operation_status: "finished",
				outcome: "failure",
				result: {
					ok: false,
					summary: "Skill not found: missing-skill",
					structured: {
						kind: "skill.load_failed",
						code: "skill_not_found",
						message: "Skill not found: missing-skill",
						path: ".nimblings/skills/missing-skill/SKILL.md",
						skill_name: "missing-skill",
					},
					error: {
						code: "skill_not_found",
						message: "Skill not found: missing-skill",
						retryable: false,
					},
				},
				error: {
					code: "skill_not_found",
					message: "Skill not found: missing-skill",
					retryable: false,
				},
			},
		});

		const loadDetail = await readOperationDetail(
			context,
			"tool_invocation_app_skill_missing",
		);

		expect(loadDetail).toMatchObject({
			status: "ok",
			detail_kind: "tool",
			view: {
				kind: "tool",
				tool_invocation_id: "tool_invocation_app_skill_missing",
				tool_id: "tool:skill.load",
				renderer_hint: "skill",
				outcome: "failure",
					skill: {
						skill_action: "load",
						skill_name: "missing-skill",
						expected_content_hash: MISSING_HASH,
					error_code: "skill_not_found",
					error_message: "Skill not found: missing-skill",
					retryable: false,
				},
			},
		});

		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_skill_resource_missing_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-20T01:01:02.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_resource_missing",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_resource_missing",
				operation_id: "tool_invocation_app_skill_resource_missing",
				tool_kind: "skill_loader",
				tool_id: "tool:skill.resource.read",
				invocation_surface: "ai_node_tool_call",
				input: {
					name: "frontend-review",
					relative_path: "references/missing.md",
				},
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_skill_resource_missing_failed",
			event_type: "tools.tool_invocation.failed",
			payload_schema_version: 1,
			occurred_at: "2026-05-20T01:01:03.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_resource_missing",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_resource_missing",
				operation_id: "tool_invocation_app_skill_resource_missing",
				operation_status: "finished",
				outcome: "failure",
				result: {
					ok: false,
					summary: "Skill resource is missing from disk: references/missing.md",
					structured: {
						kind: "skill.resource_read_failed",
						code: "skill_resource_missing",
						message:
							"Skill resource is missing from disk: references/missing.md",
						path: "references/missing.md",
						skill_name: "frontend-review",
					},
					error: {
						code: "skill_resource_missing",
						message:
							"Skill resource is missing from disk: references/missing.md",
						retryable: false,
					},
				},
				error: {
					code: "skill_resource_missing",
					message: "Skill resource is missing from disk: references/missing.md",
					retryable: false,
				},
			},
		});

		await expect(
			getOperationDetailRoute(context, {
				sessionId: "session_app_server",
				operationId: "tool_invocation_app_skill_resource_missing",
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				detail_kind: "tool",
				view: {
					kind: "tool",
					tool_invocation_id: "tool_invocation_app_skill_resource_missing",
					tool_id: "tool:skill.resource.read",
					renderer_hint: "skill",
					outcome: "failure",
						skill: {
							skill_action: "resource_read",
							skill_name: "frontend-review",
							error_code: "skill_resource_missing",
						error_message:
							"Skill resource is missing from disk: references/missing.md",
						retryable: false,
					},
				},
			},
		});
	});

	it("reads successful Skill details only from durable Tool facts", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_skill_load_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-20T02:01:00.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_load",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_load",
				operation_id: "tool_invocation_app_skill_load",
				tool_kind: "skill_loader",
				tool_id: "tool:skill.load",
				invocation_surface: "ai_node_tool_call",
				input: {
					name: "frontend-review",
					expected_content_hash: SKILL_HASH,
				},
				provenance: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
					turn_id: "turn_captain",
					flow_run_id: "flow_run_skill",
					node_run_id: "node_run_skill",
					graph_version_id: "graph_version_skill",
					graph_node_id: "node_skill",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_skill_load_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-20T02:01:01.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_load",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_load",
				operation_id: "tool_invocation_app_skill_load",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Loaded Skill frontend-review.",
					structured: {
						kind: "skill.loaded",
						skill_revision_id: SKILL_REVISION_ID,
						name: "frontend-review",
						content_hash: SKILL_HASH,
						description: "Use when reviewing UI implementation.",
						frontmatter: {
							name: "frontend-review",
							description: "Use when reviewing UI implementation.",
							secret: "secret projected skill frontmatter body",
						},
						resources: {
							entries: [],
							secret: "secret projected skill resources body",
						},
					},
				},
			},
		});

		await expect(
			readOperationDetail(context, "tool_invocation_app_skill_load"),
		).resolves.toMatchObject({
			status: "ok",
			detail_kind: "tool",
			view: {
				kind: "tool",
				tool_id: "tool:skill.load",
				renderer_hint: "skill",
					skill: {
						skill_action: "load",
						skill_name: "frontend-review",
						expected_content_hash: SKILL_HASH,
						content_hash: SKILL_HASH,
						skill_revision_id: SKILL_REVISION_ID,
				},
			},
		});
		const serializedSkillLoad = JSON.stringify(
			await readOperationDetail(context, "tool_invocation_app_skill_load"),
		);
		expect(serializedSkillLoad).not.toContain("frontmatter_json");
		expect(serializedSkillLoad).not.toContain("resources_json");
		expect(serializedSkillLoad).toContain(
			"secret projected skill frontmatter body",
		);
		expect(serializedSkillLoad).toContain(
			"secret projected skill resources body",
		);
		const loadedDetail = await readOperationDetail(
			context,
			"tool_invocation_app_skill_load",
		);
		expect(loadedDetail).not.toHaveProperty("view.skill.description");
		expect(loadedDetail).not.toHaveProperty("view.skill.frontmatter");
		expect(loadedDetail).not.toHaveProperty("view.skill.resources");

		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_skill_resource_read_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-20T02:01:02.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_resource_read",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_resource_read",
				operation_id: "tool_invocation_app_skill_resource_read",
				tool_kind: "skill_loader",
				tool_id: "tool:skill.resource.read",
				invocation_surface: "ai_node_tool_call",
				input: {
					name: "frontend-review",
					relative_path: "references/checklist.md",
				},
				provenance: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
					turn_id: "turn_captain",
					flow_run_id: "flow_run_skill",
					node_run_id: "node_run_skill",
					graph_version_id: "graph_version_skill",
					graph_node_id: "node_skill",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_skill_resource_read_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-20T02:01:03.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_resource_read",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_resource_read",
				operation_id: "tool_invocation_app_skill_resource_read",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Read Skill resource references/checklist.md.",
					structured: {
						kind: "skill.resource_read",
						skill_resource_revision_id: RESOURCE_REVISION_ID,
						skill_revision_id: SKILL_REVISION_ID,
						skill_name: "frontend-review",
						resource_kind: "reference",
						relative_path: "references/checklist.md",
						content_hash: RESOURCE_HASH,
						size_bytes: 18,
						mime: "text/markdown",
						preview: "Checklist preview.",
						truncated: false,
					},
				},
			},
		});

		await expect(
			getOperationDetailRoute(context, {
				sessionId: "session_app_server",
				operationId: "tool_invocation_app_skill_resource_read",
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				detail_kind: "tool",
				view: {
					kind: "tool",
					tool_id: "tool:skill.resource.read",
					renderer_hint: "skill",
						skill: {
							skill_action: "resource_read",
							skill_name: "frontend-review",
							content_hash: RESOURCE_HASH,
							skill_revision_id: SKILL_REVISION_ID,
							skill_resource_revision_id: RESOURCE_REVISION_ID,
							resource_kind: "reference",
							size_bytes: 18,
							mime: "text/markdown",
						},
				},
			},
		});
		const resourceDetail = await readOperationDetail(
			context,
			"tool_invocation_app_skill_resource_read",
		);
		expect(resourceDetail).not.toHaveProperty("view.skill.relative_path");
		expect(resourceDetail).not.toHaveProperty("view.skill.preview");
	});
});
