import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	getOperationDetailRoute,
	readOperationDetail,
} from "../../../../../server";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendNativeDirectToolEvent } from "../../../../support/fixtures/server/nativeToolInvocationFixtures.support";

const SKILL_HASH = "a".repeat(64);
const RESOURCE_HASH = "b".repeat(64);
const SKILL_REVISION_ID = `skill_revision_${SKILL_HASH}`;
const RESOURCE_REVISION_ID = `skill_resource_revision_${RESOURCE_HASH}`;

describe("server command boundary: Operation detail integration DTOs", () => {
	it("assembles Skill views from the durable Tool input and result", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);

		appendNativeDirectToolEvent(db, {
			event_type: "tools.tool_invocation.started",
			occurred_at: "2026-05-16T01:01:00.000Z",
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
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeDirectToolEvent(db, {
			event_type: "tools.tool_invocation.completed",
			occurred_at: "2026-05-16T01:01:01.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_load",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_load",
				operation_id: "tool_invocation_app_skill_load",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Loaded skill frontend-review.",
					structured: {
						kind: "skill.loaded",
						skill_revision_id: SKILL_REVISION_ID,
						name: "frontend-review",
						content_hash: SKILL_HASH,
						description: "Use when reviewing UI implementation.",
						frontmatter: {
							owner: "fixture",
							secret: "secret skill frontmatter body",
						},
						resources: {
							has_references: true,
							secret: "secret skill resources body",
						},
					},
				},
			},
		});

		appendNativeDirectToolEvent(db, {
			event_type: "tools.tool_invocation.started",
			occurred_at: "2026-05-16T01:01:02.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_resource",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_resource",
				operation_id: "tool_invocation_app_skill_resource",
				tool_kind: "skill_loader",
				tool_id: "tool:skill.resource.read",
				invocation_surface: "ai_node_tool_call",
				input: {
					name: "frontend-review",
					relative_path: "references/layout.md",
					expected_content_hash: RESOURCE_HASH,
				},
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeDirectToolEvent(db, {
			event_type: "tools.tool_invocation.completed",
			occurred_at: "2026-05-16T01:01:03.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_skill_resource",
			payload: {
				tool_invocation_id: "tool_invocation_app_skill_resource",
				operation_id: "tool_invocation_app_skill_resource",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Read skill resource frontend-review:references/layout.md.",
					structured: {
						kind: "skill.resource_read",
						skill_resource_revision_id: RESOURCE_REVISION_ID,
						skill_revision_id: SKILL_REVISION_ID,
						skill_name: "frontend-review",
						resource_kind: "reference",
						relative_path: "references/layout.md",
						content_hash: RESOURCE_HASH,
						size_bytes: 26,
						mime: "text/markdown",
						preview: "# Layout\n\nCheck alignment.",
						truncated: false,
					},
				},
			},
		});

		const loadDetail = await readOperationDetail(
			context,
			"tool_invocation_app_skill_load",
		);
		expect(loadDetail).toMatchObject({
			status: "ok",
			detail_kind: "tool",
			content_refs: [],
			evidence_refs: [],
			view: {
				kind: "tool",
				tool_invocation_id: "tool_invocation_app_skill_load",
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
		const serializedLoad = JSON.stringify(loadDetail);
		// The saved structured result is shown as recorded, fields named secret included.
		expect(serializedLoad).toContain("secret skill frontmatter body");
		expect(serializedLoad).toContain("secret skill resources body");
		expect(serializedLoad).not.toContain("projected_load");
		expect(loadDetail).not.toHaveProperty("view.skill.description");
		expect(loadDetail).not.toHaveProperty("view.skill.frontmatter");
		expect(loadDetail).not.toHaveProperty("view.skill.resources");

		await expect(
			getOperationDetailRoute(context, {
				sessionId: "session_app_server",
				operationId: "tool_invocation_app_skill_resource",
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				detail_kind: "tool",
				content_refs: [],
				evidence_refs: [],
				view: {
					kind: "tool",
					tool_id: "tool:skill.resource.read",
					renderer_hint: "skill",
					skill: {
						skill_action: "resource_read",
						skill_name: "frontend-review",
						expected_content_hash: RESOURCE_HASH,
						content_hash: RESOURCE_HASH,
						skill_revision_id: SKILL_REVISION_ID,
						skill_resource_revision_id: RESOURCE_REVISION_ID,
						resource_kind: "reference",
						size_bytes: 26,
						mime: "text/markdown",
					},
				},
			},
		});
		const resourceDetail = await readOperationDetail(
			context,
			"tool_invocation_app_skill_resource",
		);
		expect(resourceDetail).not.toHaveProperty("view.skill.relative_path");
		expect(resourceDetail).not.toHaveProperty("view.skill.preview");
	});

	it("assembles MCP metadata from an ordinary durable Tool result", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);
		appendNativeDirectToolEvent(db, {
			event_type: "tools.tool_invocation.started",
			occurred_at: "2026-05-16T01:02:00.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_mcp_tool",
			payload: {
				tool_invocation_id: "tool_invocation_app_mcp_tool",
				operation_id: "tool_invocation_app_mcp_tool",
				tool_kind: "mcp",
				tool_id: "mcp:github.issues.search",
				invocation_surface: "ai_node_tool_call",
				input: { q: "bug" },
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeDirectToolEvent(db, {
			event_type: "tools.tool_invocation.completed",
			occurred_at: "2026-05-16T01:02:01.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_mcp_tool",
			payload: {
				tool_invocation_id: "tool_invocation_app_mcp_tool",
				operation_id: "tool_invocation_app_mcp_tool",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Found 1 issue.",
					structured: {
						kind: "mcp.fixture_result",
						query: "bug",
						server_id: "github",
						tool_name: "issues.search",
					},
				},
			},
		});

		const detail = await readOperationDetail(
			context,
			"tool_invocation_app_mcp_tool",
		);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "tool",
			content_refs: [],
			evidence_refs: [],
			view: {
				kind: "tool",
				tool_invocation_id: "tool_invocation_app_mcp_tool",
				tool_id: "mcp:github.issues.search",
				renderer_hint: "mcp",
				mcp: {
					server_id: "github",
					tool_name: "issues.search",
					structured_kind: "mcp.fixture_result",
					structured_keys: ["kind", "query", "server_id", "tool_name"],
				},
			},
		});
		expect(JSON.stringify(detail)).not.toContain("detail_ref_json");
	});
});

function detailContext(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): AppServerContext {
	return {
		sessionId: "session_app_server",
		db,
		flowRunService: {
			async startGraphVersionRun() {
				throw new Error("unused");
			},
		},
	};
}
