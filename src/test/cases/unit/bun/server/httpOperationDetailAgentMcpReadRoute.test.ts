import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	handleAppServerHttpReadRequest,
} from "../../../../../server";
import {
	completeAgentChildRound,
	createActorConversation,
	spawnAgentChild,
	startTurn,
} from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendNativeAgentInvocationStarted } from "../../../../support/fixtures/server/agentOperationDetailFixtures.support";
import { appendNativeDirectToolEvent } from "../../../../support/fixtures/server/nativeToolInvocationFixtures.support";

describe("server Node HTTP Agent/MCP OperationDetail read route", () => {
	it("serves normalized AgentSpawn and ordinary MCP Tool details without raw leakage", async () => {
		const db = await openTempSessionDb();
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const agentInvocationId = "tool_invocation_http_agent_spawn";
		await appendNativeAgentInvocationStarted(db, {
			tool_invocation_id: agentInvocationId,
			operation_id: agentInvocationId,
			arguments_json: {
				prompt: "HTTP_AGENT_PROMPT_SECRET",
				requested_kind: "nimbling",
				target_context: {
					issue: "HTTP_AGENT_TARGET_CONTEXT_SECRET",
				},
				requested_ability_policy: {
					id: "HTTP_AGENT_POLICY_SECRET",
					agents: { spawn: "deny" },
				},
			},
			occurred_at: "2026-05-23T14:00:00.000Z",
			provenance: {
				actor_id: "actor_captain",
				conversation_id: "conversation_http_agent_parent",
				turn_id: "turn_http_agent_parent",
			},
		});
		createActorConversation(db, {
			actor_id: "actor_http_child",
			actor_kind: "nimbling",
			parent_actor_id: "actor_captain",
			conversation_id: "conversation_http_child",
			created_at: "2026-05-23T14:00:00.500Z",
		});
		expect(
			spawnAgentChild(db, {
				agent_spawn_id: agentInvocationId,
				child_actor_id: "actor_http_child",
				child_turn_id: "turn_http_agent_child",
				child_input_item_id: "item_http_agent_child_input",
				input: {
					kind: "agent.spawn_input",
					text: "HTTP_AGENT_PROMPT_SECRET",
				},
				created_at: "2026-05-23T14:00:00.500Z",
			}),
		).toEqual({ kind: "spawned", child_turn_id: "turn_http_agent_child" });
		startTurn(db, "turn_http_agent_child", "2026-05-23T14:00:00.750Z");
		completeAgentChildRound(db, {
			agent_spawn_id: agentInvocationId,
			child_turn_id: "turn_http_agent_child",
			result: {
				ok: true,
				summary: "Spawned nimbling agent actor_http_child.",
			},
			terminal_at: "2026-05-23T14:00:01.000Z",
		});

		const mcpInvocationId = "tool_invocation_http_mcp_failure";
		appendNativeDirectToolEvent(db, {
			event_type: "tools.tool_invocation.started",
			occurred_at: "2026-05-23T14:01:00.000Z",
			actor_id: "actor_http_child",
			conversation_id: "conversation_http_child",
			turn_id: "turn_http_mcp",
			operation_id: mcpInvocationId,
			payload: {
				tool_invocation_id: mcpInvocationId,
				operation_id: mcpInvocationId,
				tool_kind: "mcp",
				tool_id: "mcp:github.issues.search",
				invocation_surface: "test",
				input: { q: "database refactor" },
				provenance: {
					actor_id: "actor_http_child",
					conversation_id: "conversation_http_child",
					turn_id: "turn_http_mcp",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_type: "tools.tool_invocation.failed",
			occurred_at: "2026-05-23T14:01:01.000Z",
			actor_id: "actor_http_child",
			conversation_id: "conversation_http_child",
			turn_id: "turn_http_mcp",
			operation_id: mcpInvocationId,
			payload: {
				tool_invocation_id: mcpInvocationId,
				operation_id: mcpInvocationId,
				operation_status: "finished",
				outcome: "failure",
				result: {
					ok: false,
					summary: "MCP discovery failed.",
					error: {
						code: "mcp_discovery_failed",
						message: "MCP discovery failed.",
						retryable: false,
					},
				},
				error: {
					code: "mcp_discovery_failed",
					message: "MCP discovery failed.",
					retryable: false,
				},
			},
		});

		const agent = await requestJson(
			context,
			`/sessions/session_app_server/operations/${agentInvocationId}`,
		);
		const mcp = await requestJson(
			context,
			`/sessions/session_app_server/operations/${mcpInvocationId}`,
		);
		const missing = await requestJson(
			context,
			"/sessions/session_app_server/operations/operation_http_agent_mcp_missing",
		);
		const wrongSession = await requestJson(
			context,
			`/sessions/session_other/operations/${agentInvocationId}`,
		);

		expect(agent.statusCode).toBe(200);
		expect(agent.body).toMatchObject({
			status: "ok",
			detail_kind: "agent",
			view: {
				kind: "agent",
				tool_invocation_id: agentInvocationId,
				tool_id: "tool:agent.spawn",
				has_prompt: true,
				prompt_chars: "HTTP_AGENT_PROMPT_SECRET".length,
				requested_kind: "nimbling",
				target_context: {
					json_kind: "object",
					key_count: 1,
					keys: ["issue"],
					has_string_values: true,
				},
				requested_ability_policy: {
					json_kind: "object",
					keys: ["agents", "id"],
					has_nested_values: true,
					has_string_values: true,
				},
				result_ok: true,
				spawn_state: "created",
				parent_actor_id: "actor_captain",
				parent_conversation_id: "conversation_http_agent_parent",
				parent_turn_id: "turn_http_agent_parent",
				child_actor_id: "actor_http_child",
				child_actor_kind: "nimbling",
				child_conversation_id: "conversation_http_child",
				child_turn_id: "turn_http_agent_child",
				child_turn_status: "completed",
			},
		});
		expect(mcp.statusCode).toBe(200);
		expect(mcp.body).toMatchObject({
			status: "ok",
			detail_kind: "tool",
			view: {
				kind: "tool",
				tool_invocation_id: mcpInvocationId,
				tool_id: "mcp:github.issues.search",
				renderer_hint: "mcp",
				outcome: "failure",
				mcp: {
					server_id: "github",
					tool_name: "issues.search",
					error_code: "mcp_discovery_failed",
					error_message: "MCP discovery failed.",
				},
			},
		});
		const serialized = JSON.stringify(withoutParameters({ agent: agent.body, mcp: mcp.body }));
		expect(serialized).toContain("HTTP_AGENT_PROMPT_SECRET");
		expectAgentMcpDetailRedacted(serialized, db);
		// The request's other arguments are shown as written in Parameters; the prompt is the body.
		expect(agent.body).toMatchObject({ parameters: expect.arrayContaining([
			{ name: "requested_kind", value: "nimbling" },
			{ name: "target_context", value: { issue: "HTTP_AGENT_TARGET_CONTEXT_SECRET" } },
		]) });
		expect(JSON.stringify((agent.body as { parameters?: unknown }).parameters)).not.toContain("HTTP_AGENT_PROMPT_SECRET");

		expect(missing).toMatchObject({
			statusCode: 404,
			body: {
				status: "not_found",
				session_id: "session_app_server",
				operation_id: "operation_http_agent_mcp_missing",
			},
		});
		expect(JSON.stringify(missing.body)).not.toContain(
			"HTTP_AGENT_PROMPT_SECRET",
		);
		expectAgentMcpDetailRedacted(JSON.stringify(missing.body), db);

		expect(wrongSession).toMatchObject({
			statusCode: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				operation_id: agentInvocationId,
			},
		});
		expect(JSON.stringify(wrongSession.body)).not.toContain(
			"HTTP_AGENT_PROMPT_SECRET",
		);
		expectAgentMcpDetailRedacted(JSON.stringify(wrongSession.body), db);
	});
});

/**
 * The Parameters section shows the call's own arguments as written (user,
 * paths and values are not rewritten), so a path or argument value
 * may appear there; everything else in the detail must still keep it out.
 */
function withoutParameters(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value, (key, item) => (key === "parameters" ? undefined : item)));
}

function expectAgentMcpDetailRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"HTTP_AGENT_TARGET_CONTEXT_SECRET",
		"HTTP_AGENT_POLICY_SECRET",
		"agent_execution_capture",
		"effective_policy",
		"spawn_input_message_id",
		"input_json",
		"target_context_json",
		"requested_ability_policy_json",
		"payload_json",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

async function requestJson(
	context: AppServerContext,
	path: string,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await handleAppServerHttpReadRequest(context, {
		method: "GET",
		path,
	});
	return {
		statusCode: response.statusCode,
		body: JSON.parse(response.body),
	};
}
