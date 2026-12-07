import { describe, expect, it } from "vitest";
import {
	applyQueuedCommand,
	completeModelCall,
	completeTurnWithAssistantOutput,
	ensureCaptainActorConversation,
	startModelCall,
	startTurn,
	submitCommand,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import type { TurnTerminalDiagnostics } from "../../../../../storage/conversations/turnTerminalDiagnostics";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const diagnostics: TurnTerminalDiagnostics = {
	code: "captain_tool_limit",
	message:
		"The configured tool limit was reached before this batch could execute.",
	details: { used: 24, requested: 8, limit: 30, batch_executed: false },
};

async function captainTurn() {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db);
	expect(
		submitCommand(db, {
			client_command_id: "diagnostic_command",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "Continue the work" },
			server_ids: { command_id: "command", input_item_id: "input" },
		}),
	).toMatchObject({ kind: "accepted" });
	expect(applyQueuedCommand(db, "command", { turn_id: "turn" })).toMatchObject({
		status: "applied",
	});
	startTurn(db, "turn");
	return db;
}

function terminalPayloads(db: SessionDbHandle) {
	return (
		db.sqlite
			.prepare(
				"SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id='turn' ORDER BY event_seq",
			)
			.all() as { payload_json: string }[]
	).map((row) => JSON.parse(row.payload_json));
}

function snapshot(db: SessionDbHandle) {
	return {
		turn: db.sqlite
			.prepare("SELECT status, terminal_at FROM turns WHERE turn_id='turn'")
			.get(),
		items: db.sqlite
			.prepare(
				"SELECT item_id, text_body FROM conversation_items ORDER BY item_ordinal",
			)
			.all(),
		events: db.sqlite.prepare("SELECT COUNT(*) AS count FROM events").get(),
	};
}

describe("durable failed Turn diagnostics", () => {
	it("preserves an empty Error message without blocking failed settlement", async () => {
		const db = await captainTurn();
		const emptyMessage = { code: "captain_execution_error", message: new Error("").message };
		completeTurnWithAssistantOutput(db, { turn_id: "turn", status: "failed", diagnostics: emptyMessage });
		expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='turn'").get()).toEqual({ status: "failed" });
		expect(terminalPayloads(db)).toEqual([{ status: "failed", diagnostics: { code: "captain_execution_error", message: "" } }]);
	});

	it("persists the actual failure after a successful ModelCall without duplicating its assistant response and survives reopen", async () => {
		let db = await captainTurn();
		startModelCall(db, {
			model_call_id: "model",
			turn_id: "turn",
			provider_id: "fixture",
			model_id: "fixture",
		});
		completeModelCall(db, {
			model_call_id: "model",
			responses: [
				{
					item_id: "answer",
					item_kind: "assistant_output",
					text_body: "Preparing the next steps.",
				},
			],
		});
		expect(
			completeTurnWithAssistantOutput(db, {
				turn_id: "turn",
				status: "failed",
				diagnostics,
				assistant: {
					conversation_id: "conversation_captain",
					model_call_id: "model",
					text: "Preparing the next steps.",
				},
			}),
		).toEqual({ assistant_item_id: "answer" });
		expect(terminalPayloads(db)).toEqual([{ status: "failed", diagnostics }]);
		expect(
			db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='turn'").get(),
		).toEqual({ status: "failed" });
		expect(
			db.sqlite
				.prepare(
					"SELECT operation_status, outcome FROM operations WHERE operation_id='model'",
				)
				.get(),
		).toEqual({ operation_status: "finished", outcome: "success" });
		expect(
			db.sqlite
				.prepare(
					"SELECT item_id FROM conversation_items WHERE producer_turn_id='turn'",
				)
				.all(),
		).toEqual([{ item_id: "answer" }]);
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM tool_invocations").get(),
		).toEqual({ count: 0 });
		db = await reopenTempSessionDb(db);
		expect(terminalPayloads(db)).toEqual([{ status: "failed", diagnostics }]);
		const before = snapshot(db);
		expect(() =>
			completeTurnWithAssistantOutput(db, {
				turn_id: "turn",
				status: "failed",
				diagnostics: { code: "replacement", message: "Cannot rewrite" },
			}),
		).toThrow("turn_terminal_fenced");
		expect(snapshot(db)).toEqual(before);
		expect(terminalPayloads(db)).toEqual([{ status: "failed", diagnostics }]);
	});

	it("rejects diagnostics for completed, cancelled and interrupted Turns without changing state, items or events", async () => {
		const db = await captainTurn();
		const before = snapshot(db);
		expect(() =>
			completeTurnWithAssistantOutput(db, {
				turn_id: "turn",
				status: "completed",
				diagnostics,
				assistant: {
					item_id: "unaccepted",
					conversation_id: "conversation_captain",
					text: "Must not persist",
				},
			}),
		).toThrow("require failed status");
		for (const status of ["cancelled", "interrupted"] as const) {
			expect(() =>
				terminalizeTurn(db, { turn_id: "turn", status, diagnostics }),
			).toThrow("require failed status");
		}
		expect(snapshot(db)).toEqual(before);
		expect(terminalPayloads(db)).toEqual([]);
		terminalizeTurn(db, { turn_id: "turn", status: "completed" });
		expect(terminalPayloads(db)).toEqual([{ status: "completed" }]);
	});

	it("retains the unsettled-operation closure fence and rolls back assistant output and diagnostics together", async () => {
		const db = await captainTurn();
		startModelCall(db, {
			model_call_id: "pending",
			turn_id: "turn",
			provider_id: "fixture",
			model_id: "fixture",
		});
		const before = snapshot(db);
		expect(() =>
			completeTurnWithAssistantOutput(db, {
				turn_id: "turn",
				status: "failed",
				diagnostics,
				assistant: {
					item_id: "unsettled_output",
					conversation_id: "conversation_captain",
					text: "Must roll back",
				},
			}),
		).toThrow("turn_closure_unsettled");
		expect(snapshot(db)).toEqual(before);
		expect(terminalPayloads(db)).toEqual([]);
		completeModelCall(db, {
			model_call_id: "pending",
			responses: [{ item_kind: "assistant_output", text_body: "Settled response" }],
		});
		completeTurnWithAssistantOutput(db, {
			turn_id: "turn",
			status: "failed",
			diagnostics,
		});
		expect(terminalPayloads(db)).toEqual([{ status: "failed", diagnostics }]);
	});
});
