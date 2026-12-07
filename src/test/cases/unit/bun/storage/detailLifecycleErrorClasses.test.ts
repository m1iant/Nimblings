import { describe, expect, it } from "vitest";

import {
	AcceptedMessageCommandFactError,
	completeModelCall,
	ensureCaptainActorConversation,
	OperationDetailFactError,
	readCommandDetailFactsSync,
	readOperationDetailSnapshotSync,
	startInputRequest,
	startModelCall,
	startToolInvocation,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// These cases write malformed Events straight into the events table: the only way to make
// a detail read meet a broken lifecycle. They pin the error class and code each detail entry
// reports (the page shows "stored facts are invalid" for these classes), not the message text.
describe("detail reads report malformed lifecycle Events with their own error class and code", () => {
	it.each([
		{
			name: "a second operation.starting",
			events: [["operation.starting", {}]],
		},
		{
			name: "a crashed terminal with a success outcome",
			events: [["operation.terminal", { operation_status: "crashed", outcome: "success" }]],
		},
		{
			name: "operation.running after operation.terminal",
			events: [
				["operation.terminal", { operation_status: "finished", outcome: "success" }],
				["operation.running", {}],
			],
		},
	] as const)("Operation detail at an Event coordinate: $name", async ({ events }) => {
		const db = await openTempSessionDb();
		const owner = createRunningTestTurnOwner(db, "operation_lifecycle");
		const { tool_invocation_id: operationId } = startToolInvocation(db, {
			tool_invocation_id: "operation_lifecycle_tool",
			tool_id: "tool:file.read",
			direct: { turn_id: owner.turn_id, input: { path: "a.txt" } },
			created_at: at(2),
		});
		expect(readOperationDetailSnapshotSync(db, operationId, latestEventSeq(db))).not.toBeNull();
		for (const [eventType, payload] of events) insertOperationEvent(db, operationId, eventType, payload);
		const error = thrownBy(() => readOperationDetailSnapshotSync(db, operationId, latestEventSeq(db)));
		expect(error).toBeInstanceOf(OperationDetailFactError);
		expect(error).toMatchObject({ code: "operation_lifecycle_invalid" });
	});

	it.each([
		{
			name: "a second input_request.created",
			events: [["input_request.created", {}]],
		},
		{
			name: "two terminal Events",
			events: [
				["input_request.answered", {}],
				["input_request.cancelled", {}],
			],
		},
		{
			name: "a terminal Event with a payload",
			events: [["input_request.cancelled", { reason: "unexpected" }]],
		},
	] as const)("InputRequest detail at an Event coordinate: $name", async ({ events }) => {
		const db = await openTempSessionDb();
		const owner = createRunningTestTurnOwner(db, "input_lifecycle");
		startModelCall(db, {
			model_call_id: "input_lifecycle_model",
			turn_id: owner.turn_id,
			provider_id: "fake",
			model_id: "fixed-input",
			created_at: at(2),
		});
		const response = completeModelCall(db, {
			model_call_id: "input_lifecycle_model",
			responses: [
				{
					item_id: "input_lifecycle_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_input_lifecycle",
						tool_id: "tool:user.input_request",
						arguments_json: { prompt: "Choose" },
					},
				},
			],
			terminal_at: at(3),
		});
		const { input_request_id: inputRequestId } = startInputRequest(db, {
			tool_invocation_id: "input_lifecycle_request",
			source: {
				model_call_id: "input_lifecycle_model",
				tool_call_item_id: response.item_ids[0] as string,
			},
			created_at: at(4),
		});
		expect(
			readOperationDetailSnapshotSync(db, inputRequestId, latestEventSeq(db))?.inputRequest,
		).toBeDefined();
		for (const [eventType, payload] of events) {
			insertSubjectEvent(db, "input_request", inputRequestId, eventType, payload);
		}
		const error = thrownBy(() => readOperationDetailSnapshotSync(db, inputRequestId, latestEventSeq(db)));
		expect(error).toBeInstanceOf(OperationDetailFactError);
		expect(error).toMatchObject({ code: "operation_input_request_invalid" });
	});

	it.each([
		{
			name: "a second command.accepted",
			events: [["command.accepted", { command_type: "captain.send_message" }]],
		},
		{
			name: "a non-empty command.cancelled payload",
			events: [["command.cancelled", { reason: "unexpected" }]],
		},
		{
			name: "a command.failed without a failure code",
			events: [["command.failed", { command_type: "captain.send_message", failure_code: "" }]],
		},
	] as const)("Command detail: $name", async ({ events }) => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "command_lifecycle_actor",
			conversation_id: "command_lifecycle_conversation",
			created_at: at(1),
		});
		submitCommand(db, {
			client_command_id: "command_lifecycle_client",
			command_type: "captain.send_message",
			conversation_id: "command_lifecycle_conversation",
			input: { text: "body" },
			server_ids: {
				command_id: "command_lifecycle",
				input_item_id: "command_lifecycle_item",
			},
			now: at(2),
		});
		expect(readCommandDetailFactsSync(db, "command_lifecycle")).not.toBeNull();
		for (const [eventType, payload] of events) {
			insertSubjectEvent(db, "command", "command_lifecycle", eventType, payload);
		}
		const error = thrownBy(() => readCommandDetailFactsSync(db, "command_lifecycle"));
		expect(error).toBeInstanceOf(AcceptedMessageCommandFactError);
		expect(error).toMatchObject({ code: "command_fact_invalid" });
	});
});

function insertOperationEvent(
	db: SessionDbHandle,
	operationId: string,
	eventType: string,
	payload: Record<string, unknown>,
): void {
	db.sqlite
		.prepare("INSERT INTO events (event_type, occurred_at, operation_id, payload_json) VALUES (?, ?, ?, ?)")
		.run(eventType, at(30), operationId, JSON.stringify(payload));
}

function insertSubjectEvent(
	db: SessionDbHandle,
	subjectKind: string,
	subjectId: string,
	eventType: string,
	payload: Record<string, unknown>,
): void {
	db.sqlite
		.prepare(
			"INSERT INTO events (event_type, occurred_at, subject_kind, subject_id, payload_json) VALUES (?, ?, ?, ?, ?)",
		)
		.run(eventType, at(30), subjectKind, subjectId, JSON.stringify(payload));
}

function thrownBy(read: () => unknown): unknown {
	try {
		read();
	} catch (error) {
		return error;
	}
	throw new Error("expected the detail read to throw");
}

function latestEventSeq(db: SessionDbHandle): number {
	return (
		db.sqlite.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events").get() as {
			event_seq: number;
		}
	).event_seq;
}

function at(second: number): string {
	return `2026-09-05T00:00:${String(second).padStart(2, "0")}.000Z`;
}
