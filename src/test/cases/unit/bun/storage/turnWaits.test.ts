import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	completeModelCall,
	ensureCaptainActorConversation,
	readConversationTurnTranscript,
	startInputRequest,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import type { SessionDbHandle } from "../../../../../storage";
import {
	completeTestModelToolInvocation,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const at = (second: number) =>
	`2026-09-02T04:00:${String(second).padStart(2, "0")}.000Z`;

describe("Fresh Conversation dependency derivation", () => {
	it("derives waiting_input from the concrete InputRequest owner", async () => {
		const db = await runningCaptainTurn("input");
		startInputRequest(db, {
			tool_invocation_id: "input_request",
			direct: {
				turn_id: "input_turn",
				input: { prompt: "Please provide the missing value." },
			},
			created_at: at(4),
		});

		expect(
			await readConversationTurnTranscript(
				db,
				"input_conversation",
				"input_turn",
			),
		).toMatchObject({
			turn: { status: "waiting_input" },
			dependencies: [
				{
					kind: "input_request",
					input_request_id: "input_request",
					tool_invocation_id: "input_request",
					status: "pending",
				},
			],
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='table' AND name='turn_waits'",
				)
				.get(),
		).toBeNull();
	});

	it("derives waiting_tool and its settled result from the Tool Operation", async () => {
		const db = await runningCaptainTurn("tool");
		startModelCall(db, {
			model_call_id: "tool_model",
			turn_id: "tool_turn",
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(4),
		});
		completeModelCall(db, {
			model_call_id: "tool_model",
			responses: [
				{
					item_id: "tool_call",
					item_kind: "tool_call",
					json_body: { path: "safe.txt" },
				},
			],
			terminal_at: at(5),
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_operation",
			tool_id: "tool:test",
			source: {
				model_call_id: "tool_model",
				tool_call_item_id: "tool_call",
			},
			created_at: at(6),
		});

		expect(
			await readConversationTurnTranscript(
				db,
				"tool_conversation",
				"tool_turn",
			),
		).toMatchObject({
			turn: { status: "waiting_tool" },
			dependencies: [
				{
					kind: "tool_operation",
					tool_invocation_id: "tool_operation",
					tool_id: "tool:test",
					operation_status: "starting",
				},
			],
		});
		db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "tool_operation", at(7)),
		);
		completeTestModelToolInvocation(db, {
			tool_invocation_id: "tool_operation",
			outcome: "success",
			tool_result: {
				ok: true,
				summary: "Tool completed.",
				modelText: '{"ok":true}',
				structured: { ok: true },
			},
			result_item_id: "tool_result",
			terminal_at: at(8),
		});

		expect(
			await readConversationTurnTranscript(
				db,
				"tool_conversation",
				"tool_turn",
			),
		).toMatchObject({
			turn: { status: "queued" },
			produced_items: [
				{ item_id: "tool_call", item_kind: "tool_call" },
				{
					item_id: "tool_result",
					item_kind: "tool_result",
					json_body: expect.objectContaining({
						tool_invocation_id: "tool_operation",
						payload_kind: "tool_result",
						payload: expect.objectContaining({
							structured: { ok: true },
						}),
					}),
				},
			],
			dependencies: [
				{
					kind: "tool_operation",
					tool_invocation_id: "tool_operation",
					operation_status: "finished",
					outcome: "success",
				},
			],
		});
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
			integrity_check: "ok",
		});
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("reads paused directly from the Turn while retaining its concrete dependency", async () => {
		const db = await runningCaptainTurn("paused");
		startInputRequest(db, {
			tool_invocation_id: "paused_input_request",
			direct: {
				turn_id: "paused_turn",
				input: { prompt: "Resume when ready." },
			},
			created_at: at(4),
		});
		expect(
			submitCommand(db, {
				client_command_id: "pause_client",
				command_type: "turn.pause",
				conversation_id: "paused_conversation",
				turn_id: "paused_turn",
				server_ids: { command_id: "pause_command" },
				now: at(5),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });

		expect(
			await readConversationTurnTranscript(
				db,
				"paused_conversation",
				"paused_turn",
			),
		).toMatchObject({
			turn: { status: "paused" },
			dependencies: [
				{
					kind: "input_request",
					input_request_id: "paused_input_request",
					status: "pending",
				},
			],
		});
	});
});

async function runningCaptainTurn(prefix: string): Promise<SessionDbHandle> {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db, {
		actor_id: `${prefix}_actor`,
		conversation_id: `${prefix}_conversation`,
		created_at: at(1),
	});
	expect(
		submitCommand(db, {
			client_command_id: `${prefix}_client`,
			command_type: "captain.send_message",
			conversation_id: `${prefix}_conversation`,
			input: { text: "run" },
			server_ids: {
				command_id: `${prefix}_command`,
				input_item_id: `${prefix}_input`,
			},
			now: at(2),
		}),
	).toMatchObject({ kind: "accepted" });
	applyQueuedCommand(
		db,
		`${prefix}_command`,
		{ turn_id: `${prefix}_turn` },
		at(2),
	);
	startTurn(db, `${prefix}_turn`, at(3));
	return db;
}
