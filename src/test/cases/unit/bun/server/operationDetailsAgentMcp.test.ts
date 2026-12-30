import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	getOperationDetailRoute,
	readOperationDetail,
	readConversationPage,
} from "../../../../../server";
import { agentExecutionConversationTab } from "../../../../../webUI/operations/agentToolPresentation";
import {
	completeModelCall,
	completeToolInvocation,
	createActorConversation,
	spawnAgentChild,
	startModelCall,
	startToolInvocation,
	startTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: Operation detail Agent and MCP DTOs", () => {
	it.each([0, 200, 1_000])("assembles Agent detail and its bounded actual prompt (%s extra lines)", async (extraLines) => {
		const prompt = `Review the normalized child Turn.${" More review detail.".repeat(extraLines)}`;
		const db = await openTempSessionDb();
		const context = detailContext(db);
		const parent = createCaptainTurn(db, "agent");
		startModelCall(db, {
			model_call_id: "model_call_app_agent_parent",
			turn_id: parent.turnId,
			provider_id: "fake",
			model_id: "deterministic",
			created_at: at(4),
		});
		const response = completeModelCall(db, {
			model_call_id: "model_call_app_agent_parent",
			responses: [
				{
					item_id: "item_app_agent_tool_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_app_agent_spawn",
						tool_id: "tool:agent.spawn",
						arguments_json: {
							prompt,
							requested_kind: "nimbling",
							target_context: { issue: "DATABASE-REFACTOR-001" },
						},
					},
				},
			],
			terminal_at: at(5),
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_agent_spawn",
			tool_id: "tool:agent.spawn",
			source: {
				model_call_id: "model_call_app_agent_parent",
				tool_call_item_id: response.item_ids[0] as string,
			},
			created_at: at(6),
		});
		createActorConversation(db, {
			actor_id: "actor_app_agent_child",
			actor_kind: "nimbling",
			parent_actor_id: parent.actorId,
			conversation_id: "conversation_app_agent_child",
			created_at: at(7),
		});
		expect(
			spawnAgentChild(db, {
				agent_spawn_id: "tool_invocation_app_agent_spawn",
				child_actor_id: "actor_app_agent_child",
				child_turn_id: "turn_app_agent_child",
				child_input_item_id: "item_app_agent_child_input",
				input: { task: "Review the normalized child Turn." },
				created_at: at(8),
			}),
		).toEqual({ kind: "spawned", child_turn_id: "turn_app_agent_child" });

		const detail = await readOperationDetail(
			context,
			"tool_invocation_app_agent_spawn",
		);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "agent",
			content_refs: [],
			evidence_refs: [],
			view: {
				kind: "agent",
				tool_invocation_id: "tool_invocation_app_agent_spawn",
				tool_id: "tool:agent.spawn",
				has_prompt: true,
				prompt_preview: { text: prompt.slice(0, 16_000), truncated: prompt.length > 16_000, omitted_chars: Math.max(0, prompt.length - 16_000), max_chars: 16_000 },
				requested_kind: "nimbling",
				spawn_state: "created",
				parent_actor_id: parent.actorId,
				parent_conversation_id: parent.conversationId,
				parent_turn_id: parent.turnId,
				child_actor_id: "actor_app_agent_child",
				child_actor_kind: "nimbling",
				child_conversation_id: "conversation_app_agent_child",
				child_turn_id: "turn_app_agent_child",
				child_model_selection: expect.objectContaining({
					scope: "nimbling",
				}),
				child_turn_status: "queued",
			},
			related_refs: expect.arrayContaining([
				{
					kind: "conversation_turn",
					session_id: "session_app_server",
					conversation_id: parent.conversationId,
					turn_id: parent.turnId,
				},
				{
					kind: "conversation_turn",
					session_id: "session_app_server",
					conversation_id: "conversation_app_agent_child",
					turn_id: "turn_app_agent_child",
				},
			]),
		});
		const serialized = JSON.stringify(detail);
		if (detail?.status !== "ok") throw new Error("Missing Agent detail");
		const tab = agentExecutionConversationTab(detail);
		expect(tab).toMatchObject({ conversationId: "conversation_app_agent_child", conversationTurnId: "turn_app_agent_child", parentConversationId: parent.conversationId, parentTurnId: parent.turnId });
		expect(await readConversationPage(context, tab?.conversationId ?? "", { transcriptScope: { kind: "turn", turnId: tab?.conversationTurnId ?? "" } }))
			.toMatchObject({ status: "ok", conversation_id: "conversation_app_agent_child", recent_turns: [{ turn_id: "turn_app_agent_child", status: "queued" }] });
		expect(serialized).not.toContain("agent_execution_capture");
		expect(serialized).not.toContain("effective_policy");
		expect(serialized).not.toContain("spawn_input_message_id");
	});

	it("presents MCP as an ordinary durable ToolInvocation", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);
		const parent = createCaptainTurn(db, "mcp");
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_mcp_search",
			tool_id: "mcp:github.issues.search",
			direct: {
				turn_id: parent.turnId,
				input: { q: "database refactor" },
			},
			created_at: at(10),
		});
		completeToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_mcp_search",
			outcome: "failure",
			error: {
				code: "mcp_rate_limited",
				message: "MCP server rate limited the request.",
				retryable: false,
			},
			terminal_at: at(11),
		});

		await expect(
			getOperationDetailRoute(context, {
				sessionId: "session_app_server",
				operationId: "tool_invocation_app_mcp_search",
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
					tool_invocation_id: "tool_invocation_app_mcp_search",
					tool_id: "mcp:github.issues.search",
					renderer_hint: "mcp",
					outcome: "failure",
					error: {
						code: "mcp_rate_limited",
						message: "MCP server rate limited the request.",
						retryable: false,
					},
					mcp: {
						server_id: "github",
						tool_name: "issues.search",
						error_code: "mcp_rate_limited",
						error_message: "MCP server rate limited the request.",
					},
				},
			},
		});
	});
});

function detailContext(db: SessionDbHandle): AppServerContext {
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

function createCaptainTurn(
	db: SessionDbHandle,
	suffix: string,
): { actorId: string; conversationId: string; turnId: string } {
	const actorId = `actor_app_${suffix}_parent`;
	const conversationId = `conversation_app_${suffix}_parent`;
	const turnId = `turn_app_${suffix}_parent`;
	createActorConversation(db, {
		actor_id: actorId,
		actor_kind: "captain",
		conversation_id: conversationId,
		created_at: at(1),
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_app_${suffix}_parent_input`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Normalized Agent/MCP fixture.",
			created_at: at(2),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: input.item_id,
			actor_id: actorId,
			created_at: at(2),
		});
	});
	startTurn(db, turnId, at(3));
	return { actorId, conversationId, turnId };
}

function at(second: number): string {
	return `2026-05-16T01:00:${String(second).padStart(2, "0")}.000Z`;
}
