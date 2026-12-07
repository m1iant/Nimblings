import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	completeAgentChildRound,
	completeModelCall,
	createActorConversation,
	ensureCaptainActorConversation,
	readConversationTranscriptPage,
	spawnAgentChild,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import { failAgentChildRound } from "../../../../../storage/agents/agentSpawnFactOwner";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { readNormalizedToolResultItemSync } from "../../../../../storage/operations/toolResultItemReader";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const at = (second: number) =>
	`2026-09-02T03:00:${String(second).padStart(2, "0")}.000Z`;

describe("Fresh Agent result handoff", () => {
	it.each([
		{
			label: "completed success",
			mode: "success" as const,
			expectedOutcome: "success",
			expectedOk: true,
			expectedCode: undefined,
			expectedRetryable: undefined,
		},
		{
			label: "settled failure",
			mode: "failure" as const,
			expectedOutcome: "failure",
			expectedOk: false,
			expectedCode: "agent_child_failed",
			expectedRetryable: true,
		},
		{
			label: "busy child rejection",
			mode: "child_busy" as const,
			expectedOutcome: "invalid",
			expectedOk: false,
			expectedCode: "agent_spawn_child_busy",
			expectedRetryable: false,
		},
		{
			label: "cross-parent rejection",
			mode: "cross_parent" as const,
			expectedOutcome: "invalid",
			expectedOk: false,
			expectedCode: "agent_spawn_cross_parent",
			expectedRetryable: false,
		},
	])(
		"round-trips the $label parent result through the normalized ToolResult codec",
		async ({
			mode,
			expectedOutcome,
			expectedOk,
			expectedCode,
			expectedRetryable,
		}) => {
			const completed = await completeAgentResultCase(mode);
			const normalized = readNormalizedToolResultItemSync(
				completed.db,
				completed.resultItemId,
			);
			expect(normalized).toMatchObject({
				tool_invocation_id: completed.toolInvocationId,
				ok: expectedOk,
				payload_kind: "tool_result",
				render_profile: "toolResult",
			});
			expect(normalized.error?.code).toBe(expectedCode);
			expect(normalized.error?.retryable).toBe(expectedRetryable);
			expect(
				completed.db.sqlite
					.prepare(
						"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
					)
					.get(completed.toolInvocationId),
			).toEqual({ operation_status: "finished", outcome: expectedOutcome });
			expect(
				completed.db.sqlite
					.prepare("PRAGMA foreign_key_check")
					.all(),
			).toEqual([]);
		},
	);

	it("publishes one normalized parent Tool result and derives the Agent dependency", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "parent",
			conversation_id: "parent_conversation",
			created_at: at(1),
		});
		createActorConversation(db, {
			actor_id: "child",
			actor_kind: "ordinary",
			parent_actor_id: "parent",
			conversation_id: "child_conversation",
			created_at: at(2),
		});

		const accepted = submitCommand(db, {
			client_command_id: "client_parent",
			command_type: "captain.send_message",
			conversation_id: "parent_conversation",
			input: { text: "Delegate this work" },
			server_ids: {
				command_id: "command_parent",
				input_item_id: "parent_input",
			},
			now: at(3),
		});
		expect(accepted).toMatchObject({ kind: "accepted" });
		expect(
			applyQueuedCommand(
				db,
				"command_parent",
				{ turn_id: "parent_turn" },
				at(4),
			),
		).toMatchObject({ status: "applied", applied_turn_id: "parent_turn" });
		startTurn(db, "parent_turn", at(5));
		startModelCall(db, {
			model_call_id: "parent_model",
			turn_id: "parent_turn",
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(6),
		});
		completeModelCall(db, {
			model_call_id: "parent_model",
			responses: [
				{
					item_id: "spawn_call",
					item_kind: "tool_call",
					json_body: { child_actor_id: "child", task: "work" },
				},
			],
			terminal_at: at(7),
		});
		startToolInvocation(db, {
			tool_invocation_id: "spawn_operation",
			tool_id: "tool:agent.spawn",
			source: {
				model_call_id: "parent_model",
				tool_call_item_id: "spawn_call",
			},
			created_at: at(8),
		});
		expect(
			spawnAgentChild(db, {
				agent_spawn_id: "spawn_operation",
				child_actor_id: "child",
				input: { task: "work" },
				child_turn_id: "child_turn",
				child_input_item_id: "child_input",
				created_at: at(9),
			}),
		).toEqual({ kind: "spawned", child_turn_id: "child_turn" });
		startTurn(db, "child_turn", at(10));

		const waiting = await readConversationTranscriptPage(
			db,
			"parent_conversation",
		);
		expect(waiting?.turns[0]).toMatchObject({
			turn: { turn_id: "parent_turn", status: "waiting_agent" },
			dependencies: [
				{
					kind: "agent_spawn",
					agent_spawn_id: "spawn_operation",
					child_turn_id: "child_turn",
					child_turn_status: "running",
					operation_status: "starting",
				},
			],
		});

		expect(
			completeAgentChildRound(db, {
				agent_spawn_id: "spawn_operation",
				child_turn_id: "child_turn",
				result: { kind: "agent.result", answer: 42 },
				result_item_id: "spawn_result",
				terminal_at: at(11),
			}),
		).toEqual({ result_item_id: "spawn_result" });

		const settled = await readConversationTranscriptPage(
			db,
			"parent_conversation",
		);
		expect(settled?.turns[0]).toMatchObject({
			turn: { turn_id: "parent_turn", status: "queued" },
			produced_items: [
				{ item_id: "spawn_call", item_kind: "tool_call" },
				{
					item_id: "spawn_result",
					item_kind: "tool_result",
					json_body: {
						tool_invocation_id: "spawn_operation",
						ok: true,
						payload_kind: "tool_result",
						payload: {
							summary: "Agent child round completed.",
							structured: { kind: "agent.result", answer: 42 },
						},
						render_profile: "toolResult",
						error: null,
					},
					producer_turn_id: "parent_turn",
					tool: {
						tool_invocation_id: "spawn_operation",
						tool_id: "tool:agent.spawn",
						operation_status: "finished",
						outcome: "success",
					},
				},
			],
		});
		expect(
			readNormalizedToolResultItemSync(db, "spawn_result"),
		).toEqual({
			tool_invocation_id: "spawn_operation",
			ok: true,
			payload_kind: "tool_result",
			payload: {
				summary: "Agent child round completed.",
				model_text_source: "summary",
				structured: { kind: "agent.result", answer: 42 },
			},
			render_profile: "toolResult",
			error: null,
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT count(*) AS count FROM conversation_items WHERE item_kind='result_handoff'",
				)
				.get(),
		).toEqual({ count: 0 });
		expect(
			db.sqlite
				.prepare(
					"SELECT count(*) AS count FROM conversation_items WHERE item_id='spawn_result'",
				)
				.get(),
		).toEqual({ count: 1 });
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
			integrity_check: "ok",
		});
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	// agent.spawn no longer starts ordinary Agents; one from an older Session
	// keeps its identity and still refuses direct chat once its delegated task returned.
	it("keeps a legacy ordinary Agent closed to direct chat after its task returned", async () => {
		const { db } = await completeAgentResultCase("success");
		expect(db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id='matrix_child'").get()).toEqual({ actor_kind: "ordinary" });
		expect(() => submitAgentDirectMessage({ db, conversationId: "matrix_child_conversation", clientCommandId: "legacy_follow_up", text: "One more", at: at(20) }))
			.toThrow(/finished its task and returned the result/);
	});
});

async function completeAgentResultCase(
	mode: "success" | "failure" | "child_busy" | "cross_parent",
): Promise<{
	db: Awaited<ReturnType<typeof openTempSessionDb>>;
	toolInvocationId: string;
	resultItemId: string;
}> {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db, {
		actor_id: "matrix_parent",
		conversation_id: "matrix_parent_conversation",
		created_at: at(1),
	});
	if (mode === "cross_parent") {
		createActorConversation(db, {
			actor_id: "matrix_foreign_parent",
			actor_kind: "ordinary",
			parent_actor_id: "matrix_parent",
			conversation_id: "matrix_foreign_parent_conversation",
			created_at: at(2),
		});
	}
	createActorConversation(db, {
		actor_id: "matrix_child",
		actor_kind: "ordinary",
		parent_actor_id:
			mode === "cross_parent" ? "matrix_foreign_parent" : "matrix_parent",
		conversation_id: "matrix_child_conversation",
		created_at: at(3),
	});
	const accepted = submitCommand(db, {
		client_command_id: "matrix_client",
		command_type: "captain.send_message",
		conversation_id: "matrix_parent_conversation",
		input: { text: "Run Agent result matrix" },
		server_ids: { command_id: "matrix_command", input_item_id: "matrix_input" },
		now: at(4),
	});
	if (accepted.kind !== "accepted") throw new Error("Matrix command rejected.");
	applyQueuedCommand(db, "matrix_command", { turn_id: "matrix_parent_turn" }, at(5));
	startTurn(db, "matrix_parent_turn", at(6));
	startModelCall(db, {
		model_call_id: "matrix_model",
		turn_id: "matrix_parent_turn",
		provider_id: "fixture",
		model_id: "deterministic",
		created_at: at(7),
	});
	const calls = mode === "child_busy" ? ["matrix_spawn_one", "matrix_spawn_two"] : ["matrix_spawn_one"];
	completeModelCall(db, {
		model_call_id: "matrix_model",
		responses: calls.map((itemId) => ({
			item_id: itemId,
			item_kind: "tool_call" as const,
			json_body: { task: itemId },
		})),
		terminal_at: at(8),
	});
	for (const [index, itemId] of calls.entries()) {
		startToolInvocation(db, {
			tool_invocation_id: `matrix_spawn_tool_${index + 1}`,
			tool_id: "tool:agent.spawn",
			source: { model_call_id: "matrix_model", tool_call_item_id: itemId },
			created_at: at(9),
		});
	}
	const first = spawnAgentChild(db, {
		agent_spawn_id: "matrix_spawn_tool_1",
		child_actor_id: "matrix_child",
		input: { task: "matrix" },
		child_turn_id: "matrix_child_turn",
		child_input_item_id: "matrix_child_input",
		created_at: at(10),
	});
	if (mode === "cross_parent") {
		if (first.kind !== "invalid") throw new Error("Expected cross-parent rejection.");
		return {
			db,
			toolInvocationId: "matrix_spawn_tool_1",
			resultItemId: first.result_item_id,
		};
	}
	if (first.kind !== "spawned") throw new Error("Expected first child round.");
	if (mode === "child_busy") {
		const second = spawnAgentChild(db, {
			agent_spawn_id: "matrix_spawn_tool_2",
			child_actor_id: "matrix_child",
			input: { task: "matrix busy" },
			child_turn_id: "matrix_busy_turn",
			child_input_item_id: "matrix_busy_input",
			created_at: at(11),
		});
		if (second.kind !== "invalid") throw new Error("Expected busy-child rejection.");
		return {
			db,
			toolInvocationId: "matrix_spawn_tool_2",
			resultItemId: second.result_item_id,
		};
	}
	startTurn(db, "matrix_child_turn", at(11));
	if (mode === "success") {
		const result = completeAgentChildRound(db, {
			agent_spawn_id: "matrix_spawn_tool_1",
			child_turn_id: "matrix_child_turn",
			result: { kind: "agent.result", text: "matrix complete" },
			result_item_id: "matrix_result",
			terminal_at: at(12),
		});
		return { db, toolInvocationId: "matrix_spawn_tool_1", resultItemId: result.result_item_id };
	}
	const result = failAgentChildRound(db, {
		agent_spawn_id: "matrix_spawn_tool_1",
		child_turn_id: "matrix_child_turn",
		error: {
			code: "agent_child_failed",
			message: "Matrix child failed.",
			retryable: true,
		},
		result_item_id: "matrix_failure",
		terminal_at: at(12),
	});
	return { db, toolInvocationId: "matrix_spawn_tool_1", resultItemId: result.result_item_id };
}
