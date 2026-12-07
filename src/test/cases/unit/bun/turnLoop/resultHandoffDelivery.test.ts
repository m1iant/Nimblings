import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	completeAgentChildRound,
	completeModelCall,
	createActorConversation,
	ensureCaptainActorConversation,
	spawnAgentChild,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("normalized Agent handoff fencing", () => {
	it("rejects a duplicate child-round completion without another Conversation Item", async () => {
		const db = await openTempSessionDb();
		const at = "2026-09-02T03:30:00.000Z";
		ensureCaptainActorConversation(db, {
			actor_id: "parent",
			conversation_id: "parent_conversation",
			created_at: at,
		});
		createActorConversation(db, {
			actor_id: "child",
			actor_kind: "nimbling",
			parent_actor_id: "parent",
			conversation_id: "child_conversation",
			created_at: at,
		});
		expect(
			submitCommand(db, {
				client_command_id: "client",
				command_type: "captain.send_message",
				conversation_id: "parent_conversation",
				input: { text: "delegate" },
				server_ids: { command_id: "command", input_item_id: "input" },
				now: at,
			}),
		).toMatchObject({ kind: "accepted" });
		applyQueuedCommand(db, "command", { turn_id: "parent_turn" }, at);
		startTurn(db, "parent_turn", at);
		startModelCall(db, {
			model_call_id: "model",
			turn_id: "parent_turn",
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at,
		});
		completeModelCall(db, {
			model_call_id: "model",
			responses: [
				{
					item_id: "call",
					item_kind: "tool_call",
					json_body: { child_actor_id: "child" },
				},
			],
			terminal_at: at,
		});
		startToolInvocation(db, {
			tool_invocation_id: "spawn",
			tool_id: "tool:agent.spawn",
			source: { model_call_id: "model", tool_call_item_id: "call" },
			created_at: at,
		});
		spawnAgentChild(db, {
			agent_spawn_id: "spawn",
			child_actor_id: "child",
			input: { task: "work" },
			child_turn_id: "child_turn",
			created_at: at,
		});
		startTurn(db, "child_turn", at);
		completeAgentChildRound(db, {
			agent_spawn_id: "spawn",
			child_turn_id: "child_turn",
			result: { answer: "done" },
			result_item_id: "result",
			terminal_at: at,
		});
		const before = db.sqlite
			.prepare("SELECT count(*) AS count FROM conversation_items")
			.get();

		expect(() =>
			completeAgentChildRound(db, {
				agent_spawn_id: "spawn",
				child_turn_id: "child_turn",
				result: { answer: "duplicate" },
				terminal_at: at,
			}),
		).toThrow("agent_round_fenced: spawn");
		expect(
			db.sqlite
				.prepare("SELECT count(*) AS count FROM conversation_items")
				.get(),
		).toEqual(before);
		expect(
			db.sqlite
				.prepare(
					"SELECT item_kind, conversation_id FROM conversation_items WHERE item_id='result'",
				)
				.get(),
		).toEqual({
			item_kind: "tool_result",
			conversation_id: "parent_conversation",
		});
	});
});
